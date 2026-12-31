import { agentAnalyticsDayBounds } from '@trace-flow/utils';
import { CATEGORIES, ROW_IDENTITY_FIELDS, factPartitionKey, rowIdentity } from './facts';
import type { FactIdentities, RecentFactWrites, WrittenFact } from './recent-fact-writes';
import { lookupFactIdentityDays } from './fact-identity-days';
import { factContentHash, type DeliveryRows } from './delivery-rows';

interface PartitionLookupEnv {
  TINYBIRD_HOST: string;
  TINYBIRD_AGENT_DELIVERY_READ_TOKEN: string;
}

/** The caller holds the organization's write permit until this exact plan is committed. */
export async function prepareDeliveryPartitions(
  env: PartitionLookupEnv,
  delivery: DeliveryRows,
  readRecent: (identities: FactIdentities, lookupStartedMs: number) => Promise<RecentFactWrites>,
): Promise<string[]> {
  const dirtyDays = new Set<string>();
  const identities: FactIdentities = {};
  for (const category of CATEGORIES) {
    identities[category] = (delivery.rows[category] as Record<string, unknown>[]).map((row) =>
      rowIdentity(row, ROW_IDENTITY_FIELDS[category]),
    );
  }
  // Finish every lookup before changing rows, so a failed request leaves the persisted recovery
  // plan intact.
  const lookupStarted = Date.now();
  const [identityDays, recent] = await Promise.all([
    lookupFactIdentityDays(env, delivery.orgId, identities),
    readRecent(identities, lookupStarted),
  ]);
  const canSkip = lookupStarted >= recent.uncertainUntilMs;
  const { oldestDay, today } = agentAnalyticsDayBounds(lookupStarted);
  for (const entry of recent.rows) {
    const byIdentity = identityDays[entry.Category];
    if (entry.DeliverySequence > (byIdentity.get(entry.FactIdentity)?.DeliverySequence ?? 0)) {
      // A partition may have aged out since the previous write crossed UTC midnight.
      if (entry.EventDay < oldestDay || entry.EventDay > today)
        byIdentity.delete(entry.FactIdentity);
      else byIdentity.set(entry.FactIdentity, entry);
    }
  }
  for (const category of CATEGORIES) {
    for (const entry of identityDays[category].values()) {
      if (entry.DeliverySequence >= delivery.revision) {
        throw new Error('Fact identity already has this or a later delivery revision');
      }
    }
  }
  for (const category of CATEGORIES) {
    const rows = delivery.rows[category] as Record<string, unknown>[];
    const changed: Record<string, unknown>[] = [];
    const tombstones: Record<string, unknown>[] = [];
    const byIdentity = identityDays[category];
    for (const row of rows) {
      const day = factPartitionKey(category, row);
      const previous = byIdentity.get(rowIdentity(row, ROW_IDENTITY_FIELDS[category]));
      if (canSkip && previous?.EventDay === day && previous.ContentHash === row.ContentHash)
        continue;
      changed.push(row);
      dirtyDays.add(day);
      if (!previous || previous.EventDay === day) continue;
      const timestampField = category === 'review_unit_attributions' ? 'DecidedAt' : 'EventAt';
      const tombstone: Record<string, unknown> = {
        ...row,
        [timestampField]: `${previous.EventDay} 00:00:00.000`,
        IsDeleted: 1,
      };
      tombstone.ContentHash = await factContentHash(tombstone);
      tombstones.push(tombstone);
      dirtyDays.add(previous.EventDay);
    }
    delivery.rows[category] = changed.concat(tombstones);
  }
  return [...dirtyDays].sort();
}

/** Like the Tinybird identity index, track only the live side of a partition move. */
export function writtenFacts(delivery: DeliveryRows): WrittenFact[] {
  const writes: WrittenFact[] = [];
  for (const category of CATEGORIES) {
    for (const row of delivery.rows[category] as Record<string, unknown>[]) {
      if (row.IsDeleted === 1) continue;
      if (typeof row.ContentHash !== 'string') throw new Error('Missing fact content hash');
      writes.push({
        Category: category,
        FactIdentity: rowIdentity(row, ROW_IDENTITY_FIELDS[category]),
        EventDay: factPartitionKey(category, row),
        ContentHash: row.ContentHash,
      });
    }
  }
  return writes;
}

export function deliveryPartitionLinks(
  delivery: DeliveryRows,
): { oldDay: string; newDay: string }[] {
  if (delivery.removal) {
    if (CATEGORIES.some((category) => delivery.rows[category].some((row) => !isTombstone(row))))
      throw new Error('Fact removal contains a live row');
    return [];
  }
  const links = new Map<string, { oldDay: string; newDay: string }>();
  for (const category of CATEGORIES) {
    const rows = delivery.rows[category] as Record<string, unknown>[];
    const live = new Map(
      rows
        .filter((row) => row.IsDeleted === 0)
        .map((row) => [
          rowIdentity(row, ROW_IDENTITY_FIELDS[category]),
          factPartitionKey(category, row),
        ]),
    );
    for (const row of rows.filter((value) => value.IsDeleted === 1)) {
      const oldDay = factPartitionKey(category, row);
      const newDay = live.get(rowIdentity(row, ROW_IDENTITY_FIELDS[category]));
      if (!newDay || newDay === oldDay) throw new Error('Partition correction has no replacement');
      links.set(`${oldDay}:${newDay}`, { oldDay, newDay });
    }
  }
  return [...links.values()];
}

function isTombstone(row: unknown): boolean {
  return (row as Record<string, unknown>).IsDeleted === 1;
}
