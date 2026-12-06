import { v } from 'convex/values';
import { internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import { internalMutation, internalQuery, type ActionCtx } from '../_generated/server';
import { getSubscriptionByOrgId } from '../billing/currentPeriod';
import { getStripeClient } from '../billing/stripe';
import { eraseOrganizationConversations } from './analystErasure';
import {
  deletionRunArgs,
  deletionStatusValidator,
  emptyDeleteCounts,
  getDeletion,
  getDeletionRun,
  readDeletionStatus,
  requireDeletionRun,
  scheduleDeletionRun,
  unconfirmedStripeId,
  type DeletionStatus,
} from './orgDeletionState';

// Convex actions can run for at most 30 minutes. A replacement can acquire the lease only after
// that limit, so it cannot start an external delete while the previous action is still running.
const LEASE_MS = 31 * 60_000;
const RUN_BUDGET_MS = 20 * 60_000;
const ERASURE_ATTEMPTS = 5;
const ERASURE_RETRY_BASE_MS = 60_000;

export const claimOrgDeletion = internalMutation({
  args: deletionRunArgs,
  returns: v.boolean(),
  handler: async (ctx, { orgId, runId }) => {
    const org = await ctx.db.get(orgId);
    if (!org || org.deletedAt !== undefined) return false;
    const deletion = await getDeletion(ctx, orgId);
    const now = Date.now();
    const run = { id: runId, expiresAt: now + LEASE_MS };
    if (deletion) {
      if ((deletion.run?.expiresAt ?? 0) > now || (deletion.nextRunAt ?? 0) > now) return false;
      await ctx.db.patch(deletion._id, {
        run,
        nextRunAt: undefined,
        failed: undefined,
        retryCount: deletion.retryCount >= ERASURE_ATTEMPTS ? 0 : deletion.retryCount,
      });
    } else {
      // A legacy deletion has the write fence but no confirmed steps. Keep its original fence
      // and recover from the beginning using the keys and subscription that still exist.
      if (org.deletionStartedAt === undefined) {
        await ctx.db.patch(orgId, { deletionStartedAt: now });
      }
      const subscription = await getSubscriptionByOrgId(ctx, orgId);
      await ctx.db.insert('orgDeletions', {
        orgId,
        step: 'agentIngestion',
        convexDeleted: emptyDeleteCounts(),
        pendingStripeId: subscription?.stripeSubscriptionId,
        stripeCanceled: false,
        retryCount: 0,
        run,
      });
    }
    return true;
  },
});

export const getOrgDeletionStatus = internalQuery({
  args: { orgId: v.id('organizations') },
  returns: v.union(v.null(), deletionStatusValidator),
  handler: async (ctx, { orgId }) => await readDeletionStatus(ctx, orgId),
});

export const getOrgDeletionWork = internalQuery({
  args: deletionRunArgs,
  handler: async (ctx, args) => {
    const active = await getDeletionRun(ctx, args);
    if (!active) return null;
    const { step, pendingStripeId } = active.deletion;
    return { step, pendingStripeId };
  },
});

export const confirmExternalErasure = internalMutation({
  args: {
    ...deletionRunArgs,
    step: v.union(v.literal('agentIngestion'), v.literal('tinybird')),
    datasources: v.optional(v.array(v.string())),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { deletion } = await requireDeletionRun(ctx, args);
    if (deletion.step !== args.step) throw new Error('Unexpected organization deletion step');
    await ctx.db.patch(deletion._id, {
      step: args.step === 'agentIngestion' ? 'tinybird' : 'convexRecords',
      tinybirdDatasources: args.datasources,
    });
    return null;
  },
});

export const confirmBillingErasure = internalMutation({
  args: { ...deletionRunArgs, canceledStripeId: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { deletion, org } = await requireDeletionRun(ctx, args);
    if (
      (deletion.step !== 'billing' && deletion.step !== 'finalSweep') ||
      deletion.pendingStripeId !== args.canceledStripeId
    ) {
      throw new Error('Unexpected organization billing deletion step');
    }

    const confirmedStripeIds = deletion.confirmedStripeIds ?? [];
    if (args.canceledStripeId !== undefined) confirmedStripeIds.push(args.canceledStripeId);
    const subscription = await getSubscriptionByOrgId(ctx, org._id);
    const pendingStripeId = unconfirmedStripeId({ confirmedStripeIds }, subscription);
    await ctx.db.patch(deletion._id, {
      pendingStripeId,
      confirmedStripeIds,
      stripeCanceled: confirmedStripeIds.length > 0,
      step:
        pendingStripeId !== undefined || deletion.step === 'finalSweep' ? deletion.step : 'analyst',
    });
    return null;
  },
});

export const deferOrgDeletion = internalMutation({
  args: deletionRunArgs,
  returns: v.null(),
  handler: async (ctx, args) => {
    const { deletion } = await requireDeletionRun(ctx, args);
    await scheduleDeletionRun(ctx, deletion, Date.now());
    return null;
  },
});

export const failOrgDeletion = internalMutation({
  args: deletionRunArgs,
  returns: v.null(),
  handler: async (ctx, args) => {
    const active = await getDeletionRun(ctx, args);
    if (!active) return null;
    const { deletion } = active;
    const retryErasure =
      (deletion.step === 'analyst' || deletion.step === 'finalSweep') &&
      deletion.pendingStripeId === undefined;
    const retryCount = retryErasure ? deletion.retryCount + 1 : 0;
    await ctx.db.patch(deletion._id, { failed: true, retryCount, run: undefined });
    if (retryErasure && retryCount < ERASURE_ATTEMPTS) {
      const retryAt = Date.now() + ERASURE_RETRY_BASE_MS * 2 ** (retryCount - 1);
      await scheduleDeletionRun(ctx, deletion, retryAt);
    }
    return null;
  },
});

async function cancelStripeSubscription(subscriptionId: string) {
  const { subscriptions } = getStripeClient();
  // A lost cancellation response leaves the ID pending. Stripe can confirm on the next attempt
  // whether the previous request succeeded. A missing subscription response does not prove that.
  const current = await subscriptions.retrieve(subscriptionId);
  if (current.id !== subscriptionId) throw new Error('Unexpected Stripe subscription');
  if (current.status === 'canceled') return;
  const canceled = await subscriptions.cancel(subscriptionId);
  if (canceled.id !== subscriptionId || canceled.status !== 'canceled') {
    throw new Error('Stripe did not confirm cancellation');
  }
}

export async function runOrgDeletion(
  ctx: ActionCtx,
  orgId: Id<'organizations'>,
): Promise<DeletionStatus | null> {
  const flow = internal.admin.orgDeletion;
  const args = { orgId, runId: crypto.randomUUID() };
  if (!(await ctx.runMutation(flow.claimOrgDeletion, args))) {
    return ctx.runQuery(flow.getOrgDeletionStatus, { orgId });
  }

  const deadline = Date.now() + RUN_BUDGET_MS;
  let step: DeletionStatus['step'] | undefined;
  try {
    for (;;) {
      const work = await ctx.runQuery(flow.getOrgDeletionWork, args);
      if (!work) break;
      step = work.step;
      if (Date.now() >= deadline) {
        await ctx.runMutation(flow.deferOrgDeletion, args);
        break;
      }
      const { pendingStripeId } = work;
      switch (step) {
        case 'agentIngestion':
          await ctx.runAction(internal.agentIngestionErasure.eraseOrganization, { orgId });
          await ctx.runMutation(flow.confirmExternalErasure, { ...args, step });
          break;
        case 'tinybird': {
          const result = await ctx.runAction(internal.integrations.tinybird.deleteOrgTraces, {
            orgId,
          });
          if (!result.deleted || Object.values(result.results).some((item) => !item.success)) {
            throw new Error('Tinybird did not confirm organization erasure');
          }
          await ctx.runMutation(flow.confirmExternalErasure, {
            ...args,
            step,
            datasources: Object.keys(result.results),
          });
          break;
        }
        case 'billing':
        case 'finalSweep':
          if (step === 'billing' || pendingStripeId !== undefined) {
            if (pendingStripeId !== undefined) await cancelStripeSubscription(pendingStripeId);
            await ctx.runMutation(flow.confirmBillingErasure, {
              ...args,
              canceledStripeId: pendingStripeId,
            });
            break;
          }
        // Fall through to the transactional sweep and finalization.
        case 'convexRecords':
          await ctx.runMutation(internal.admin.orgDeletionRecords.deleteOrgRecordsBatch, args);
          break;
        case 'analyst':
          await eraseOrganizationConversations(ctx, args, deadline);
          break;
        case 'complete':
          throw new Error('Organization deletion already completed');
      }
    }
  } catch {
    // Provider errors can contain request details. Keep the failed step in Convex for the admin.
    console.error('Organization deletion step failed', { orgId, step });
    await ctx.runMutation(flow.failOrgDeletion, args);
  }
  return ctx.runQuery(flow.getOrgDeletionStatus, { orgId });
}
