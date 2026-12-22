import type { AgentDeliveryStagedReference } from '@trace-flow/types';
import { MAX_AGENT_DELIVERY_AGE_MS, agentDeliveryIdentityId, sha256Hex } from '@trace-flow/utils';
import { fetchPipe } from '@trace-flow/tinybird-client/read';
import { MAX_PRICED_DELIVERY_BYTES, type DeliveryRows } from './delivery-rows';
import { ROW_IDENTITY_FIELDS, emptyAccumulator, factPartitionKey } from './facts';
import type { FactRemovalClaim } from './removed-facts';
import { factCopyMismatch, type RemovableCategory } from './fact-copy-match';
import { toClickhouseDateTime64 } from './rows';

/** A copied fact, and the original in another session that must stay. */
export interface CopiedFact {
  sessionPk: string;
  factPk: string;
  keptSessionPk: string;
  keptFactPk: string;
}

/** An operator's explicit list of copied facts to delete, for one category and event day. */
export interface FactRemoval {
  category: RemovableCategory;
  day: string;
  reason: string;
  copies: CopiedFact[];
}

export interface FactRemovalRefusal {
  /** Position in `copies`, or null when the whole request is refused. */
  index: number | null;
  reason: string;
}

export type FactRemovalVerification =
  | { refused: FactRemovalRefusal[]; copies: null }
  | { refused: null; copies: Record<string, unknown>[] };

interface FactRemovalEnv {
  TINYBIRD_HOST: string;
  TINYBIRD_AGENT_DELIVERY_READ_TOKEN: string;
}

// Each copy looks up two identities, and agent_fact_removal_rows returns at most 512 rows.
export const MAX_COPIES_PER_REMOVAL = 200;
const CATEGORIES: readonly RemovableCategory[] = ['messages', 'tool_events', 'file_events'];
const COPY_FIELDS = ['factPk', 'keptFactPk', 'keptSessionPk', 'sessionPk'];
const FACT_PK_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

export function validateFactRemoval(value: unknown): FactRemoval {
  const input = exactRecord(value, ['category', 'copies', 'day', 'reason'], 'fact removal');
  if (!CATEGORIES.includes(input.category as RemovableCategory))
    throw new Error('Fact removal category must be messages, tool_events or file_events');
  const day = input.day;
  if (
    typeof day !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    !Number.isFinite(Date.parse(`${day}T00:00:00.000Z`)) ||
    new Date(`${day}T00:00:00.000Z`).toISOString().slice(0, 10) !== day
  )
    throw new Error('Fact removal day must use YYYY-MM-DD');
  const reason = input.reason;
  if (typeof reason !== 'string' || reason.trim().length < 8 || reason.length > 512)
    throw new Error('Fact removal requires a reason');
  if (
    !Array.isArray(input.copies) ||
    input.copies.length === 0 ||
    input.copies.length > MAX_COPIES_PER_REMOVAL
  )
    throw new Error(`Fact removal requires 1 to ${MAX_COPIES_PER_REMOVAL} copies`);
  const copies = input.copies.map((entry: unknown): CopiedFact => {
    const copy = exactRecord(entry, COPY_FIELDS, 'copied fact');
    for (const field of COPY_FIELDS) {
      if (typeof copy[field] !== 'string' || !FACT_PK_PATTERN.test(copy[field]))
        throw new Error(`Copied fact has an invalid ${field}`);
    }
    return copy as unknown as CopiedFact;
  });
  const removed = new Set(copies.map((copy) => factKey(copy.sessionPk, copy.factPk)));
  if (removed.size !== copies.length) throw new Error('Fact removal lists a copy twice');
  for (const copy of copies) {
    if (copy.sessionPk === copy.keptSessionPk)
      throw new Error('A copied fact and its original must be in different sessions');
    if (removed.has(factKey(copy.keptSessionPk, copy.keptFactPk)))
      throw new Error('Fact removal deletes an original it relies on');
  }
  return { category: input.category as RemovableCategory, day, reason, copies };
}

/** The same request always maps to the same delivery, so a repeated call cannot run it twice. */
export async function factRemovalReference(
  orgId: string,
  removal: FactRemoval,
  now: number,
): Promise<AgentDeliveryStagedReference> {
  const sha256 = await sha256Hex(JSON.stringify(removal));
  const id = await agentDeliveryIdentityId(['agent-fact-removal-v1', orgId, sha256]);
  return {
    type: 'agent-delivery',
    version: 1,
    key: `agent-deliveries/${orgId}/${id}`,
    org_id: orgId,
    sha256,
    created_at: now,
    expires_at: now + MAX_AGENT_DELIVERY_AGE_MS,
  };
}

/**
 * Reads the listed facts and their originals from the canonical tables. One bad entry refuses the
 * whole request. These reads can miss a very recent removal, so the delivery also claims the list
 * from the organization's coordinator before it writes.
 */
export async function verifyFactRemoval(
  env: FactRemovalEnv,
  orgId: string,
  removal: FactRemoval,
): Promise<FactRemovalVerification> {
  const live = await readLiveFacts(env, orgId, removal);
  const refused: FactRemovalRefusal[] = [];
  const copies: Record<string, unknown>[] = [];
  removal.copies.forEach((entry, index) => {
    const copy = live.get(factKey(entry.sessionPk, entry.factPk));
    const original = live.get(factKey(entry.keptSessionPk, entry.keptFactPk));
    const reason = !copy
      ? 'the copy is not live on this day'
      : !original
        ? 'the original is not live on this day'
        : factCopyMismatch(removal.category, copy, original);
    if (reason) refused.push({ index, reason });
    else copies.push(copy!);
  });
  // Leave room for the revision, hash and envelope fields added to each stored row.
  if (new TextEncoder().encode(JSON.stringify(copies)).byteLength > MAX_PRICED_DELIVERY_BYTES / 2)
    refused.push({ index: null, reason: 'the rows are too large; list fewer copies' });
  return refused.length > 0 ? { refused, copies: null } : { refused: null, copies };
}

export function factRemovalClaims(removal: FactRemoval): FactRemovalClaim[] {
  return removal.copies.map((copy) => ({
    removed: `${removal.category}\x1f${factKey(copy.sessionPk, copy.factPk)}`,
    kept: `${removal.category}\x1f${factKey(copy.keptSessionPk, copy.keptFactPk)}`,
  }));
}

/** Tombstones for verified copies. An empty list is a delivery that writes nothing. */
export async function factRemovalDelivery(
  removal: FactRemoval,
  copies: Record<string, unknown>[],
  contract: { orgId: string; revision: number; expiresAt: number; createdAt: number },
): Promise<DeliveryRows> {
  const rows = emptyAccumulator();
  rows[removal.category] = await Promise.all(
    copies.map(async (copy) => {
      if (Number(copy.DeliverySequence) >= contract.revision)
        throw new Error('Copied fact already has this or a later delivery revision');
      const tombstone: Record<string, unknown> = {
        ...copy,
        DeliverySequence: contract.revision,
        IngestedAt: toClickhouseDateTime64(contract.createdAt),
        IsDeleted: 1,
      };
      delete tombstone.ContentHash;
      return { ...tombstone, ContentHash: await sha256Hex(JSON.stringify(tombstone)) };
    }),
  );
  const { orgId, revision, expiresAt } = contract;
  return { orgId, revision, expiresAt, rows, removal: true };
}

async function readLiveFacts(
  env: FactRemovalEnv,
  orgId: string,
  removal: FactRemoval,
): Promise<Map<string, Record<string, unknown>>> {
  const identities = new Map<string, [string, string]>();
  for (const { sessionPk, factPk, keptSessionPk, keptFactPk } of removal.copies) {
    identities.set(factKey(sessionPk, factPk), [sessionPk, factPk]);
    identities.set(factKey(keptSessionPk, keptFactPk), [keptSessionPk, keptFactPk]);
  }
  const requested = [...identities.values()];
  const rows = await fetchPipe<Record<string, unknown>>({
    baseUrl: env.TINYBIRD_HOST,
    token: env.TINYBIRD_AGENT_DELIVERY_READ_TOKEN,
    pipe: 'agent_fact_removal_rows',
    method: 'POST',
    params: {
      org_id: orgId,
      category: removal.category,
      day: removal.day,
      session_pks: requested.map(([sessionPk]) => sessionPk).join(','),
      fact_pks: requested.map(([, factPk]) => factPk).join(','),
    },
    requireData: true,
    schema: { parse: (value) => value as Record<string, unknown> },
  });
  const pkField = ROW_IDENTITY_FIELDS[removal.category][2]!;
  const live = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const key = factKey(String(row?.session_pk), String(row?.[pkField]));
    if (
      !identities.has(key) ||
      live.has(key) ||
      row.OrgId !== orgId ||
      row.IsDeleted !== 0 ||
      factPartitionKey(removal.category, row) !== removal.day
    )
      throw new Error('Unexpected fact removal lookup response');
    live.set(key, row);
  }
  return live;
}

function exactRecord(value: unknown, keys: string[], label: string): Record<string, unknown> {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(keys)
  )
    throw new Error(`Invalid ${label}`);
  return value as Record<string, unknown>;
}

function factKey(sessionPk: string, factPk: string): string {
  return `${sessionPk}\x1f${factPk}`;
}
