import { v } from 'convex/values';
import { makeFunctionReference } from 'convex/server';
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
} from './_generated/server';
import type { Id } from './_generated/dataModel';
import {
  CLEANUP_DEADLINE_MS,
  cleanupAgentSnapshots,
  cleanupAgentSnapshotsBatch,
  type CleanupEnv,
} from './agentSnapshotCleanupLib';

const PAGE_SIZE = 20;
const EMPTY_PAGE_DELAY_MS = 1_000;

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
    const page = await ctx.db
      .query('organizations')
      .paginate({ cursor: args.cursor ?? null, numItems: PAGE_SIZE });
    const activeOrgIds = page.page
      .filter((org) => org.deletedAt === undefined && org.deletionStartedAt === undefined)
      .map((org) => org._id);

    if (activeOrgIds.length > 0) {
      await ctx.scheduler.runAfter(0, cleanupBatchRef, { orgIds: activeOrgIds });
    }
    if (!page.isDone) {
      // Space non-empty pages by the batch deadline so consecutive pages do not overlap ClickHouse
      // mutations; advance quickly past pages containing only deleted/deleting organizations.
      const nextPageDelayMs = activeOrgIds.length > 0 ? CLEANUP_DEADLINE_MS : EMPTY_PAGE_DELAY_MS;
      await ctx.scheduler.runAfter(nextPageDelayMs, schedulePageRef, {
        cursor: page.continueCursor,
      });
    }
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

export const cleanup = internalAction({
  args: { orgId: v.id('organizations') },
  returns: v.null(),
  handler: async (ctx, args) => {
    const current = await ctx.runQuery(statusRef, args);
    if (!current) return null;
    const fingerprint = await cleanupAgentSnapshots(
      resolveCleanupEnv(),
      args.orgId,
      current.fingerprint,
      current.completedAt,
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

    const result = await cleanupAgentSnapshotsBatch(
      resolveCleanupEnv(),
      activeOrgs.map((org) => ({
        orgId: org.orgId,
        previousFingerprint: org.fingerprint,
        previousCleanupAt: org.completedAt,
      })),
      {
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
