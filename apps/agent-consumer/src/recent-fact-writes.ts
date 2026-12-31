import type { FactVersion } from './fact-identity-days';
import { CATEGORIES, type Category } from './facts';
import { UPLOAD_SETTLE_MS } from './removed-facts';

// Bound the per-organization index even during backfills. Never store fact bodies.
export const MAX_RECENT_FACT_WRITES = 20_000;
const UNCERTAIN_UNTIL = 'recent_writes_uncertain_until_ms';

export type FactIdentities = Partial<Record<Category, string[]>>;
export type WrittenFact = Omit<FactVersion, 'DeliverySequence'>;
export interface RecentFactWrites {
  rows: FactVersion[];
  uncertainUntilMs: number;
}

export function initializeRecentFactWrites(storage: DurableObjectStorage): void {
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS recent_fact_writes (
      category TEXT NOT NULL,
      fact_identity TEXT NOT NULL,
      event_day TEXT NOT NULL,
      delivery_sequence INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      written_at_ms INTEGER NOT NULL,
      PRIMARY KEY (category, fact_identity)
    );
    CREATE INDEX IF NOT EXISTS recent_fact_writes_by_time ON recent_fact_writes(written_at_ms);
  `);
}

function prune(storage: DurableObjectStorage, now: number): void {
  storage.sql.exec(
    'DELETE FROM recent_fact_writes WHERE written_at_ms <= ?',
    now - UPLOAD_SETTLE_MS,
  );
}

export function readRecentFactWrites(
  storage: DurableObjectStorage,
  identities: FactIdentities,
  now: number,
): RecentFactWrites {
  prune(storage, now);
  const rows: FactVersion[] = [];
  for (const category of CATEGORIES) {
    const requested = identities[category];
    if (!requested?.length) continue;
    const matches = storage.sql.exec<FactVersion>(
      `SELECT category AS Category, fact_identity AS FactIdentity, event_day AS EventDay,
              delivery_sequence AS DeliverySequence, content_hash AS ContentHash
       FROM recent_fact_writes
       WHERE category = ? AND fact_identity IN (SELECT value FROM json_each(?))`,
      category,
      JSON.stringify(requested),
    );
    rows.push(...matches);
  }
  return { rows, uncertainUntilMs: storage.kv.get<number>(UNCERTAIN_UNTIL) ?? 0 };
}

export function markRecentWritesUncertain(storage: DurableObjectStorage, now: number): void {
  storage.kv.put(UNCERTAIN_UNTIL, now + UPLOAD_SETTLE_MS);
}

/** Called inside the same transaction that releases the organization's write permit. */
export function recordRecentFactWrites(
  storage: DurableObjectStorage,
  sequence: number,
  writes: WrittenFact[],
  now: number,
): void {
  prune(storage, now);
  if (!writes.length) return;
  storage.sql.exec(
    `INSERT OR REPLACE INTO recent_fact_writes
       (category, fact_identity, event_day, delivery_sequence, content_hash, written_at_ms)
     SELECT json_extract(value, '$.Category'), json_extract(value, '$.FactIdentity'),
            json_extract(value, '$.EventDay'), ?, json_extract(value, '$.ContentHash'), ?
     FROM json_each(?)`,
    sequence,
    now,
    JSON.stringify(writes),
  );
  const { count } = storage.sql
    .exec<{ count: number }>('SELECT count(*) AS count FROM recent_fact_writes')
    .one();
  if (count > MAX_RECENT_FACT_WRITES) {
    storage.sql.exec(
      `DELETE FROM recent_fact_writes WHERE rowid IN (
         SELECT rowid FROM recent_fact_writes ORDER BY written_at_ms, rowid LIMIT ?
       )`,
      count - MAX_RECENT_FACT_WRITES,
    );
    markRecentWritesUncertain(storage, now);
  }
}

export function clearRecentFactWrites(storage: DurableObjectStorage): void {
  storage.sql.exec('DELETE FROM recent_fact_writes');
  storage.kv.delete(UNCERTAIN_UNTIL);
}
