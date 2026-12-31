import {
  UPLOAD_SETTLE_MS,
  isFactRemoved,
  isOperatorDelivery,
  recentUploadRefusal,
  recordOperatorDelivery,
} from './removed-facts';

/**
 * Tinybird can confirm an insert before queries see it, so a lookup right after a repricing may still
 * show the message without a cost. `repriced_messages` stops another request from pricing it again.
 */
export function initializeRepricedMessages(storage: DurableObjectStorage): void {
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS repriced_messages (
    message_key TEXT PRIMARY KEY,
    delivery_id TEXT NOT NULL,
    repriced_at_ms INTEGER NOT NULL
  )`);
}

/** Returns why these messages cannot be repriced now, or null. Records nothing. */
export function messageRepricingRefusal(
  storage: DurableObjectStorage,
  input: { deliveryId: string | null; day: string; messageKeys: string[] },
  now: number,
): string | null {
  const [recent] = recentUploadRefusal(storage, input.day, now);
  if (recent) return recent.reason;
  if (input.messageKeys.some((key) => isFactRemoved(storage, `messages\x1f${key}`)))
    return 'a message on this page was removed';
  // A delivery that is retried before it stored its rows finds its own records.
  const repriced = input.messageKeys.some(
    (key) =>
      storage.sql
        .exec(
          'SELECT 1 FROM repriced_messages WHERE message_key = ? AND delivery_id != ? AND repriced_at_ms > ?',
          key,
          input.deliveryId ?? '',
          now - UPLOAD_SETTLE_MS,
        )
        .toArray().length > 0,
  );
  return repriced ? 'a message on this page was repriced in the last 15 minutes' : null;
}

/** Records the messages, or returns why the repricing is refused and records nothing. */
export function claimMessageRepricing(
  storage: DurableObjectStorage,
  input: { deliveryId: string; day: string; messageKeys: string[] },
  now: number,
): string | null {
  const refused = messageRepricingRefusal(storage, input, now);
  if (refused !== null) return refused;
  storage.sql.exec(
    'DELETE FROM repriced_messages WHERE repriced_at_ms <= ?',
    now - UPLOAD_SETTLE_MS,
  );
  for (const key of input.messageKeys)
    storage.sql.exec(
      'INSERT OR REPLACE INTO repriced_messages VALUES (?, ?, ?)',
      key,
      input.deliveryId,
      now,
    );
  recordOperatorDelivery(storage, input.deliveryId);
  return null;
}

/** Restarts the 15 minutes when the delivery ends, because a failed write can be retried for days. */
export function settleRepricedMessages(
  storage: DurableObjectStorage,
  deliveryId: string,
  now: number,
): void {
  // Uploads finish constantly and never have records here, so they skip the scan.
  if (!isOperatorDelivery(storage, deliveryId)) return;
  storage.sql.exec(
    'UPDATE repriced_messages SET repriced_at_ms = ? WHERE delivery_id = ?',
    now,
    deliveryId,
  );
}

export function clearRepricedMessages(storage: DurableObjectStorage): void {
  storage.sql.exec('DELETE FROM repriced_messages');
}
