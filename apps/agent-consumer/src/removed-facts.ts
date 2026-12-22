import { MAX_AGENT_DELIVERY_RETENTION_MS } from './agent-delivery-coordinator-contract';

export interface FactRemovalClaim {
  removed: string;
  kept: string;
}

/**
 * Tinybird can confirm an insert before queries see it, so a lookup right after a removal may still
 * show the deleted fact. This record stops the next removal from relying on it as an original.
 */
export function initializeRemovedFacts(storage: DurableObjectStorage): void {
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS removed_facts (
    fact_key TEXT PRIMARY KEY,
    removed_at_ms INTEGER NOT NULL
  )`);
}

/** Records every removal, or returns the positions whose original is gone and records nothing. */
export function claimFactRemoval(
  storage: DurableObjectStorage,
  claims: FactRemovalClaim[],
  now: number,
): number[] {
  storage.sql.exec(
    'DELETE FROM removed_facts WHERE removed_at_ms < ?',
    now - MAX_AGENT_DELIVERY_RETENTION_MS,
  );
  const lost = claims.flatMap(({ kept }, index) =>
    storage.sql.exec('SELECT 1 FROM removed_facts WHERE fact_key = ?', kept).toArray().length > 0
      ? [index]
      : [],
  );
  if (lost.length > 0) return lost;
  for (const { removed } of claims)
    storage.sql.exec('INSERT OR REPLACE INTO removed_facts VALUES (?, ?)', removed, now);
  return [];
}

export function clearRemovedFacts(storage: DurableObjectStorage): void {
  storage.sql.exec('DELETE FROM removed_facts');
}
