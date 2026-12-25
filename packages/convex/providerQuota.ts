import { v, type Infer } from 'convex/values';
import { internal } from './_generated/api';
import { internalMutation } from './_generated/server';
import { isLiveOrganization } from './auth/userHelpers';
import { providerQuotaReadingFields } from './providerQuotaSchema';

// How much of each user's own coding subscription is left. Readings belong to the user who reported
// them, inside one Organization, and are never joined to Repos, Projects or Agent Sessions. See
// docs/adr/0016-provider-usage-tracking.md.

type QuotaWindow = Infer<typeof providerQuotaReadingFields.windows>[number];

// The longest regular limit is weekly, so an account unseen for longer is no longer in use here.
const CURRENT_ACCOUNT_MS = 8 * 24 * 60 * 60 * 1000;
// Far more than one person uses. Account keys are hashes nobody can check, so the read is bounded.
export const MAX_CURRENT_ACCOUNTS = 32;
// Codex moves a window's reset time by a few seconds from one reading to the next.
const SAME_RESET_SECONDS = 120;
export const PROVIDER_QUOTA_RETENTION_MS = 370 * 24 * 60 * 60 * 1000;
const CLEANUP_BATCH_SIZE = 500;

/** Whether `next` says something history does not already hold. Exported for unit testing. */
export function isNewSample(previous: QuotaWindow | undefined, next: QuotaWindow): boolean {
  if (!previous) return true;
  if (Math.round(previous.usedPercent) !== Math.round(next.usedPercent)) return true;
  // An untouched limit has not started its window, so its reset time only follows the clock.
  if (Math.round(next.usedPercent) === 0) return false;
  if (previous.resetsAt === null || next.resetsAt === null) {
    return previous.resetsAt !== next.resetsAt;
  }
  return Math.abs(previous.resetsAt - next.resetsAt) > SAME_RESET_SECONDS;
}

/**
 * Stores one machine's readings and returns the user's accounts seen recently from any machine.
 * Returns null when the organization is gone or being deleted. Only this transaction conflicts with
 * deletion starting, so a reading cannot outlive its sweep.
 */
export const report = internalMutation({
  args: {
    orgId: v.id('organizations'),
    userId: v.id('users'),
    readings: v.array(v.object(providerQuotaReadingFields)),
  },
  returns: v.union(
    v.null(),
    v.array(v.object({ ...providerQuotaReadingFields, observedAt: v.number() })),
  ),
  handler: async (ctx, { orgId, userId, readings }) => {
    if (!isLiveOrganization(await ctx.db.get(orgId))) return null;
    const observedAt = Date.now();

    for (const reading of readings) {
      const { provider, accountKey } = reading;
      const existing = await ctx.db
        .query('providerQuotas')
        .withIndex('by_org_user_account', (q) =>
          q
            .eq('orgId', orgId)
            .eq('userId', userId)
            .eq('provider', provider)
            .eq('accountKey', accountKey),
        )
        .unique();

      for (const window of reading.windows) {
        if (
          !isNewSample(
            existing?.windows.find(({ key }) => key === window.key),
            window,
          )
        )
          continue;
        await ctx.db.insert('providerQuotaSamples', {
          orgId,
          userId,
          provider,
          accountKey,
          windowKey: window.key,
          usedPercent: window.usedPercent,
          resetsAt: window.resetsAt,
          observedAt,
        });
      }

      if (existing) await ctx.db.patch(existing._id, { ...reading, observedAt });
      else await ctx.db.insert('providerQuotas', { orgId, userId, ...reading, observedAt });
    }

    const accounts = await ctx.db
      .query('providerQuotas')
      .withIndex('by_org_user_observed_at', (q) =>
        q
          .eq('orgId', orgId)
          .eq('userId', userId)
          .gt('observedAt', observedAt - CURRENT_ACCOUNT_MS),
      )
      .order('desc')
      .take(MAX_CURRENT_ACCOUNTS);
    return accounts.map(({ provider, accountKey, accountHint, plan, windows, observedAt }) => ({
      provider,
      accountKey,
      accountHint,
      plan,
      windows,
      observedAt,
    }));
  },
});

export const cleanupOldReadings = internalMutation({
  args: {},
  returns: v.object({ deleted: v.number() }),
  handler: async (ctx) => {
    const cutoff = Date.now() - PROVIDER_QUOTA_RETENTION_MS;
    let deleted = 0;
    for (const table of ['providerQuotaSamples', 'providerQuotas'] as const) {
      const rows = await ctx.db
        .query(table)
        .withIndex('by_observed_at', (q) => q.lt('observedAt', cutoff))
        .take(CLEANUP_BATCH_SIZE - deleted);
      for (const row of rows) await ctx.db.delete(row._id);
      deleted += rows.length;
    }
    if (deleted === CLEANUP_BATCH_SIZE) {
      await ctx.scheduler.runAfter(0, internal.providerQuota.cleanupOldReadings, {});
    }
    return { deleted };
  },
});
