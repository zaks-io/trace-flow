import { createExecutionContext, env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { buildKeptBodyKey, buildStoredBodyKey } from '@trace-flow/types';
import { TraceRecovery } from '../index';

const PAGE_SIZE = 20;
// Real local storage with small pages, so paging needs dozens of objects instead of hundreds.
const pagedStorage = {
  get: (key: string) => env.STORAGE.get(key),
  put: (key: string, value: ReadableStream, options?: R2PutOptions) =>
    env.STORAGE.put(key, value, options),
  list: (options?: R2ListOptions) => env.STORAGE.list({ ...options, limit: PAGE_SIZE }),
} as R2Bucket;

const recovery = (STORAGE: R2Bucket = env.STORAGE) =>
  new TraceRecovery(createExecutionContext(), { ...env, STORAGE });
const store = (key: string, orgId: string, value: string) =>
  env.STORAGE.put(key, value, { customMetadata: { orgId } });

it("copies every page of one organization's bodies and leaves the originals", async () => {
  const mine = Array.from({ length: 45 }, (_, index) => `keep-${index}`);
  await Promise.all(mine.map((id) => store(buildStoredBodyKey(id), 'org-keep', `body ${id}`)));
  await store(buildStoredBodyKey('keep-other'), 'org-other', 'not mine');

  let copied = 0;
  let pages = 0;
  let cursor: string | undefined;
  do {
    const page = await recovery(pagedStorage).keepOrganizationBodies('org-keep', { cursor });
    copied += page.copied;
    pages++;
    cursor = page.nextCursor ?? undefined;
  } while (cursor);

  expect(pages).toBe(3);
  expect(copied).toBe(mine.length);
  const kept = await env.STORAGE.get(buildKeptBodyKey('org-keep', 'keep-44'));
  const original = await env.STORAGE.head(buildStoredBodyKey('keep-44'));
  expect(kept?.customMetadata).toEqual({
    orgId: 'org-keep',
    uploadedAt: original?.uploaded.toISOString(),
  });
  expect(await kept?.text()).toBe('body keep-44');
  expect((await env.STORAGE.list({ prefix: 'bodies-unlimited/' })).objects).toHaveLength(
    mine.length,
  );
});

it("purges only the named organization's kept bodies", async () => {
  await store(buildKeptBodyKey('org-a', 'one'), 'org-a', 'a');
  await store(buildKeptBodyKey('org-ab', 'two'), 'org-ab', 'b');
  await store(buildStoredBodyKey('one'), 'org-a', 'original');

  expect(await recovery().purgeOrganizationKeptBodies('org-a')).toEqual({
    deleted: 1,
    complete: true,
  });
  expect(await env.STORAGE.head(buildKeptBodyKey('org-a', 'one'))).toBeNull();
  expect(await env.STORAGE.head(buildKeptBodyKey('org-ab', 'two'))).not.toBeNull();
  expect(await env.STORAGE.head(buildStoredBodyKey('one'))).not.toBeNull();
  await expect(recovery().purgeOrganizationKeptBodies('')).rejects.toThrow('orgId is invalid');
});
