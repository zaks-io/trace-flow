import { ConvexError, v } from 'convex/values';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from './_generated/server';
import { getActiveOrganizationMembership, getCurrentUser } from './auth/userHelpers';
import { rateLimiter } from './rateLimits';
import { recapStatsValidator, recapStatus } from './recapSchema';

// A recap is built once per person per year: when they sign in, or by `buildMissing` for everyone who
// has not by the time the year is over. Most tiers lose agent facts a year after the event, so it
// cannot be rebuilt later from the same data.
export const RECAP_YEAR = 2026;
// The weekly history sweep (agentHistoryExpiry.ts) first deletes days of 2026 on Sunday, January 3 at
// 05:50 UTC; a later build would be missing the start of the year. Finished recaps stay readable.
export const RECAP_BUILDS_UNTIL = Date.UTC(2027, 0, 3);

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
/** The privacy policy promises that coding-agent aggregates are gone after a year. */
const KEEP_MS = 365 * 24 * HOUR_MS;
const EXPIRY_BATCH = 100;
/** How long a build that did not finish, found nothing or failed keeps the next sign-in from trying. */
const RESTART_AFTER_MS = { building: 15 * MINUTE_MS, empty: 24 * HOUR_MS, failed: HOUR_MS };
const RETRY_AFTER_MS = MINUTE_MS;
/** Only a browser knows someone's time zone. The story names this one wherever it gives an hour. */
const UNKNOWN_TIME_ZONE = 'UTC';
/** `buildMissing` spreads its builds out, because each is nine Tinybird reads. */
const PEOPLE_PER_PAGE = 10;
const BUILD_SPACING_MS = 6 * 1000;

function assertTimeZone(timeZone: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    throw new ConvexError('That time zone is not recognized');
  }
}

async function ownRecap(ctx: QueryCtx | MutationCtx): Promise<Doc<'yearRecaps'> | null> {
  const active = await getActiveOrganizationMembership(ctx, await getCurrentUser(ctx));
  if (!active) return null;
  return findRecap(ctx, active.orgId, active.user._id);
}

function findRecap(
  ctx: QueryCtx | MutationCtx,
  orgId: Id<'organizations'>,
  userId: Id<'users'>,
): Promise<Doc<'yearRecaps'> | null> {
  return ctx.db
    .query('yearRecaps')
    .withIndex('by_org_user_year', (q) =>
      q.eq('orgId', orgId).eq('userId', userId).eq('year', RECAP_YEAR),
    )
    .unique();
}

/**
 * Starts the signed-in person's recap unless they already have one. Safe to call on every sign-in.
 * Returns `kept` when what they have stands, `closed` when they have none and builds are over, and
 * `unavailable` without an active organization.
 */
export const ensure = mutation({
  args: {
    timeZone: v.string(),
    /** The person asked again after an empty or failed build. */
    retry: v.optional(v.boolean()),
  },
  returns: v.union(
    v.literal('started'),
    v.literal('kept'),
    v.literal('closed'),
    v.literal('unavailable'),
  ),
  handler: async (ctx, { timeZone, retry }) => {
    const now = Date.now();
    const active = await getActiveOrganizationMembership(ctx, await getCurrentUser(ctx));
    if (!active) return 'unavailable';

    const existing = await findRecap(ctx, active.orgId, active.user._id);
    if (existing?.status === 'ready') return 'kept';
    const age = existing ? now - existing.requestedAt : Infinity;
    if (now >= RECAP_BUILDS_UNTIL) {
      const finishing = existing?.status === 'building' && age < RESTART_AFTER_MS.building;
      return finishing ? 'kept' : 'closed';
    }
    if (existing) {
      const wait =
        retry && existing.status !== 'building'
          ? RETRY_AFTER_MS
          : RESTART_AFTER_MS[existing.status];
      if (age < wait) return 'kept';
    }

    assertTimeZone(timeZone);
    const { ok } = await rateLimiter.limit(ctx, 'buildRecap', {
      key: `${active.orgId}:${active.user._id}`,
    });
    if (!ok) return 'kept';
    const recapId = existing?._id ?? (await insertRecap(ctx, active, timeZone));
    await startBuild(ctx, recapId, timeZone);
    return 'started';
  },
});

/**
 * Builds a recap for everyone still without one, in their current organization. Runs several times
 * between the end of the year and the end of builds. A later run tries empty and failed recaps again
 * however recent they are, because data can sync late and there is no other chance.
 */
export const buildMissing = internalMutation({
  args: { cursor: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { cursor }) => {
    const now = Date.now();
    if (now >= RECAP_BUILDS_UNTIL) return null;
    const people = await ctx.db
      .query('users')
      .paginate({ cursor: cursor ?? null, numItems: PEOPLE_PER_PAGE });
    let started = 0;
    for (const user of people.page) {
      const active = await getActiveOrganizationMembership(ctx, user);
      if (!active) continue;
      const existing = await findRecap(ctx, active.orgId, user._id);
      if (existing?.status === 'ready') continue;
      const age = existing ? now - existing.requestedAt : Infinity;
      if (existing?.status === 'building' && age < RESTART_AFTER_MS.building) continue;
      const timeZone = existing?.timeZone ?? UNKNOWN_TIME_ZONE;
      const recapId = existing?._id ?? (await insertRecap(ctx, active, timeZone));
      await startBuild(ctx, recapId, timeZone);
      started++;
    }
    if (!people.isDone) {
      // People who need nothing take no time, so they cannot hold up the ones after them.
      await ctx.scheduler.runAfter(started * BUILD_SPACING_MS, internal.recap.buildMissing, {
        cursor: people.continueCursor,
      });
    }
    return null;
  },
});

function insertRecap(
  ctx: MutationCtx,
  { orgId, user }: { orgId: Id<'organizations'>; user: { _id: Id<'users'> } },
  timeZone: string,
) {
  return ctx.db.insert('yearRecaps', {
    orgId,
    userId: user._id,
    year: RECAP_YEAR,
    timeZone,
    status: 'building',
    requestedAt: Date.now(),
  });
}

/** Starts a build that replaces any earlier one still running for the same recap. */
async function startBuild(ctx: MutationCtx, recapId: Id<'yearRecaps'>, timeZone: string) {
  const previous = await ctx.db.get(recapId);
  // The time identifies the build, so two in the same millisecond must still differ.
  const requestedAt = Math.max(Date.now(), (previous?.requestedAt ?? 0) + 1);
  await ctx.db.patch(recapId, { timeZone, status: 'building', requestedAt });
  await ctx.scheduler.runAfter(0, internal.recapBuild.build, { recapId, requestedAt, attempt: 1 });
}

/**
 * Deleting an API key erases its requests, so its owner's recap must not keep their totals. The
 * totals cover all of the person's keys together, and the whole API part goes.
 */
export async function forgetApiUsage(
  ctx: MutationCtx,
  { orgId, userId }: Pick<Doc<'apiKeys'>, 'orgId' | 'userId'>,
) {
  const recap = await findRecap(ctx, orgId, userId);
  if (recap?.status === 'building') {
    if (Date.now() < RECAP_BUILDS_UNTIL) await startBuild(ctx, recap._id, recap.timeZone);
    else await ctx.db.patch(recap._id, { status: 'failed' });
  }
  if (!recap?.stats?.api) return;
  await ctx.db.patch(
    recap._id,
    recap.stats.turns > 0
      ? { stats: { ...recap.stats, api: null } }
      : { status: 'empty', stats: undefined },
  );
}

/** Whether there is a recap to offer. Small, because the app shell subscribes to it. */
export const status = query({
  args: {},
  returns: v.union(
    v.null(),
    v.object({ year: v.number(), status: recapStatus, seen: v.boolean() }),
  ),
  handler: async (ctx) => {
    const recap = await ownRecap(ctx);
    if (!recap) return null;
    return { year: recap.year, status: recap.status, seen: recap.seenAt !== undefined };
  },
});

export const get = query({
  args: {},
  returns: v.union(
    v.null(),
    v.object({
      year: v.number(),
      status: recapStatus,
      timeZone: v.string(),
      coveredThrough: v.optional(v.number()),
      stats: v.optional(recapStatsValidator),
    }),
  ),
  handler: async (ctx) => {
    const recap = await ownRecap(ctx);
    if (!recap) return null;
    const { year, status, timeZone, coveredThrough, stats } = recap;
    return { year, status, timeZone, coveredThrough, stats };
  },
});

/** Remembers that the person opened their recap, which retires the invitation to it. */
export const markSeen = mutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const recap = await ownRecap(ctx);
    if (recap?.status === 'ready' && recap.seenAt === undefined) {
      await ctx.db.patch(recap._id, { seenAt: Date.now() });
    }
    return null;
  },
});

const buildArgs = { recapId: v.id('yearRecaps'), requestedAt: v.number() };

/** The recap this build is for, while it is still wanted. */
async function currentBuild(
  ctx: QueryCtx | MutationCtx,
  args: { recapId: Id<'yearRecaps'>; requestedAt: number },
): Promise<Doc<'yearRecaps'> | null> {
  const recap = await ctx.db.get(args.recapId);
  if (recap?.status !== 'building' || recap.requestedAt !== args.requestedAt) return null;
  const active = await getActiveOrganizationMembership(ctx, await ctx.db.get(recap.userId));
  return active?.orgId === recap.orgId ? recap : null;
}

export const buildInput = internalQuery({
  args: buildArgs,
  returns: v.union(
    v.null(),
    v.object({
      orgId: v.id('organizations'),
      userId: v.id('users'),
      year: v.number(),
      timeZone: v.string(),
      apiKeys: v.array(v.object({ analyticsKeyId: v.string() })),
    }),
  ),
  handler: async (ctx, args) => {
    const recap = await currentBuild(ctx, args);
    if (!recap) return null;
    const { orgId, userId, year, timeZone } = recap;
    const keys = await ctx.db
      .query('apiKeys')
      .withIndex('by_user_id', (q) => q.eq('userId', userId))
      .collect();
    const apiKeys = keys
      .filter((key) => key.orgId === orgId)
      .map(({ analyticsKeyId }) => ({ analyticsKeyId }));
    return { orgId, userId, year, timeZone, apiKeys };
  },
});

export const finish = internalMutation({
  args: {
    ...buildArgs,
    outcome: v.union(
      v.object({
        status: v.literal('ready'),
        stats: recapStatsValidator,
        coveredThrough: v.number(),
      }),
      v.object({ status: v.literal('empty') }),
      v.object({ status: v.literal('failed') }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, { outcome, ...args }) => {
    const recap = await currentBuild(ctx, args);
    if (recap) await ctx.db.patch(recap._id, outcome);
    return null;
  },
});

/** Deletes recaps a year after they were requested. */
export const removeExpired = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const expired = await ctx.db
      .query('yearRecaps')
      .withIndex('by_requested_at', (q) => q.lt('requestedAt', Date.now() - KEEP_MS))
      .take(EXPIRY_BATCH);
    for (const { _id } of expired) await ctx.db.delete(_id);
    if (expired.length === EXPIRY_BATCH) {
      await ctx.scheduler.runAfter(0, internal.recap.removeExpired, {});
    }
    return null;
  },
});
