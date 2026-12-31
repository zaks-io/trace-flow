import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { internal } from '../_generated/api';
import { initConvexTest } from './convexTest.setup';

function bulkOk(count: number) {
  return Response.json({
    success: true,
    result: { successful_key_count: count, unsuccessful_keys: [] },
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'test-account');
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 'test-token');
  vi.stubEnv('CLOUDFLARE_PRICING_KV_NAMESPACE_ID', 'test-namespace');
  vi.stubEnv('CLOUDFLARE_API_BASE_URL', 'https://cloudflare.test');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('pricing KV reconciliation races', () => {
  it('keeps a price unconfirmed when its PUT response arrives after a stale overwrite and repair fails', async () => {
    const t = initConvexTest();
    const key = { provider: 'openai', model: 'delayed-confirmation' };
    const price = {
      ...key,
      promptCostPerMillion: 1,
      completionCostPerMillion: 2,
      source: 'models.dev' as const,
    };
    await t.mutation(internal.billing.modelPricing.upsertInternal, price);
    function signal() {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    }
    const sentA = signal();
    const applyA = signal();
    const appliedB = signal();
    const acknowledgeB = signal();
    let amountInKV: number | undefined;
    let attempts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const attempt = ++attempts;
        if (attempt === 1) {
          sentA.resolve();
          await applyA.promise;
          amountInKV = 1;
        } else if (attempt === 2) {
          amountInKV = 3;
          appliedB.resolve();
          await acknowledgeB.promise;
        } else {
          return new Response('', { status: 503 });
        }
        return new Response('');
      }),
    );

    const first = t.action(internal.billing.pricingSync.syncToKV, key);
    await sentA.promise;
    const current = { ...price, promptCostPerMillion: 3 };
    await t.mutation(internal.billing.modelPricing.upsertInternal, current);
    const second = t.action(internal.billing.pricingSync.syncToKV, key);
    await appliedB.promise;
    applyA.resolve();
    await first;
    acknowledgeB.resolve();
    await second;
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(amountInKV).toBe(1);
    expect(attempts).toBe(7);
    const row = await t.query(internal.billing.modelPricing.getInternal, key);
    expect(row?.kvPublishedUpdatedAt).toBeUndefined();

    const repair = vi.fn(async (_url: string, init: RequestInit) => {
      const entries = JSON.parse(String(init.body));
      amountInKV = JSON.parse(entries[0].value).promptCostPerMillion;
      return bulkOk(entries.length);
    });
    vi.stubGlobal('fetch', repair);
    vi.setSystemTime(Date.now() + 30 * 60_000);
    await t.mutation(internal.billing.modelPricing.upsertBatchInternal, { prices: [current] });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(repair).toHaveBeenCalledOnce();
    expect(amountInKV).toBe(3);
    const healed = await t.query(internal.billing.modelPricing.getInternal, key);
    expect(healed?.kvPublishedUpdatedAt).toBe(row?.updatedAt);
  });

  it.each(['succeeded', 'ambiguous', 'ambiguous-exhausted'] as const)(
    'invalidates confirmation and republishes B when stale write A lands (%s) after B is already confirmed',
    async (mode) => {
      const t = initConvexTest();
      const target = { provider: 'openai', model: `race-b-confirmed-${mode}` };
      const kvKey = `pricing:${target.provider}:${target.model}`;
      await t.mutation(internal.billing.modelPricing.upsertInternal, {
        ...target,
        promptCostPerMillion: 2_000_000,
        completionCostPerMillion: 4_000_000,
        source: 'models.dev',
      });

      const mirror = new Map<string, Record<string, unknown>>();
      let raced = false;
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (!raced && body.promptCostPerMillion === 2_000_000) {
          raced = true;
          // Newer version B commits and confirms in KV BEFORE A's in-flight PUT lands.
          await t.mutation(internal.billing.modelPricing.upsertInternal, {
            ...target,
            promptCostPerMillion: 9_000_000,
            completionCostPerMillion: 4_000_000,
            source: 'models.dev',
          });
          await t.action(internal.billing.pricingSync.syncToKV, target);
          const confirmedB = await t.query(internal.billing.modelPricing.getInternal, target);
          expect(confirmedB?.kvPublishedUpdatedAt).toBe(confirmedB?.updatedAt);
          expect(mirror.get(kvKey)).toMatchObject({ promptCostPerMillion: 9_000_000 });

          // Now stale A overwrites B in KV (either succeeding or failing ambiguously after landing).
          mirror.set(kvKey, body);
          if (mode === 'succeeded') return new Response('');
          return new Response('unavailable', { status: 503 });
        }
        mirror.set(kvKey, body);
        return new Response('');
      });
      vi.stubGlobal('fetch', fetchMock);

      if (mode === 'ambiguous-exhausted') {
        await expect(
          t.action(internal.billing.pricingSync.syncToKV, { ...target, retryCount: 4 }),
        ).rejects.toThrow('503');
      } else {
        await expect(t.action(internal.billing.pricingSync.syncToKV, target)).resolves.toBeNull();
      }

      // Immediately after A settles, B's confirmation must be invalidated because KV holds stale A.
      expect(mirror.get(kvKey)).toMatchObject({ promptCostPerMillion: 2_000_000 });
      const invalidated = await t.query(internal.billing.modelPricing.getInternal, target);
      expect(invalidated?.promptCostPerMillion).toBe(9_000_000);
      expect(invalidated?.kvPublishedUpdatedAt).toBeUndefined();

      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(mirror.get(kvKey)).toMatchObject({ promptCostPerMillion: 9_000_000 });
      const healed = await t.query(internal.billing.modelPricing.getInternal, target);
      expect(healed?.kvPublishedUpdatedAt).toBe(healed?.updatedAt);
    },
  );

  it('reconciles by provider/model and row id when a key is deleted and recreated at the same timestamp before stale write A lands', async () => {
    const t = initConvexTest();
    const target = { provider: 'openai', model: 'recreated-same-ts' };
    const kvKey = `pricing:${target.provider}:${target.model}`;
    const originalId = await t.mutation(internal.billing.modelPricing.upsertInternal, {
      ...target,
      promptCostPerMillion: 2_000_000,
      completionCostPerMillion: 4_000_000,
      source: 'models.dev',
    });

    const mirror = new Map<string, Record<string, unknown>>();
    const methods: string[] = [];
    let recreatedId: string | null = null;
    let raced = false;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      methods.push(init?.method ?? 'GET');
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (!raced && body.promptCostPerMillion === 2_000_000) {
        raced = true;
        // Delete original row and insert a replacement at the exact same frozen timestamp, then confirm it.
        await t.run((ctx) => ctx.db.delete(originalId!));
        recreatedId = await t.mutation(internal.billing.modelPricing.upsertInternal, {
          ...target,
          promptCostPerMillion: 11_000_000,
          completionCostPerMillion: 4_000_000,
          source: 'models.dev',
        });
        await t.action(internal.billing.pricingSync.syncToKV, target);
        const confirmedReplacement = await t.query(
          internal.billing.modelPricing.getInternal,
          target,
        );
        expect(confirmedReplacement?._id).toBe(recreatedId);
        expect(confirmedReplacement?._id).not.toBe(originalId);
        expect(confirmedReplacement?.kvPublishedUpdatedAt).toBe(confirmedReplacement?.updatedAt);

        // Stale write A lands after replacement is confirmed.
        mirror.set(kvKey, body);
        return new Response('');
      }
      mirror.set(kvKey, body);
      return new Response('');
    });
    vi.stubGlobal('fetch', fetchMock);

    await t.action(internal.billing.pricingSync.syncToKV, target);
    const afterStale = await t.query(internal.billing.modelPricing.getInternal, target);
    expect(afterStale?._id).toBe(recreatedId);
    expect(afterStale?.kvPublishedUpdatedAt).toBeUndefined();

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(methods).not.toContain('DELETE');
    expect(mirror.get(kvKey)).toMatchObject({ promptCostPerMillion: 11_000_000 });
    const healed = await t.query(internal.billing.modelPricing.getInternal, target);
    expect(healed?._id).toBe(recreatedId);
    expect(healed?.kvPublishedUpdatedAt).toBe(healed?.updatedAt);
  });

  it.each(['succeeded', 'partial-429'] as const)(
    'schedules guarded single deletes (never bulk delete) when a row is deleted during a %s batch PUT',
    async (mode) => {
      const t = initConvexTest();
      const kept = { provider: 'openai', model: `batch-kept-${mode}` };
      const removed = { provider: 'openai', model: `batch-removed-${mode}` };
      await t.mutation(internal.billing.modelPricing.upsertInternal, {
        ...kept,
        promptCostPerMillion: 3_000_000,
        completionCostPerMillion: 6_000_000,
        source: 'models.dev',
      });
      const removedId = await t.mutation(internal.billing.modelPricing.upsertInternal, {
        ...removed,
        promptCostPerMillion: 5_000_000,
        completionCostPerMillion: 10_000_000,
        source: 'models.dev',
      });

      const mirror = new Map<string, Record<string, unknown>>();
      const requests: { url: string; method: string }[] = [];
      let raced = false;
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        requests.push({ url, method });
        expect(url).not.toContain('/bulk/delete');

        if (url.endsWith('/bulk')) {
          const batch = JSON.parse(String(init?.body)) as { key: string; value: string }[];
          for (const entry of batch) mirror.set(entry.key, JSON.parse(entry.value));
          if (!raced) {
            raced = true;
            await t.run((ctx) => ctx.db.delete(removedId!));
            if (mode === 'partial-429') return new Response('throttled', { status: 429 });
          }
          return bulkOk(batch.length);
        }

        expect(method).toBe('DELETE');
        const kvKey = decodeURIComponent(new URL(url).pathname.split('/values/')[1]!);
        mirror.delete(kvKey);
        return new Response('');
      });
      vi.stubGlobal('fetch', fetchMock);

      await t.action(internal.billing.pricingSync.syncBatchToKV, { keys: [kept, removed] });
      await t.finishAllScheduledFunctions(vi.runAllTimers);

      expect(mirror.has(`pricing:${removed.provider}:${removed.model}`)).toBe(false);
      expect(mirror.get(`pricing:${kept.provider}:${kept.model}`)).toMatchObject({
        promptCostPerMillion: 3_000_000,
      });
      const keptRow = await t.query(internal.billing.modelPricing.getInternal, kept);
      expect(keptRow?.kvPublishedUpdatedAt).toBe(keptRow?.updatedAt);
      expect(requests.filter((r) => r.method === 'DELETE')).toHaveLength(1);
    },
  );

  it.each(['succeeded', 'ambiguous'] as const)(
    'invalidates confirmation and republishes a recreated row when a late DELETE settles (%s)',
    async (mode) => {
      const t = initConvexTest();
      const target = { provider: 'openai', model: `late-delete-${mode}` };
      const kvKey = `pricing:${target.provider}:${target.model}`;

      const mirror = new Map<string, Record<string, unknown>>();
      const deleteCalls: string[] = [];
      let raced = false;
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method === 'DELETE') {
          deleteCalls.push(String(input));
          if (!raced) {
            raced = true;
            // While DELETE is in flight, the key is recreated and confirmed in KV.
            await t.mutation(internal.billing.modelPricing.upsertInternal, {
              ...target,
              promptCostPerMillion: 15_000_000,
              completionCostPerMillion: 30_000_000,
              source: 'models.dev',
            });
            await t.action(internal.billing.pricingSync.syncToKV, target);
            const confirmed = await t.query(internal.billing.modelPricing.getInternal, target);
            expect(confirmed?.kvPublishedUpdatedAt).toBe(confirmed?.updatedAt);
            expect(mirror.get(kvKey)).toMatchObject({ promptCostPerMillion: 15_000_000 });

            // Now the late DELETE wipes the recreated key from KV (either 200 or ambiguous 503).
            mirror.delete(kvKey);
            if (mode === 'succeeded') return new Response('');
            return new Response('unavailable', { status: 503 });
          }
          mirror.delete(kvKey);
          return new Response('');
        }
        mirror.set(kvKey, JSON.parse(String(init?.body)));
        return new Response('');
      });
      vi.stubGlobal('fetch', fetchMock);

      await expect(t.action(internal.billing.pricingSync.deleteFromKV, target)).resolves.toBeNull();
      expect(mirror.has(kvKey)).toBe(false);
      const invalidated = await t.query(internal.billing.modelPricing.getInternal, target);
      expect(invalidated?.kvPublishedUpdatedAt).toBeUndefined();

      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(mirror.get(kvKey)).toMatchObject({
        promptCostPerMillion: 15_000_000,
        completionCostPerMillion: 30_000_000,
      });
      const healed = await t.query(internal.billing.modelPricing.getInternal, target);
      expect(healed?.kvPublishedUpdatedAt).toBe(healed?.updatedAt);
      // Even when the late DELETE failed ambiguously and scheduled a retry, the retry saw the row and did not send another DELETE.
      expect(deleteCalls).toHaveLength(1);
    },
  );

  it('batches multi-key race repairs and still reconciles after a permanent bulk failure', async () => {
    const t = initConvexTest();
    const keyA = { provider: 'openai', model: 'bulk-race-a' };
    const keyB = { provider: 'openai', model: 'bulk-race-b' };
    await t.mutation(internal.billing.modelPricing.upsertInternal, {
      ...keyA,
      promptCostPerMillion: 1_000_000,
      completionCostPerMillion: 2_000_000,
      source: 'models.dev',
    });
    await t.mutation(internal.billing.modelPricing.upsertInternal, {
      ...keyB,
      promptCostPerMillion: 3_000_000,
      completionCostPerMillion: 4_000_000,
      source: 'models.dev',
    });

    const mirror = new Map<string, Record<string, unknown>>();
    const bulkCalls: { key: string; value: string }[][] = [];
    let raced = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/bulk')) {
        const batch = JSON.parse(String(init?.body)) as { key: string; value: string }[];
        bulkCalls.push(batch);
        if (!raced) {
          raced = true;
          // Both rows advance and confirm while the stale bulk write is in flight.
          await t.mutation(internal.billing.modelPricing.upsertInternal, {
            ...keyA,
            promptCostPerMillion: 10_000_000,
            completionCostPerMillion: 2_000_000,
            source: 'models.dev',
          });
          await t.mutation(internal.billing.modelPricing.upsertInternal, {
            ...keyB,
            promptCostPerMillion: 30_000_000,
            completionCostPerMillion: 4_000_000,
            source: 'models.dev',
          });
          await t.action(internal.billing.pricingSync.syncBatchToKV, { keys: [keyA, keyB] });
          // Simulate an earlier sub-batch applying stale values before a later permanent 400.
          for (const entry of batch) mirror.set(entry.key, JSON.parse(entry.value));
          return new Response('bad request', { status: 400 });
        }
        for (const entry of batch) mirror.set(entry.key, JSON.parse(entry.value));
        return bulkOk(batch.length);
      }
      throw new Error(`Unexpected non-bulk request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      t.action(internal.billing.pricingSync.syncBatchToKV, { keys: [keyA, keyB] }),
    ).rejects.toThrow('400');

    const [invalidA, invalidB] = await Promise.all([
      t.query(internal.billing.modelPricing.getInternal, keyA),
      t.query(internal.billing.modelPricing.getInternal, keyB),
    ]);
    expect(invalidA?.kvPublishedUpdatedAt).toBeUndefined();
    expect(invalidB?.kvPublishedUpdatedAt).toBeUndefined();

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(mirror.get('pricing:openai:bulk-race-a')).toMatchObject({
      promptCostPerMillion: 10_000_000,
    });
    expect(mirror.get('pricing:openai:bulk-race-b')).toMatchObject({
      promptCostPerMillion: 30_000_000,
    });
    const [healedA, healedB] = await Promise.all([
      t.query(internal.billing.modelPricing.getInternal, keyA),
      t.query(internal.billing.modelPricing.getInternal, keyB),
    ]);
    expect(healedA?.kvPublishedUpdatedAt).toBe(healedA?.updatedAt);
    expect(healedB?.kvPublishedUpdatedAt).toBe(healedB?.updatedAt);
    // 1 initial stale bulk PUT (400) + 1 newer B bulk PUT + 1 batched repair bulk PUT.
    expect(bulkCalls).toHaveLength(3);
  });
});
