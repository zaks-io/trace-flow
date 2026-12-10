import { internalMutation } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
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
 * - If `organizations.stripeCustomerId` already matches (and no other organization holds the
 *   same ID), unsets `subscriptions.stripeCustomerId`.
 * - If `organizations.stripeCustomerId` is missing and no other organization owns the legacy ID,
 *   backfills it on the organization and unsets the subscription field in the same transaction.
 * - If the organization is missing, the legacy ID is blank, the organization holds a different
 *   `stripeCustomerId`, or another organization already owns that `stripeCustomerId`, leaves both
 *   rows untouched and counts a conflict for operator inspection.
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
    const pageCustomerOrgs = new Map<string, Set<Id<'organizations'>>>();
    for (const sub of page.page) {
      if (sub.stripeCustomerId !== undefined && sub.stripeCustomerId.trim() !== '') {
        let orgIds = pageCustomerOrgs.get(sub.stripeCustomerId);
        if (!orgIds) {
          orgIds = new Set();
          pageCustomerOrgs.set(sub.stripeCustomerId, orgIds);
        }
        orgIds.add(sub.orgId);
      }
    }
    const claimedCustomerOwners = new Map<string, Id<'organizations'>>();
    const claimedOrgCustomers = new Map<Id<'organizations'>, string>();

    for (const sub of page.page) {
      if (sub.stripeCustomerId === undefined) {
        skipped++;
        continue;
      }

      if (sub.stripeCustomerId.trim() === '') {
        conflicts++;
        continue;
      }

      const org = await ctx.db.get(sub.orgId);
      if (!org) {
        conflicts++;
        continue;
      }

      const effectiveOrgCustomerId = org.stripeCustomerId ?? claimedOrgCustomers.get(org._id);
      if (effectiveOrgCustomerId && effectiveOrgCustomerId !== sub.stripeCustomerId) {
        conflicts++;
        continue;
      }

      const existingOwners = await ctx.db
        .query('organizations')
        .withIndex('by_stripe_customer_id', (q) => q.eq('stripeCustomerId', sub.stripeCustomerId))
        .collect();
      const ownedByOtherOrg = existingOwners.some((owner) => owner._id !== org._id);
      const claimedOwner = claimedCustomerOwners.get(sub.stripeCustomerId);
      const claimedByOtherOrg = claimedOwner !== undefined && claimedOwner !== org._id;
      const needsOrgBackfill = !effectiveOrgCustomerId;
      const ambiguousInBatch =
        needsOrgBackfill && (pageCustomerOrgs.get(sub.stripeCustomerId)?.size ?? 0) > 1;
      if (ownedByOtherOrg || claimedByOtherOrg || ambiguousInBatch) {
        conflicts++;
        continue;
      }

      if (needsOrgBackfill) {
        wouldBackfillOrgs++;
        claimedOrgCustomers.set(org._id, sub.stripeCustomerId);
      }
      claimedCustomerOwners.set(sub.stripeCustomerId, org._id);
      wouldPatch++;

      if (!dryRun) {
        if (needsOrgBackfill) {
          await ctx.db.patch(org._id, { stripeCustomerId: sub.stripeCustomerId });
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
