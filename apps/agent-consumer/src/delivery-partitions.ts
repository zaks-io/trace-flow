import {
  CATEGORIES,
  ROW_IDENTITY_FIELDS,
  factPartitionKey,
  rowIdentity,
  type Category,
} from './facts';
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
): Promise<string[]> {
  const dirtyDays = new Set<string>();
  const identities: Partial<Record<Category, string[]>> = {};
  for (const category of CATEGORIES) {
    identities[category] = (delivery.rows[category] as Record<string, unknown>[]).map((row) =>
      rowIdentity(row, ROW_IDENTITY_FIELDS[category]),
    );
  }
  // Finish every lookup before changing rows, so a failed request leaves the persisted recovery
  // plan intact.
  const identityDays = await lookupFactIdentityDays(env, delivery.orgId, identities);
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
      if (previous?.EventDay === day && previous.ContentHash === row.ContentHash) continue;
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
