import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import { UPLOAD_SETTLE_MS } from '../removed-facts';
import {
  MAX_RECENT_FACT_WRITES,
  readRecentFactWrites,
  recordRecentFactWrites,
  type WrittenFact,
} from '../recent-fact-writes';

const now = Date.parse('2026-09-14T12:00:00Z');
const fact: WrittenFact = {
  Category: 'messages',
  FactIdentity: 'org\x1fs\x1fm',
  EventDay: '2026-09-13',
  ContentHash: 'a'.repeat(64),
};
const requested = { messages: [fact.FactIdentity] };
const coordinator = () =>
  env.AGENT_DELIVERY_COORDINATOR.get(env.AGENT_DELIVERY_COORDINATOR.newUniqueId());

afterEach(() => vi.useRealTimers());

it('keeps only matching live versions until the upload settle window ends', async () => {
  await runInDurableObject(coordinator(), (_instance, { storage }) => {
    recordRecentFactWrites(storage, 10, [fact, { ...fact, Category: 'tool_events' }], now);
    recordRecentFactWrites(storage, 11, [{ ...fact, EventDay: '2026-09-14' }], now + 1);
    expect(readRecentFactWrites(storage, requested, now + UPLOAD_SETTLE_MS)).toEqual({
      rows: [{ ...fact, EventDay: '2026-09-14', DeliverySequence: 11 }],
      uncertainUntilMs: 0,
    });
    expect(readRecentFactWrites(storage, requested, now + UPLOAD_SETTLE_MS + 1).rows).toEqual([]);
    expect(storage.sql.exec('SELECT * FROM recent_fact_writes').toArray()).toEqual([]);
  });
});

it('evicts the oldest rows on overflow and marks the organization uncertain for one settle window', async () => {
  const host = coordinator();
  await runInDurableObject(host, (_instance, { storage }) => {
    storage.sql.exec(
      `WITH RECURSIVE ids(i) AS (
      VALUES (1) UNION ALL SELECT i + 1 FROM ids WHERE i < ?
    ) INSERT INTO recent_fact_writes SELECT 'messages', 'old-' || i, ?, 10, ?, ? FROM ids`,
      MAX_RECENT_FACT_WRITES,
      fact.EventDay,
      fact.ContentHash,
      now,
    );
    recordRecentFactWrites(storage, 11, [fact], now + 1);
    expect(storage.sql.exec('SELECT count(*) AS n FROM recent_fact_writes').one().n).toBe(
      MAX_RECENT_FACT_WRITES,
    );
    expect(
      readRecentFactWrites(storage, { messages: ['old-1', fact.FactIdentity] }, now + 1),
    ).toEqual({
      rows: [{ ...fact, DeliverySequence: 11 }],
      uncertainUntilMs: now + 1 + UPLOAD_SETTLE_MS,
    });
  });
  await host.beginErasure({});
  await runInDurableObject(host, (_instance, { storage }) => {
    expect(readRecentFactWrites(storage, requested, now + 2)).toEqual({
      rows: [],
      uncertainUntilMs: 0,
    });
  });
});

it('fences the next writer when an earlier write expires with an unknown outcome', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  await runInDurableObject(coordinator(), (instance) => {
    const first = { deliveryId: 'first', payloadSha256: 'a'.repeat(64) };
    const next = { deliveryId: 'next', payloadSha256: 'b'.repeat(64) };
    for (const key of [first, next]) {
      instance.reserve({
        ...key,
        dirtyDays: [fact.EventDay],
        createdAtMs: now,
        expiresAtMs: now + (key === first ? 1 : 86_400_000),
      });
    }
    expect(instance.acquireWrite(first)).toBe(true);
    expect(() =>
      instance.recentFactWrites({ ...next, identities: requested, lookupStartedMs: Date.now() }),
    ).toThrow('write permit');
    vi.setSystemTime(now + 1);
    instance.expire(first);
    expect(
      instance.recentFactWrites({ ...next, identities: requested, lookupStartedMs: Date.now() }),
    ).toEqual({
      rows: [],
      uncertainUntilMs: now + 1 + UPLOAD_SETTLE_MS,
    });
  });
});
