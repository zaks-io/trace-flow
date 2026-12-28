import {
  query,
  action,
  internalAction,
  internalMutation,
  type ActionCtx,
} from '../_generated/server';
import { v } from 'convex/values';
import { requireAdmin } from '../auth/users';
import { requireAuthenticated } from '../auth/auth';
import { isLiveOrganization } from '../auth/userHelpers';
import { internal } from '../_generated/api';
import { organizationValidator, subscriptionTierValidator } from '../validators';
import { scheduleKVSync } from '../billing/subscriptions';
import { ensureOrgHasSubscription } from '../auth/organizations';
import { assertNoHistoryExpirySweep } from '../agentHistoryExpiry';
import { TIER_CONFIG } from '@trace-flow/types';
import { runOrgDeletion } from './orgDeletion';
import {
  deletionResultForDashboard,
  previousDeletionResult,
  deletionStatusValidator,
  readDeletionStatus,
} from './orgDeletionState';

async function requireAdminAction(ctx: ActionCtx) {
  await requireAuthenticated(ctx);
  const isAdmin = await ctx.runQuery(internal.auth.users.isAdminInternal);
  if (!isAdmin) throw new Error('Admin access required');
}

export const stats = query({
  args: {},
  returns: v.object({
    userCount: v.number(),
    orgCount: v.number(),
    apiKeyCount: v.number(),
    modelPricingCount: v.number(),
    subscriptionCount: v.number(),
    tierBreakdown: v.object({
      hobby: v.number(),
      pro: v.number(),
      unlimited: v.number(),
    }),
  }),
  handler: async (ctx) => {
    await requireAdmin(ctx);

    const [users, orgs, apiKeys, modelPricing, subscriptions] = await Promise.all([
      ctx.db.query('users').collect(),
      ctx.db.query('organizations').collect(),
      ctx.db.query('apiKeys').collect(),
      ctx.db.query('modelPricing').collect(),
      ctx.db.query('subscriptions').collect(),
    ]);

    const tierBreakdown = { hobby: 0, pro: 0, unlimited: 0 };
    for (const sub of subscriptions) tierBreakdown[sub.tier]++;

    return {
      userCount: users.length,
      orgCount: orgs.filter((o) => !o.deletedAt).length,
      apiKeyCount: apiKeys.length,
      modelPricingCount: modelPricing.length,
      subscriptionCount: subscriptions.length,
      tierBreakdown,
    };
  },
});

export const listOrgs = query({
  args: {},
  returns: v.array(organizationValidator),
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const orgs = await ctx.db.query('organizations').collect();
    return orgs.filter((o) => !o.deletedAt);
  },
});

// --- Subscription Health ---

const orgHealthIssue = v.union(
  v.literal('no_subscription'),
  v.literal('period_expired'),
  v.literal('suspended'),
  v.literal('canceled'),
);

const orgHealthRowValidator = v.object({
  _id: v.id('organizations'),
  name: v.string(),
  ownerEmail: v.optional(v.string()),
  subscription: v.union(
    v.null(),
    v.object({
      _id: v.id('subscriptions'),
      tier: subscriptionTierValidator,
      status: v.union(
        v.literal('active'),
        v.literal('grace'),
        v.literal('suspended'),
        v.literal('canceled'),
      ),
      monthlyUnits: v.number(),
      addonUnits: v.number(),
      currentPeriodStart: v.number(),
      currentPeriodEnd: v.number(),
      stripeSubscriptionId: v.optional(v.string()),
    }),
  ),
  issues: v.array(orgHealthIssue),
});

export const listOrgSubscriptionHealth = query({
  args: {},
  returns: v.array(orgHealthRowValidator),
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const orgs = await ctx.db.query('organizations').collect();
    const activeOrgs = orgs.filter((o) => !o.deletedAt);

    // Batch-load subscriptions and owners upfront to avoid N+1 queries
    const [allSubs, allOwners] = await Promise.all([
      ctx.db.query('subscriptions').collect(),
      Promise.all(activeOrgs.map((org) => ctx.db.get(org.ownerId))),
    ]);
    const subsByOrg = new Map(allSubs.map((s) => [s.orgId, s]));
    const ownersByOrg = new Map(activeOrgs.map((org, i) => [org._id, allOwners[i]] as const));

    const now = Date.now();
    const rows = activeOrgs.map((org) => {
      const sub = subsByOrg.get(org._id);
      const owner = ownersByOrg.get(org._id);

      const issues: ('no_subscription' | 'period_expired' | 'suspended' | 'canceled')[] = [];
      if (!sub) {
        issues.push('no_subscription');
      } else {
        if (sub.status === 'suspended') issues.push('suspended');
        if (sub.status === 'canceled') issues.push('canceled');
        if (sub.currentPeriodEnd < now) issues.push('period_expired');
      }

      return {
        _id: org._id,
        name: org.name,
        ownerEmail: owner?.email,
        subscription: sub
          ? {
              _id: sub._id,
              tier: sub.tier,
              status: sub.status,
              monthlyUnits: sub.monthlyUnits,
              addonUnits: sub.addonUnits,
              currentPeriodStart: sub.currentPeriodStart,
              currentPeriodEnd: sub.currentPeriodEnd,
              stripeSubscriptionId: sub.stripeSubscriptionId,
            }
          : null,
        issues,
      };
    });

    // Sort: orgs with issues first
    rows.sort((a, b) => b.issues.length - a.issues.length);
    return rows;
  },
});

export const forceActivateSubscription = internalMutation({
  args: {
    orgId: v.id('organizations'),
    tier: v.optional(subscriptionTierValidator),
    monthlyUnits: v.optional(v.number()),
    periodDays: v.optional(v.number()),
  },
  returns: v.id('subscriptions'),
  handler: async (ctx, args) => {
    if (!isLiveOrganization(await ctx.db.get(args.orgId))) {
      throw new Error('This organization is deleted or being deleted.');
    }
    let sub = await ctx.db
      .query('subscriptions')
      .withIndex('by_org_id', (q) => q.eq('orgId', args.orgId))
      .first();

    if (!sub) {
      await ensureOrgHasSubscription(ctx, args.orgId);
      sub = await ctx.db
        .query('subscriptions')
        .withIndex('by_org_id', (q) => q.eq('orgId', args.orgId))
        .first();
      if (!sub) throw new Error('Failed to create subscription');
    }

    // Cancel pending schedulers
    for (const id of [sub.gracePeriodSchedulerId, sub.deletionSchedulerId]) {
      if (id) {
        try {
          await ctx.scheduler.cancel(id);
        } catch {
          // Already completed or canceled
        }
      }
    }

    const tier = args.tier ?? sub.tier ?? 'hobby';
    if ((tier === 'unlimited') !== (sub.tier === 'unlimited')) {
      await assertNoHistoryExpirySweep(ctx);
    }
    const monthlyUnits = args.monthlyUnits ?? TIER_CONFIG[tier].monthlyUnits;
    const periodDays = Math.max(1, Math.min(365, Math.floor(args.periodDays ?? 30)));
    const now = Date.now();

    await ctx.db.patch(sub._id, {
      status: 'active',
      tier,
      monthlyUnits,
      currentPeriodStart: now,
      currentPeriodEnd: now + periodDays * 24 * 60 * 60 * 1000,
      currentPeriodOverageSpentCents: 0,
      gracePeriodSchedulerId: undefined,
      deletionSchedulerId: undefined,
      // Drop paid-plan settings, so Unlimited usage reported late cannot buy units after a downgrade.
      ...(tier === 'unlimited' && { autoOverage: false, cancelAtPeriodEnd: undefined }),
    });

    await scheduleKVSync(ctx, sub._id);
    return sub._id;
  },
});

export const forceActivateAndVerify = action({
  args: {
    orgId: v.id('organizations'),
    tier: v.optional(subscriptionTierValidator),
    monthlyUnits: v.optional(v.number()),
    periodDays: v.optional(v.number()),
  },
  returns: v.object({
    success: v.boolean(),
    kvVerified: v.boolean(),
  }),
  handler: async (ctx, args) => {
    await requireAdminAction(ctx);

    await ctx.runMutation(internal.admin.admin.forceActivateSubscription, {
      orgId: args.orgId,
      tier: args.tier,
      monthlyUnits: args.monthlyUnits,
      periodDays: args.periodDays,
    });

    // Sync directly rather than relying on the scheduled sync
    const sub = await ctx.runQuery(internal.billing.subscriptions.getByOrgId, {
      orgId: args.orgId,
    });
    if (!sub) throw new Error('Subscription not found after activation');

    await ctx.runAction(internal.integrations.cloudflare.syncSubscriptionToKV, {
      orgId: sub.orgId,
      tier: sub.tier,
      monthlyUnits: sub.monthlyUnits,
      addonUnits: sub.addonUnits,
      status: sub.status,
      currentPeriodStart: sub.currentPeriodStart,
      currentPeriodEnd: sub.currentPeriodEnd,
      autoOverage: sub.autoOverage,
      overageCapCents: sub.overageCapCents,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
    });

    const kvVerified = await ctx.runAction(internal.integrations.cloudflare.checkSubscriptionInKV, {
      orgId: args.orgId,
    });

    return { success: true, kvVerified };
  },
});

// --- Org Deletion ---

export const orgDeletionStatus = query({
  args: { orgId: v.id('organizations') },
  returns: v.union(v.null(), deletionStatusValidator),
  handler: async (ctx, { orgId }) => {
    await requireAdmin(ctx);
    return await readDeletionStatus(ctx, orgId);
  },
});

export const deleteOrgData = action({
  args: { orgId: v.id('organizations'), reportProgress: v.optional(v.boolean()) },
  returns: v.union(deletionStatusValidator, previousDeletionResult),
  handler: async (ctx, { orgId, reportProgress }) => {
    await requireAdminAction(ctx);
    const result = await runOrgDeletion(ctx, orgId, { adminRetry: true });
    if (result === null) throw new Error('Organization not found');
    return reportProgress ? result : deletionResultForDashboard(result);
  },
});

export const deleteOrgDataScheduled = internalAction({
  args: { orgId: v.id('organizations'), scheduledFor: v.optional(v.number()) },
  returns: v.union(v.null(), deletionStatusValidator),
  handler: async (ctx, { orgId, scheduledFor }) =>
    await runOrgDeletion(ctx, orgId, { scheduledFor }),
});
