import { buildKeptBodyKey, keptBodyPrefix } from '@trace-flow/types';
import { STORAGE_CONCURRENCY, forEachConcurrently } from './concurrency';

const STORED_BODY_PREFIX = 'bodies/';
/** Each copy is a read and a write, so a page stays well inside one invocation's request limit. */
const COPY_PAGE_SIZE = 200;

export interface KeepBodiesPage {
  scanned: number;
  copied: number;
  nextCursor: string | null;
}

export interface PurgeKeptBodiesPage {
  deleted: number;
  complete: boolean;
}

function requireOrgId(orgId: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(orgId)) throw new Error('orgId is invalid');
}

/**
 * Copies one page of an organization's expiring Body Objects to its permanent prefix. Encryption
 * binds to the canonical `bodies/{requestId}` key, so the copy decrypts unchanged. The copy records
 * the original upload time, which Raw API uses for visibility. Repeating a page is safe.
 */
export async function keepOrganizationBodies(
  storage: R2Bucket,
  orgId: string,
  cursor?: string,
): Promise<KeepBodiesPage> {
  requireOrgId(orgId);
  // The pinned base types describe the oldest runtime, which predates `include`.
  const options: R2ListOptions & { include: 'customMetadata'[] } = {
    prefix: STORED_BODY_PREFIX,
    limit: COPY_PAGE_SIZE,
    include: ['customMetadata'],
    cursor,
  };
  const page = await storage.list(options);
  const owned = page.objects.filter((object) => object.customMetadata?.orgId === orgId);
  let copied = 0;
  await forEachConcurrently(owned, STORAGE_CONCURRENCY, async ({ key }) => {
    const body = await storage.get(key);
    // The lifecycle rule can remove an object between the listing and the read.
    if (!body) return;
    const requestId = key.slice(STORED_BODY_PREFIX.length);
    await storage.put(buildKeptBodyKey(orgId, requestId), body.body, {
      customMetadata: { orgId, uploadedAt: body.uploaded.toISOString() },
    });
    copied++;
  });
  return {
    scanned: page.objects.length,
    copied,
    nextCursor: page.truncated ? page.cursor : null,
  };
}

/** Deletes one page of an organization's permanent Body Objects. Repeat until `complete`. */
export async function purgeOrganizationKeptBodies(
  storage: R2Bucket,
  orgId: string,
): Promise<PurgeKeptBodiesPage> {
  requireOrgId(orgId);
  const page = await storage.list({ prefix: keptBodyPrefix(orgId) });
  const keys = page.objects.map((object) => object.key);
  if (keys.length > 0) await storage.delete(keys);
  return { deleted: keys.length, complete: !page.truncated };
}
