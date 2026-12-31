import { MAX_AGENT_DELIVERY_RETENTION_MS } from './agent-delivery-coordinator-contract';

export interface FactRemovalClaim {
  removed: string;
  kept: string;
}

export interface FactRemovalRefusal {
  /** Position in `copies`, or null when the whole request is refused. */
  index: number | null;
  reason: string;
}

/** How long a day must go without an upload before an operator can change its facts. */
export const UPLOAD_SETTLE_MS = 15 * 60 * 1000;
/** The operator delivery that holds the write permit. The stored name predates repricing. */
const OPERATOR_DELIVERY_KEY = 'fact_removal_delivery_id';

/**
 * Tinybird can confirm an insert before queries see it, so a lookup right after a write may show old
 * rows. `removed_facts` stops a removal from relying on a deleted fact as an original.
 * `day_uploads` stops one from deleting a fact that a recent upload changed. Repricing uses both, so
 * it cannot bring back a deleted message or overwrite a newer upload.
 */
export function initializeRemovedFacts(storage: DurableObjectStorage): void {
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS removed_facts (
    fact_key TEXT PRIMARY KEY,
    removed_at_ms INTEGER NOT NULL
  )`);
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS day_uploads (
    event_day TEXT PRIMARY KEY,
    written_at_ms INTEGER NOT NULL
  )`);
}

/** Records every removal, or returns why it is refused and records nothing. */
export function claimFactRemoval(
  storage: DurableObjectStorage,
  input: { deliveryId: string; day: string; claims: FactRemovalClaim[] },
  now: number,
): FactRemovalRefusal[] {
  storage.sql.exec(
    'DELETE FROM removed_facts WHERE removed_at_ms < ?',
    now - MAX_AGENT_DELIVERY_RETENTION_MS,
  );
  const refused = recentUploadRefusal(storage, input.day, now);
  input.claims.forEach(({ kept }, index) => {
    if (isFactRemoved(storage, kept))
      refused.push({ index, reason: 'the original was already removed' });
  });
  if (refused.length > 0) return refused;
  for (const { removed } of input.claims)
    storage.sql.exec('INSERT OR REPLACE INTO removed_facts VALUES (?, ?)', removed, now);
  recordOperatorDelivery(storage, input.deliveryId);
  return [];
}

export function isFactRemoved(storage: DurableObjectStorage, factKey: string): boolean {
  return (
    storage.sql.exec('SELECT 1 FROM removed_facts WHERE fact_key = ?', factKey).toArray().length > 0
  );
}

/** `recordDayUploads` skips this delivery when it finishes. */
export function recordOperatorDelivery(storage: DurableObjectStorage, deliveryId: string): void {
  storage.kv.put(OPERATOR_DELIVERY_KEY, deliveryId);
}

export function isOperatorDelivery(storage: DurableObjectStorage, deliveryId: string): boolean {
  return storage.kv.get(OPERATOR_DELIVERY_KEY) === deliveryId;
}

export function recentUploadRefusal(
  storage: DurableObjectStorage,
  day: string,
  now: number,
): FactRemovalRefusal[] {
  const recent = storage.sql
    .exec(
      'SELECT 1 FROM day_uploads WHERE event_day = ? AND written_at_ms > ?',
      day,
      now - UPLOAD_SETTLE_MS,
    )
    .toArray();
  return recent.length > 0
    ? [{ index: null, reason: 'this day received an upload in the last 15 minutes' }]
    : [];
}

/**
 * Operator deliveries are skipped so that batches can follow closely. `removed_facts` and
 * `repriced_messages` cover them.
 */
export function recordDayUploads(
  storage: DurableObjectStorage,
  deliveryId: string,
  days: string[],
  now: number,
): void {
  storage.sql.exec('DELETE FROM day_uploads WHERE written_at_ms <= ?', now - UPLOAD_SETTLE_MS);
  if (isOperatorDelivery(storage, deliveryId)) return;
  for (const day of days)
    storage.sql.exec('INSERT OR REPLACE INTO day_uploads VALUES (?, ?)', day, now);
}

export function clearRemovedFacts(storage: DurableObjectStorage): void {
  storage.sql.exec('DELETE FROM removed_facts');
  storage.sql.exec('DELETE FROM day_uploads');
  storage.kv.delete(OPERATOR_DELIVERY_KEY);
}
