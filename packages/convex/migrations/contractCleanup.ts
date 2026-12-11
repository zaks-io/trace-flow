import { internalMutation } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { v } from 'convex/values';

const DEFAULT_BATCH_SIZE = 100;
const MAX_BATCH_SIZE = 250;

const cleanupBatchArgs = {
  cursor: v.optional(v.union(v.string(), v.null())),
  batchSize: v.optional(v.number()),
  dryRun: v.optional(v.boolean()),
};

function resolveCleanupBatchOpts(args: {
  cursor?: string | null;
  batchSize?: number;
  dryRun?: boolean;
}) {
  if (args.batchSize !== undefined && !Number.isFinite(args.batchSize)) {
    throw new Error('batchSize must be a finite number');
  }
  return {
    dryRun: args.dryRun ?? true,
    cursor: args.cursor ?? null,
    numItems: Math.max(
      1,
      Math.min(MAX_BATCH_SIZE, Math.floor(args.batchSize ?? DEFAULT_BATCH_SIZE)),
    ),
  };
}

/**
 * Paginated, idempotent cleanup for legacy `subscriptions.stripeCustomerId` fields after
 * TRA-518 stops all reads and writes on `subscriptions.stripeCustomerId` in favor of
 * `organizations.stripeCustomerId`.
 *
 * - If `organizations.stripeCustomerId` already matches (and ownership is unambiguous across all
 *   organizations and subscriptions), unsets `subscriptions.stripeCustomerId`.
 * - If `organizations.stripeCustomerId` is missing and ownership is unambiguous across all
 *   organizations and subscriptions, backfills it on the organization and unsets the subscription
 *   field in the same transaction.
 * - If the organization is missing, either stored ID is blank, the organization holds a different
 *   `stripeCustomerId`, the organization's subscriptions disagree, or any other organization or
 *   other organization's subscription claims that `stripeCustomerId`, leaves both rows untouched
 *   and counts a conflict for operator inspection.
 *
 * Defaults to `dryRun: true` so operators can inspect counts before mutating.
 */
export const clearSubscriptionStripeCustomerIds = internalMutation({
  args: cleanupBatchArgs,
  returns: v.object({
    dryRun: v.boolean(),
    scanned: v.number(),
    wouldPatch: v.number(),
    wouldBackfillOrgs: v.number(),
    patched: v.number(),
    backfilledOrgs: v.number(),
    skipped: v.number(),
    conflicts: v.number(),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, args) => {
    const { dryRun, cursor, numItems } = resolveCleanupBatchOpts(args);
    const page = await ctx.db.query('subscriptions').paginate({ cursor, numItems });
    const scanned = page.page.length;
    let wouldPatch = 0;
    let wouldBackfillOrgs = 0;
    let patched = 0;
    let backfilledOrgs = 0;
    let skipped = 0;
    let conflicts = 0;
    const orgCache = new Map<Id<'organizations'>, Doc<'organizations'> | null>();
    const orgOwnersCache = new Map<string, Id<'organizations'>[]>();
    const subClaimerOrgCache = new Map<string, Set<Id<'organizations'>>>();
    const orgSubCustomerCache = new Map<Id<'organizations'>, Set<string>>();
    const backfilledOrgIds = new Set<Id<'organizations'>>();

    async function getOrgCached(orgId: Id<'organizations'>): Promise<Doc<'organizations'> | null> {
      if (!orgCache.has(orgId)) {
        orgCache.set(orgId, await ctx.db.get(orgId));
      }
      return orgCache.get(orgId) ?? null;
    }

    async function isOwnedByOtherOrg(
      customerId: string,
      orgId: Id<'organizations'>,
    ): Promise<boolean> {
      let owners = orgOwnersCache.get(customerId);
      if (!owners) {
        const docs = await ctx.db
          .query('organizations')
          .withIndex('by_stripe_customer_id', (q) => q.eq('stripeCustomerId', customerId))
          .take(2);
        owners = docs.map((doc) => doc._id);
        orgOwnersCache.set(customerId, owners);
      }
      return owners.some((ownerId) => ownerId !== orgId);
    }

    async function isClaimedByOtherOrgSub(
      customerId: string,
      orgId: Id<'organizations'>,
    ): Promise<boolean> {
      let claimerOrgIds = subClaimerOrgCache.get(customerId);
      if (!claimerOrgIds) {
        claimerOrgIds = new Set<Id<'organizations'>>();
        for await (const row of ctx.db
          .query('subscriptions')
          .withIndex('by_stripe_customer_id', (q) => q.eq('stripeCustomerId', customerId))) {
          claimerOrgIds.add(row.orgId);
          if (claimerOrgIds.size >= 2) break;
        }
        subClaimerOrgCache.set(customerId, claimerOrgIds);
      }
      for (const claimerOrgId of claimerOrgIds) {
        if (claimerOrgId !== orgId) return true;
      }
      return false;
    }

    async function hasConflictingOrgSub(
      orgId: Id<'organizations'>,
      customerId: string,
    ): Promise<boolean> {
      let customerIds = orgSubCustomerCache.get(orgId);
      if (!customerIds) {
        customerIds = new Set<string>();
        for await (const row of ctx.db
          .query('subscriptions')
          .withIndex('by_org_id', (q) => q.eq('orgId', orgId))) {
          if (row.stripeCustomerId !== undefined) {
            customerIds.add(row.stripeCustomerId);
            if (customerIds.size >= 2) break;
          }
        }
        orgSubCustomerCache.set(orgId, customerIds);
      }
      for (const existingCustomerId of customerIds) {
        if (existingCustomerId !== customerId) return true;
      }
      return false;
    }

    for (const sub of page.page) {
      const subCustomerId = sub.stripeCustomerId;
      if (subCustomerId === undefined) {
        skipped++;
        continue;
      }

      if (subCustomerId.trim() === '') {
        conflicts++;
        continue;
      }

      const org = await getOrgCached(sub.orgId);
      if (!org) {
        conflicts++;
        continue;
      }

      if (org.stripeCustomerId !== undefined && org.stripeCustomerId !== subCustomerId) {
        conflicts++;
        continue;
      }

      const [ownedByOtherOrg, claimedByOtherOrgSub, orgHasConflictingSub] = await Promise.all([
        isOwnedByOtherOrg(subCustomerId, org._id),
        isClaimedByOtherOrgSub(subCustomerId, org._id),
        hasConflictingOrgSub(org._id, subCustomerId),
      ]);
      if (ownedByOtherOrg || claimedByOtherOrgSub || orgHasConflictingSub) {
        conflicts++;
        continue;
      }

      const needsOrgBackfill = org.stripeCustomerId === undefined && !backfilledOrgIds.has(org._id);
      if (needsOrgBackfill) {
        wouldBackfillOrgs++;
        backfilledOrgIds.add(org._id);
      }
      wouldPatch++;

      if (!dryRun) {
        if (needsOrgBackfill) {
          await ctx.db.patch(org._id, { stripeCustomerId: subCustomerId });
          orgCache.set(org._id, { ...org, stripeCustomerId: subCustomerId });
          const cachedOwners = orgOwnersCache.get(subCustomerId);
          if (cachedOwners && !cachedOwners.includes(org._id)) {
            cachedOwners.push(org._id);
          }
          backfilledOrgs++;
        }
        await ctx.db.patch(sub._id, { stripeCustomerId: undefined });
        patched++;
      }
    }

    return {
      dryRun,
      scanned,
      wouldPatch,
      wouldBackfillOrgs,
      patched,
      backfilledOrgs,
      skipped,
      conflicts,
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});

/**
 * Paginated, idempotent cleanup for retired user-scoped `alerts` rows after TRA-518
 * retires `alerts.ts` writes and removes legacy trace-alert UI in favor of `costAlerts`.
 *
 * Defaults to `dryRun: true` so operators can inspect counts before deleting.
 */
export const clearLegacyAlerts = internalMutation({
  args: cleanupBatchArgs,
  returns: v.object({
    dryRun: v.boolean(),
    scanned: v.number(),
    wouldDelete: v.number(),
    deleted: v.number(),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, args) => {
    const { dryRun, cursor, numItems } = resolveCleanupBatchOpts(args);
    const page = await ctx.db.query('alerts').paginate({ cursor, numItems });
    const scanned = page.page.length;
    const wouldDelete = scanned;
    let deleted = 0;

    if (!dryRun) {
      for (const row of page.page) {
        await ctx.db.delete(row._id);
        deleted++;
      }
    }

    return {
      dryRun,
      scanned,
      wouldDelete,
      deleted,
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});
