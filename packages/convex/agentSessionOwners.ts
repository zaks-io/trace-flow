import { internal } from './_generated/api';
import { internalMutation } from './_generated/server';
import { v } from 'convex/values';
import type { Id } from './_generated/dataModel';
import { isLiveOrganization } from './auth/userHelpers';
import { getSubscriptionByOrgId } from './billing/currentPeriod';

// First-writer ownership for an Agent Session within an Organization. The claim
// exists only to protect ingestion ownership and dedupe — it is not a sharing or
// reassignment model. `UserId` stays out of Tinybird row identity.

// Refresh lastSeenAt at most once per day per session to avoid write amplification and OCC
// conflicts across concurrent Collector batches while keeping active long-lived sessions alive.
const LAST_SEEN_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;

// Retain session ownership until its facts are gone: they expire after one year (366 days in a leap
// year), and the weekly job that deletes them can run several days later or need another week.
export const SESSION_OWNER_RETENTION_MS = 400 * 24 * 60 * 60 * 1000;
const CLEANUP_BATCH_SIZE = 500;

export const claimStatusValidator = v.union(
  v.literal('claimed'),
  v.literal('owned'),
  v.literal('conflict'),
);

export type ClaimStatus = 'claimed' | 'owned' | 'conflict';

/**
 * First-writer decision table, factored out pure for testing. `null` existing
 * owner → the caller claims; same user → idempotent `owned`; different user →
 * `conflict`. Exported for unit testing.
 */
export function decideClaim(existingUserId: string | null, userId: string): ClaimStatus {
  if (existingUserId === null) return 'claimed';
  return existingUserId === userId ? 'owned' : 'conflict';
}

/**
 * Batched first-writer claim: resolve many `session_pk`s in ONE mutation instead of one mutation per
 * session. A multi-session ingest envelope (the collector batches its backfill) would otherwise pay a
 * separate Convex round-trip + OCC transaction per session, serializing the whole batch behind the
 * control plane. Here every claim commits in a single transaction; OCC still guarantees first-writer
 * per `(orgId, session_pk)` across concurrent batches, and a duplicate `session_pk` within the same
 * request is deduped so we never attempt two inserts for one key in one transaction.
 *
 * Returns one result per DISTINCT input `session_pk`; the caller maps statuses back by `sessionPk`.
 * Returns null when the organization is gone or being deleted. The route checks that before calling,
 * but only this transaction conflicts with deletion starting, so a claim cannot outlive its sweep.
 */
export const claimSessionsBatch = internalMutation({
  args: {
    orgId: v.id('organizations'),
    sessionPks: v.array(v.string()),
    userId: v.id('users'),
    collectorId: v.string(),
  },
  returns: v.union(
    v.null(),
    v.array(
      v.object({
        sessionPk: v.string(),
        status: claimStatusValidator,
        ownerUserId: v.id('users'),
      }),
    ),
  ),
  handler: async (ctx, args) => {
    if (!isLiveOrganization(await ctx.db.get(args.orgId))) return null;
    const now = Date.now();
    const results: { sessionPk: string; status: ClaimStatus; ownerUserId: Id<'users'> }[] = [];
    // Dedup within the request: the same session can appear across multiple files/cursors in one
    // batch, and inserting it twice in one transaction would create two owner rows.
    const seen = new Set<string>();

    for (const sessionPk of args.sessionPks) {
      if (seen.has(sessionPk)) continue;
      seen.add(sessionPk);

      const existing = await ctx.db
        .query('agentSessionOwners')
        .withIndex('by_org_session', (q) => q.eq('orgId', args.orgId).eq('sessionPk', sessionPk))
        .unique();

      if (!existing) {
        await ctx.db.insert('agentSessionOwners', {
          orgId: args.orgId,
          sessionPk,
          userId: args.userId,
          collectorId: args.collectorId,
          claimedAt: now,
          lastSeenAt: now,
        });
        results.push({ sessionPk, status: 'claimed', ownerUserId: args.userId });
        continue;
      }

      const status = decideClaim(existing.userId, args.userId);
      if (
        status === 'owned' &&
        (existing.lastSeenAt === undefined ||
          now - existing.lastSeenAt >= LAST_SEEN_REFRESH_INTERVAL_MS)
      ) {
        await ctx.db.patch(existing._id, { lastSeenAt: now });
      }

      results.push({
        sessionPk,
        status,
        ownerUserId: existing.userId,
      });
    }

    return results;
  },
});

export const cleanupStaleOwners = internalMutation({
  args: {},
  returns: v.object({ deleted: v.number(), backfilled: v.number(), kept: v.number() }),
  handler: async (ctx) => {
    const now = Date.now();
    const cutoff = now - SESSION_OWNER_RETENTION_MS;
    let backfilled = 0;
    let deleted = 0;
    let kept = 0;

    // 1. Stamp pre-rollout rows (lastSeenAt === undefined) with `now` rather than deleting by
    // claimedAt: a session claimed earlier may have uploaded facts right up to rollout, so
    // claimedAt cannot guarantee its 365-day Tinybird facts have expired.
    const legacyRows = await ctx.db
      .query('agentSessionOwners')
      .withIndex('by_last_seen_at', (q) => q.eq('lastSeenAt', undefined))
      .take(CLEANUP_BATCH_SIZE);
    for (const row of legacyRows) {
      await ctx.db.patch(row._id, { lastSeenAt: now });
      backfilled++;
    }

    // 2. Delete stamped rows inactive past retention (numbers sort after undefined). Unlimited
    // organizations keep their facts, so their owners are stamped again instead: a session without
    // an owner could be claimed by another user and merged into the first user's history.
    const remaining = CLEANUP_BATCH_SIZE - backfilled;
    if (remaining > 0) {
      const staleStamped = await ctx.db
        .query('agentSessionOwners')
        .withIndex('by_last_seen_at', (q) => q.gte('lastSeenAt', 0).lt('lastSeenAt', cutoff))
        .take(remaining);
      const keepsHistory = new Map<Id<'organizations'>, boolean>();
      for (const row of staleStamped) {
        let keep = keepsHistory.get(row.orgId);
        if (keep === undefined) {
          keep = (await getSubscriptionByOrgId(ctx, row.orgId))?.tier === 'unlimited';
          keepsHistory.set(row.orgId, keep);
        }
        if (keep) {
          await ctx.db.patch(row._id, { lastSeenAt: now });
          kept++;
        } else {
          await ctx.db.delete(row._id);
          deleted++;
        }
      }
    }

    if (backfilled + deleted + kept === CLEANUP_BATCH_SIZE) {
      await ctx.scheduler.runAfter(0, internal.agentSessionOwners.cleanupStaleOwners, {});
    }

    return { deleted, backfilled, kept };
  },
});
