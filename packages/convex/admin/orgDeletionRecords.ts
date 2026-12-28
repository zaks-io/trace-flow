import { v } from 'convex/values';
import { internalMutation, type MutationCtx } from '../_generated/server';
import { internal } from '../_generated/api';
import type { Id, TableNames } from '../_generated/dataModel';
import { getSubscriptionByOrgId } from '../billing/currentPeriod';
import {
  activeDeleteCountKeys,
  type ActiveDeleteCountKey,
  deleteCounts,
  deletionRunArgs,
  emptyDeleteCounts,
  requireDeletionRun,
  unconfirmedStripeId,
} from './orgDeletionState';

const PAGE_SIZE = 500;
// A full recap is tens of kilobytes, so a whole page of them would pass Convex's read limit.
const RECAP_PAGE_SIZE = 100;

async function deleteOrgRecords(ctx: MutationCtx, orgId: Id<'organizations'>) {
  const counts = emptyDeleteCounts();
  let ops = 0;

  // Stop cost-alert work first, then remove every org-scoped row. Channels contain webhook
  // secrets, so delete them before lower-sensitivity history if a large org needs many batches.
  const costAlertMonitors = await ctx.db
    .query('costAlertMonitors')
    .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
    .take(PAGE_SIZE - ops);
  for (const monitor of costAlertMonitors) {
    if (ops >= PAGE_SIZE) return { counts, hasMore: true };
    if (monitor.schedulerId) {
      try {
        await ctx.scheduler.cancel(monitor.schedulerId);
      } catch {
        // The scheduled evaluation already completed or was canceled.
      }
    }
    await ctx.db.delete(monitor._id);
    ops++;
  }
  if (ops >= PAGE_SIZE) return { counts, hasMore: true };

  const uncountedTables = [
    'costAlertChannels',
    'costAlerts',
    'costAlertStates',
    'costAlertDeliveries',
    'apiKeyErasures',
  ] as const;
  for (const table of uncountedTables) {
    const rows = await ctx.db
      .query(table)
      .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
      .take(PAGE_SIZE - ops);
    for (const row of rows) {
      if (ops >= PAGE_SIZE) return { counts, hasMore: true };
      await ctx.db.delete(row._id);
      ops++;
    }
    if (ops >= PAGE_SIZE) return { counts, hasMore: true };
  }

  const recapLimit = Math.min(RECAP_PAGE_SIZE, PAGE_SIZE - ops);
  const recaps = await ctx.db
    .query('yearRecaps')
    .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
    .take(recapLimit);
  for (const { _id } of recaps) await ctx.db.delete(_id);
  ops += recaps.length;
  if (recaps.length === recapLimit) return { counts, hasMore: true };

  // Retired runtime rows still belong to the organization until approved data cleanup.
  for (const table of ['analystSandboxRunEvents', 'analystSandboxRuns'] as const) {
    const rows = await ctx.db
      .query(table)
      .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
      .take(PAGE_SIZE - ops);
    for (const row of rows) {
      await ctx.db.delete(row._id);
      ops++;
    }
    if (ops >= PAGE_SIZE) return { counts, hasMore: true };
  }

  // Helper: delete up to remaining budget from a query
  async function deleteBatch<T extends { _id: Id<TableNames> }>(
    items: T[],
    key: ActiveDeleteCountKey,
  ): Promise<boolean> {
    for (const item of items) {
      if (ops >= PAGE_SIZE) return true;
      await ctx.db.delete(item._id);
      counts[key] = (counts[key] ?? 0) + 1;
      ops++;
    }
    // A batch that consumes the whole page budget may have left more rows behind (a full
    // take() page), so signal the driver to run again rather than falling through to
    // hasMore:false and orphaning the remainder.
    return ops >= PAGE_SIZE;
  }

  // analystThreads rows stay until eraseAnalystConversations has removed what they point at.
  const analystUsage = await ctx.db
    .query('analystUsageLedger')
    .withIndex('by_org', (q) => q.eq('orgId', orgId))
    .take(PAGE_SIZE - ops);
  if (await deleteBatch(analystUsage, 'analystUsage')) return { counts, hasMore: true };

  const sessionOwners = await ctx.db
    .query('agentSessionOwners')
    .withIndex('by_org_session', (q) => q.eq('orgId', orgId))
    .take(PAGE_SIZE - ops);
  if (await deleteBatch(sessionOwners, 'agentSessionOwners')) return { counts, hasMore: true };

  const quotas = await ctx.db
    .query('providerQuotas')
    .withIndex('by_org_user_account', (q) => q.eq('orgId', orgId))
    .take(PAGE_SIZE - ops);
  if (await deleteBatch(quotas, 'providerQuotas')) return { counts, hasMore: true };

  const quotaSamples = await ctx.db
    .query('providerQuotaSamples')
    .withIndex('by_org_user_window', (q) => q.eq('orgId', orgId))
    .take(PAGE_SIZE - ops);
  if (await deleteBatch(quotaSamples, 'providerQuotaSamples')) return { counts, hasMore: true };

  const apiKeys = await ctx.db
    .query('apiKeys')
    .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
    .take(PAGE_SIZE);
  for (const apiKey of apiKeys) {
    if (ops >= PAGE_SIZE) return { counts, hasMore: true };
    await ctx.db.delete(apiKey._id);
    counts.apiKeys++;
    ops++;
  }
  if (apiKeys.length >= PAGE_SIZE) return { counts, hasMore: true };

  // Delete Collector Credentials and purge them from the collector edge KV, otherwise the deleted
  // org's collectors keep ingesting until their secret's own expiry.
  const collectorCreds = await ctx.db
    .query('collectorCredentials')
    .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
    .take(PAGE_SIZE - ops);
  for (const cred of collectorCreds) {
    if (ops >= PAGE_SIZE) return { counts, hasMore: true };
    await ctx.db.delete(cred._id);
    await ctx.scheduler.runAfter(0, internal.integrations.cloudflare.deleteCollectorCredFromKV, {
      hashedSecret: cred.hashedSecret,
    });
    counts.collectorCredentials++;
    ops++;
  }
  if (ops >= PAGE_SIZE) return { counts, hasMore: true };

  // Delete usage records
  const usageRecords = await ctx.db
    .query('usage')
    .withIndex('by_org_id_period', (q) => q.eq('orgId', orgId))
    .take(PAGE_SIZE - ops);
  if (await deleteBatch(usageRecords, 'usage')) return { counts, hasMore: true };

  // Delete addon purchases
  const addons = await ctx.db
    .query('addonPurchases')
    .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
    .take(PAGE_SIZE - ops);
  if (await deleteBatch(addons, 'addonPurchases')) return { counts, hasMore: true };

  // Clear stale user routing even when an interrupted prior attempt already removed membership.
  const orgUsers = await ctx.db
    .query('users')
    .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
    .take(PAGE_SIZE - ops);
  for (const user of orgUsers) {
    if (ops >= PAGE_SIZE) return { counts, hasMore: true };
    const invite = user.inviteId ? await ctx.db.get(user.inviteId) : null;
    await ctx.db.patch(user._id, {
      orgId: undefined,
      ...(invite?.orgId === orgId ? { inviteId: undefined } : {}),
    });
    ops++;
  }
  if (ops >= PAGE_SIZE) return { counts, hasMore: true };

  // Delete each active member's retired MCP sessions and refresh tokens, then mark it removed.
  // The status index finds only active members, so a member keeps that status until its rows are
  // gone, and the next batch returns to one whose rows outlast this batch's budget. These rows are
  // keyed by user alone, so a user who has already joined another organization keeps them.
  const members = await ctx.db
    .query('organizationMembers')
    .withIndex('by_org_id_status', (q) => q.eq('orgId', orgId).eq('status', 'active'))
    .take(PAGE_SIZE - ops);
  for (const member of members) {
    if (ops >= PAGE_SIZE) return { counts, hasMore: true };

    const user = await ctx.db.get(member.userId);
    if (user?.orgId === undefined || user.orgId === orgId) {
      const sessions = await ctx.db
        .query('mcpSessions')
        .withIndex('by_user_id', (q) => q.eq('userId', member.userId))
        .take(PAGE_SIZE - ops);
      if (await deleteBatch(sessions, 'mcpSessions')) return { counts, hasMore: true };

      const tokens = await ctx.db
        .query('mcpRefreshTokens')
        .withIndex('by_user_id', (q) => q.eq('userId', member.userId))
        .take(PAGE_SIZE - ops);
      if (await deleteBatch(tokens, 'mcpRefreshTokens')) return { counts, hasMore: true };
    }

    await ctx.db.patch(member._id, { status: 'removed', removedAt: Date.now() });
    counts.membersRemoved++;
    ops++;
  }

  // Delete invites
  const invites = await ctx.db
    .query('invites')
    .withIndex('by_org_id_status', (q) => q.eq('orgId', orgId))
    .take(PAGE_SIZE - ops);
  if (await deleteBatch(invites, 'invites')) return { counts, hasMore: true };

  // The member patch loop increments ops without going through deleteBatch, so re-check the
  // budget here: a fully-consumed page may have more members/invites still to process.
  return { counts, hasMore: ops >= PAGE_SIZE };
}

export const deleteOrgRecordsBatch = internalMutation({
  args: deletionRunArgs,
  returns: v.object({ counts: deleteCounts, hasMore: v.boolean() }),
  handler: async (ctx, args) => {
    const { deletion, org } = await requireDeletionRun(ctx, args);
    if (deletion.step !== 'convexRecords' && deletion.step !== 'finalSweep') {
      throw new Error('Organization deletion is not sweeping records');
    }

    const { counts, hasMore } = await deleteOrgRecords(ctx, org._id);
    const convexDeleted = deletion.convexDeleted;
    for (const key of activeDeleteCountKeys) {
      convexDeleted[key] = (convexDeleted[key] ?? 0) + (counts[key] ?? 0);
    }
    await ctx.db.patch(deletion._id, { convexDeleted });
    if (hasMore) return { counts, hasMore };
    if (deletion.step === 'convexRecords') {
      await ctx.db.patch(deletion._id, { step: 'billing', retryCount: 0 });
      return { counts, hasMore };
    }

    // Reading billing and marking the organization deleted in the last sweep transaction
    // closes the gap where a late writer could leave records or a subscription behind.
    const subscription = await getSubscriptionByOrgId(ctx, org._id);
    const pendingStripeId = deletion.pendingStripeId ?? unconfirmedStripeId(deletion, subscription);
    if (pendingStripeId !== undefined) {
      await ctx.db.patch(deletion._id, { pendingStripeId });
      return { counts, hasMore };
    }
    if (subscription) {
      for (const id of [subscription.gracePeriodSchedulerId, subscription.deletionSchedulerId]) {
        if (!id) continue;
        try {
          await ctx.scheduler.cancel(id);
        } catch {
          // The subscription may still point to a job that has already finished.
        }
      }
      await ctx.db.delete(subscription._id);
    }
    await ctx.db.patch(org._id, {
      deletionStartedAt: undefined,
      agentSnapshotCleanupFingerprint: undefined,
      agentSnapshotCleanupAt: undefined,
      deletedAt: Date.now(),
    });
    await ctx.db.patch(deletion._id, {
      step: 'complete',
      run: undefined,
      retryCount: 0,
      confirmedStripeIds: undefined,
    });
    return { counts, hasMore };
  },
});
