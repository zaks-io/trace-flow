import { v } from 'convex/values';
import { makeFunctionReference } from 'convex/server';
import {
  internalAction,
  internalMutation,
  internalQuery,
  type ActionCtx,
  type MutationCtx,
} from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import {
  CLEANUP_DEADLINE_MS,
  cleanupAgentSnapshots,
  cleanupAgentSnapshotsBatch,
  type CleanupEnv,
} from './agentSnapshotCleanupLib';

const PAGE_SIZE = 20;
const EMPTY_PAGE_DELAY_MS = 1_000;
const BATCH_WAIT_RETRY_MS = 30_000;
const SINGLETON_KEY = 'singleton' as const;

interface ActiveOrgStatus {
  orgId: Id<'organizations'>;
  fingerprint?: string;
  completedAt?: number;
}

const cleanupBatchRef = makeFunctionReference<'action', { orgIds: Id<'organizations'>[] }, null>(
  'agentSnapshotCleanup:cleanupBatch',
);
const schedulePageRef = makeFunctionReference<'mutation', { cursor?: string | null }, null>(
  'agentSnapshotCleanup:schedulePage',
);
const statusRef = makeFunctionReference<
  'query',
  { orgId: Id<'organizations'> },
  { fingerprint?: string; completedAt?: number } | null
>('agentSnapshotCleanup:status');
const statusesRef = makeFunctionReference<
  'query',
  { orgIds: Id<'organizations'>[] },
  ActiveOrgStatus[]
>('agentSnapshotCleanup:statuses');
const completedRef = makeFunctionReference<
  'mutation',
  { orgId: Id<'organizations'>; fingerprint: string },
  null
>('agentSnapshotCleanup:completed');
const recordCompletedRef = makeFunctionReference<
  'mutation',
  { entries: { orgId: Id<'organizations'>; fingerprint: string }[] },
  null
>('agentSnapshotCleanup:recordCompleted');
const pendingDeleteJobRef = makeFunctionReference<'query', Record<string, never>, string | null>(
  'agentSnapshotCleanup:pendingDeleteJob',
);
const setPendingDeleteJobRef = makeFunctionReference<
  'mutation',
  { jobId?: string; clearIfMatch?: string },
  null
>('agentSnapshotCleanup:setPendingDeleteJob');

export { schedulePageRef as scheduleAgentSnapshotCleanup };

function resolveCleanupEnv(): CleanupEnv {
  const token = process.env.TINYBIRD_ADMIN_TOKEN;
  const host = process.env.TINYBIRD_API_URL;
  if (!token || !host) throw new Error('Tinybird snapshot cleanup configuration is missing');
  return {
    TINYBIRD_HOST: host,
    TINYBIRD_AGENT_SNAPSHOT_TOKEN: token,
    TINYBIRD_AGENT_SNAPSHOT_CLEANUP_TOKEN: token,
  };
}

async function isScheduledJobActive(
  ctx: MutationCtx,
  schedulerId: Id<'_scheduled_functions'> | undefined,
): Promise<boolean> {
  if (!schedulerId) return false;
  const job = await ctx.db.system.get(schedulerId);
  return job !== null && (job.state.kind === 'pending' || job.state.kind === 'inProgress');
}

async function upsertCleanupState(
  ctx: MutationCtx,
  existing: Doc<'agentSnapshotCleanupState'> | null,
  next: {
    cursor?: string;
    activeBatchSchedulerId?: Id<'_scheduled_functions'>;
    nextPageSchedulerId?: Id<'_scheduled_functions'>;
  },
): Promise<void> {
  const updatedAt = Date.now();
  if (existing) {
    await ctx.db.patch(existing._id, {
      cursor: next.cursor,
      activeBatchSchedulerId: next.activeBatchSchedulerId,
      nextPageSchedulerId: next.nextPageSchedulerId,
      updatedAt,
    });
    return;
  }
  await ctx.db.insert('agentSnapshotCleanupState', {
    key: SINGLETON_KEY,
    ...(next.cursor !== undefined ? { cursor: next.cursor } : {}),
    ...(next.activeBatchSchedulerId !== undefined
      ? { activeBatchSchedulerId: next.activeBatchSchedulerId }
      : {}),
    ...(next.nextPageSchedulerId !== undefined
      ? { nextPageSchedulerId: next.nextPageSchedulerId }
      : {}),
    updatedAt,
  });
}

async function markOrgCleanupCompleted(
  ctx: MutationCtx,
  orgId: Id<'organizations'>,
  fingerprint: string,
  completedAt: number,
): Promise<void> {
  const org = await ctx.db.get(orgId);
  if (org && org.deletedAt === undefined && org.deletionStartedAt === undefined) {
    await ctx.db.patch(orgId, {
      agentSnapshotCleanupFingerprint: fingerprint,
      agentSnapshotCleanupAt: completedAt,
    });
  }
}

export const schedulePage = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const continuationCursor = typeof args.cursor === 'string' ? args.cursor : null;
    const state = await ctx.db
      .query('agentSnapshotCleanupState')
      .withIndex('by_key', (q) => q.eq('key', SINGLETON_KEY))
      .first();

    const batchActive = await isScheduledJobActive(ctx, state?.activeBatchSchedulerId);

    if (continuationCursor === null) {
      // Hourly root tick: never start a second sweep while an earlier sweep still has an active
      // batch or pending continuation page.
      const nextPageActive = await isScheduledJobActive(ctx, state?.nextPageSchedulerId);
      if (batchActive || nextPageActive) {
        return null;
      }
    } else {
      if (state && state.cursor !== continuationCursor) {
        return null;
      }
      if (batchActive) {
        const nextPageSchedulerId = await ctx.scheduler.runAfter(
          BATCH_WAIT_RETRY_MS,
          schedulePageRef,
          { cursor: continuationCursor },
        );
        await upsertCleanupState(ctx, state, {
          cursor: continuationCursor,
          activeBatchSchedulerId: state?.activeBatchSchedulerId,
          nextPageSchedulerId,
        });
        return null;
      }
    }

    const startCursor = continuationCursor ?? state?.cursor ?? null;
    const page = await ctx.db
      .query('organizations')
      .paginate({ cursor: startCursor, numItems: PAGE_SIZE });
    const activeOrgIds = page.page
      .filter((org) => org.deletedAt === undefined && org.deletionStartedAt === undefined)
      .map((org) => org._id);

    let activeBatchSchedulerId: Id<'_scheduled_functions'> | undefined;
    if (activeOrgIds.length > 0) {
      activeBatchSchedulerId = await ctx.scheduler.runAfter(0, cleanupBatchRef, {
        orgIds: activeOrgIds,
      });
    }

    let nextPageSchedulerId: Id<'_scheduled_functions'> | undefined;
    let nextCursor: string | undefined;
    if (!page.isDone) {
      // Space non-empty pages by the batch deadline so consecutive pages do not overlap ClickHouse
      // mutations; advance quickly past pages containing only deleted/deleting organizations.
      const nextPageDelayMs = activeOrgIds.length > 0 ? CLEANUP_DEADLINE_MS : EMPTY_PAGE_DELAY_MS;
      nextCursor = page.continueCursor;
      nextPageSchedulerId = await ctx.scheduler.runAfter(nextPageDelayMs, schedulePageRef, {
        cursor: nextCursor,
      });
    }

    await upsertCleanupState(ctx, state, {
      cursor: nextCursor,
      activeBatchSchedulerId,
      nextPageSchedulerId,
    });
    return null;
  },
});

export const status = internalQuery({
  args: { orgId: v.id('organizations') },
  returns: v.union(
    v.null(),
    v.object({ fingerprint: v.optional(v.string()), completedAt: v.optional(v.number()) }),
  ),
  handler: async (ctx, args) => {
    const org = await ctx.db.get(args.orgId);
    if (!org || org.deletedAt !== undefined || org.deletionStartedAt !== undefined) return null;
    return {
      fingerprint: org.agentSnapshotCleanupFingerprint,
      completedAt: org.agentSnapshotCleanupAt,
    };
  },
});

export const statuses = internalQuery({
  args: { orgIds: v.array(v.id('organizations')) },
  returns: v.array(
    v.object({
      orgId: v.id('organizations'),
      fingerprint: v.optional(v.string()),
      completedAt: v.optional(v.number()),
    }),
  ),
  handler: async (ctx, args) => {
    const uniqueOrgIds = Array.from(new Set(args.orgIds));
    const orgs = await Promise.all(uniqueOrgIds.map((orgId) => ctx.db.get(orgId)));
    const active: ActiveOrgStatus[] = [];
    for (const org of orgs) {
      if (!org || org.deletedAt !== undefined || org.deletionStartedAt !== undefined) continue;
      active.push({
        orgId: org._id,
        ...(org.agentSnapshotCleanupFingerprint !== undefined
          ? { fingerprint: org.agentSnapshotCleanupFingerprint }
          : {}),
        ...(org.agentSnapshotCleanupAt !== undefined
          ? { completedAt: org.agentSnapshotCleanupAt }
          : {}),
      });
    }
    return active;
  },
});

export const completed = internalMutation({
  args: { orgId: v.id('organizations'), fingerprint: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await markOrgCleanupCompleted(ctx, args.orgId, args.fingerprint, Date.now());
    return null;
  },
});

export const recordCompleted = internalMutation({
  args: {
    entries: v.array(
      v.object({
        orgId: v.id('organizations'),
        fingerprint: v.string(),
      }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const completedAt = Date.now();
    for (const entry of args.entries) {
      await markOrgCleanupCompleted(ctx, entry.orgId, entry.fingerprint, completedAt);
    }
    return null;
  },
});

export const pendingDeleteJob = internalQuery({
  args: {},
  returns: v.union(v.string(), v.null()),
  handler: async (ctx) => {
    const state = await ctx.db
      .query('agentSnapshotCleanupState')
      .withIndex('by_key', (q) => q.eq('key', SINGLETON_KEY))
      .first();
    return state?.pendingDeleteJobId ?? null;
  },
});

export const setPendingDeleteJob = internalMutation({
  args: {
    jobId: v.optional(v.string()),
    clearIfMatch: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const state = await ctx.db
      .query('agentSnapshotCleanupState')
      .withIndex('by_key', (q) => q.eq('key', SINGLETON_KEY))
      .first();
    const updatedAt = Date.now();
    if (args.clearIfMatch !== undefined) {
      if (state?.pendingDeleteJobId === args.clearIfMatch) {
        await ctx.db.patch(state._id, { pendingDeleteJobId: undefined, updatedAt });
      }
      return null;
    }
    if (args.jobId !== undefined) {
      if (state) {
        await ctx.db.patch(state._id, { pendingDeleteJobId: args.jobId, updatedAt });
      } else {
        await ctx.db.insert('agentSnapshotCleanupState', {
          key: SINGLETON_KEY,
          pendingDeleteJobId: args.jobId,
          updatedAt,
        });
      }
    }
    return null;
  },
});

async function createDeleteJobHooks(ctx: ActionCtx) {
  const outstandingJobId = await ctx.runQuery(pendingDeleteJobRef, {});
  return {
    ...(outstandingJobId !== null ? { pendingDeleteJobId: outstandingJobId } : {}),
    onDeleteJobStarted: async (jobId: string) => {
      await ctx.runMutation(setPendingDeleteJobRef, { jobId });
    },
    onDeleteJobFinished: async (jobId: string) => {
      await ctx.runMutation(setPendingDeleteJobRef, { clearIfMatch: jobId });
    },
  };
}

export const cleanup = internalAction({
  args: { orgId: v.id('organizations') },
  returns: v.null(),
  handler: async (ctx, args) => {
    const current = await ctx.runQuery(statusRef, args);
    if (!current) return null;
    const deleteJobHooks = await createDeleteJobHooks(ctx);
    const fingerprint = await cleanupAgentSnapshots(
      resolveCleanupEnv(),
      args.orgId,
      current.fingerprint,
      current.completedAt,
      deleteJobHooks,
    );
    if (fingerprint !== null) {
      await ctx.runMutation(completedRef, { orgId: args.orgId, fingerprint });
    }
    return null;
  },
});

export const cleanupBatch = internalAction({
  args: { orgIds: v.array(v.id('organizations')) },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (args.orgIds.length === 0) return null;
    const activeOrgs = await ctx.runQuery(statusesRef, { orgIds: args.orgIds });
    if (activeOrgs.length === 0) return null;

    const deleteJobHooks = await createDeleteJobHooks(ctx);
    const result = await cleanupAgentSnapshotsBatch(
      resolveCleanupEnv(),
      activeOrgs.map((org) => ({
        orgId: org.orgId,
        previousFingerprint: org.fingerprint,
        previousCleanupAt: org.completedAt,
      })),
      {
        ...deleteJobHooks,
        onChunkCompleted: async (completedEntries) => {
          if (completedEntries.length === 0) return;
          await ctx.runMutation(recordCompletedRef, {
            entries: completedEntries.map((entry) => ({
              orgId: entry.orgId as Id<'organizations'>,
              fingerprint: entry.fingerprint,
            })),
          });
        },
      },
    );

    if (result.failed.length > 0) {
      throw new Error(
        `Agent snapshot cleanup failed for ${result.failed.length} organization(s): ${result.failed[0]!.error}`,
      );
    }
    return null;
  },
});
