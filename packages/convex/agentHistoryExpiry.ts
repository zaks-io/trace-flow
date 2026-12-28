import { v } from 'convex/values';
import { agentAnalyticsDayBounds } from '@trace-flow/utils';
import { AGENT_SNAPSHOT_TARGETS } from '@trace-flow/tinybird-client';
import { internal } from './_generated/api';
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { getSubscriptionByOrgId } from './billing/currentPeriod';
import {
  createDeleteSlotController,
  hasPendingDelete,
  isScheduledJobActive,
  resolveCleanupEnv,
} from './agentSnapshotCleanup';
import { deleteRowsAndWait, sqlLiteral } from './agentSnapshotCleanupLib';

// Each page becomes one delete, whose condition must stay well below ClickHouse's 256 KiB limit.
const ORGS_PER_DELETE = 500;
const RUN_BUDGET_MS = 9 * 60 * 1000;
// A run hands over to a new one after this long, so its last delete still has time to finish.
const HANDOVER_AFTER_MS = 5 * 60 * 1000;
// No other run may start during this time. It is longer than a run can last.
const RUN_LEASE_MS = 15 * 60 * 1000;
const RETRY_DELAY_MS = 35 * 60 * 1000;
export const MAX_ATTEMPTS = 3;

/** Each table with the UTC day a row belongs to. The manifest goes last because it publishes the rest. */
const HISTORY_TABLES: readonly (readonly [datasource: string, day: string])[] = [
  ['agent_capability_snapshot_fact_versions', 'toDate(EventAt)'],
  ['agent_file_event_fact_versions', 'toDate(EventAt)'],
  ['agent_message_fact_versions', 'toDate(EventAt)'],
  ['agent_pull_request_fact_versions', 'toDate(EventAt)'],
  ['agent_review_unit_attribution_versions', 'toDate(DecidedAt)'],
  ['agent_tool_event_fact_versions', 'toDate(EventAt)'],
  ...AGENT_SNAPSHOT_TARGETS.map((datasource) => [datasource, 'SnapshotDay'] as const),
  ['agent_snapshot_manifest', 'toDate(PublishedAt)'],
];

/** Live organizations whose agent history expires after one year, which is every tier but Unlimited. */
export const expiringOrganizations = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: v.object({
    orgIds: v.array(v.id('organizations')),
    nextCursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, { cursor }) => {
    const page = await ctx.db
      .query('organizations')
      .paginate({ cursor, numItems: ORGS_PER_DELETE });
    const orgIds: Id<'organizations'>[] = [];
    for (const org of page.page) {
      if (org.deletedAt !== undefined || org.deletionStartedAt !== undefined) continue;
      const subscription = await getSubscriptionByOrgId(ctx, org._id);
      if (subscription?.tier !== 'unlimited') orgIds.push(org._id);
    }
    return { orgIds, nextCursor: page.isDone ? null : page.continueCursor };
  },
});

type Sweep = Doc<'agentHistoryExpiryState'>;

async function loadSweep(ctx: { db: QueryCtx['db'] }): Promise<Sweep | null> {
  return await ctx.db
    .query('agentHistoryExpiryState')
    .withIndex('by_key', (q) => q.eq('key', 'singleton'))
    .unique();
}

/**
 * A sweep deletes from one table at a time, so an organization that joins or leaves Unlimited partway
 * through could keep only some of its older history. A delete can also outlive the sweep that sent it, until
 * Tinybird confirms how it ended. Convex transactions are serializable, so a sweep either sees the
 * new tier or blocks it.
 */
export async function assertNoHistoryExpirySweep(ctx: MutationCtx): Promise<void> {
  if ((await loadSweep(ctx)) || (await hasPendingDelete(ctx))) {
    throw new Error('Agent history is being deleted. Change the tier after it finishes.');
  }
}

/**
 * Starts the weekly sweep, unless one is still running. A sweep that skipped a table leaves its row
 * behind, so tiers stay locked until a later sweep deletes from every table.
 */
export const start = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const sweep = await loadSweep(ctx);
    if (sweep && (await isScheduledJobActive(ctx, sweep.nextRunId))) return null;
    if (sweep) await ctx.db.delete(sweep._id);
    await ctx.scheduler.runAfter(0, internal.agentHistoryExpiry.run, {});
    await ctx.db.insert('agentHistoryExpiryState', {
      key: 'singleton',
      oldestDay: agentAnalyticsDayBounds(Date.now()).oldestDay,
      tableIndex: 0,
      cursor: null,
      attempts: 0,
      failedTables: [],
      // Covers a first run that is lost before it can schedule its own retry.
      nextRunId: await scheduleRetry(ctx),
    });
    return null;
  },
});

async function scheduleRetry(ctx: MutationCtx): Promise<Id<'_scheduled_functions'>> {
  return await ctx.scheduler.runAfter(RETRY_DELAY_MS, internal.agentHistoryExpiry.run, {});
}

/** A run that was started by this retry must not cancel itself. */
async function cancelPendingRetry(ctx: MutationCtx, { nextRunId }: Sweep): Promise<void> {
  if (!nextRunId) return;
  const job = await ctx.db.system.get(nextRunId);
  if (job?.state.kind === 'pending') await ctx.scheduler.cancel(nextRunId);
}

/** Closes the sweep, or leaves it open without a next run when a table was skipped. */
async function finishSweep(ctx: MutationCtx, sweep: Sweep, failedTables: string[]) {
  await cancelPendingRetry(ctx, sweep);
  if (failedTables.length === 0) {
    await ctx.db.delete(sweep._id);
  } else {
    await ctx.db.patch(sweep._id, {
      tableIndex: HISTORY_TABLES.length,
      failedTables,
      nextRunId: undefined,
      leaseExpiresAt: undefined,
    });
  }
  return { position: null, failedTables };
}

const positionValidator = v.object({
  oldestDay: v.string(),
  tableIndex: v.number(),
  cursor: v.union(v.string(), v.null()),
});

const progressValidator = v.object({
  position: v.union(positionValidator, v.null()),
  failedTables: v.array(v.string()),
});

/**
 * Schedules the retry before any work starts, so the sweep continues even if this run crashes. A
 * table that keeps failing is skipped, so it cannot hold up the tables after it.
 */
export const beginRun = internalMutation({
  args: {},
  returns: progressValidator,
  handler: async (ctx) => {
    const sweep = await loadSweep(ctx);
    if (!sweep || sweep.tableIndex >= HISTORY_TABLES.length) {
      return { position: null, failedTables: [] };
    }
    const now = Date.now();
    if ((sweep.leaseExpiresAt ?? 0) > now) {
      throw new Error('Another agent history expiry run is still active');
    }
    let { tableIndex, cursor, attempts, failedTables } = sweep;
    if (attempts >= MAX_ATTEMPTS) {
      failedTables = [...failedTables, HISTORY_TABLES[tableIndex]![0]];
      tableIndex += 1;
      cursor = null;
      attempts = 0;
      if (tableIndex >= HISTORY_TABLES.length) return await finishSweep(ctx, sweep, failedTables);
    }
    await cancelPendingRetry(ctx, sweep);
    await ctx.db.patch(sweep._id, {
      tableIndex,
      cursor,
      attempts: attempts + 1,
      failedTables,
      nextRunId: await scheduleRetry(ctx),
      leaseExpiresAt: now + RUN_LEASE_MS,
    });
    return { position: { oldestDay: sweep.oldestDay, tableIndex, cursor }, failedTables };
  },
});

/**
 * Saves progress after a page. With `handover`, a new run takes over, and the retry stays scheduled
 * until that run replaces it.
 */
export const advance = internalMutation({
  args: { nextCursor: v.union(v.string(), v.null()), handover: v.boolean() },
  returns: progressValidator,
  handler: async (ctx, { nextCursor, handover }) => {
    const sweep = await loadSweep(ctx);
    if (!sweep) throw new Error('The agent history expiry sweep is missing');
    const tableIndex = nextCursor === null ? sweep.tableIndex + 1 : sweep.tableIndex;
    if (tableIndex >= HISTORY_TABLES.length) {
      return await finishSweep(ctx, sweep, sweep.failedTables);
    }
    if (handover) await ctx.scheduler.runAfter(0, internal.agentHistoryExpiry.run, {});
    // This run already counts as the first attempt at the next page, unless it hands over.
    await ctx.db.patch(sweep._id, {
      tableIndex,
      cursor: nextCursor,
      attempts: handover ? 0 : 1,
      leaseExpiresAt: handover ? undefined : sweep.leaseExpiresAt,
    });
    return {
      position: { oldestDay: sweep.oldestDay, tableIndex, cursor: nextCursor },
      failedTables: sweep.failedTables,
    };
  },
});

/**
 * Deletes agent facts and snapshots older than one calendar year. The Tinybird TTL cannot do this,
 * because it applies to a whole table and Unlimited organizations keep their history. Deletes name
 * the organizations to expire, so a missing organization keeps its data instead of losing it.
 */
export const run = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const startedAt = Date.now();
    let { position, failedTables } = await ctx.runMutation(
      internal.agentHistoryExpiry.beginRun,
      {},
    );
    const deleteSlot = createDeleteSlotController(ctx);

    while (position) {
      const [datasource, day] = HISTORY_TABLES[position.tableIndex]!;
      const { orgIds, nextCursor } = await ctx.runQuery(
        internal.agentHistoryExpiry.expiringOrganizations,
        { cursor: position.cursor },
      );
      if (orgIds.length > 0) {
        await deleteRowsAndWait(
          resolveCleanupEnv(),
          datasource,
          `OrgId IN (${orgIds.map(sqlLiteral).join(', ')}) AND ${day} < toDate('${position.oldestDay}')`,
          startedAt + RUN_BUDGET_MS,
          deleteSlot,
        );
      }
      const handover = Date.now() - startedAt >= HANDOVER_AFTER_MS;
      ({ position, failedTables } = await ctx.runMutation(internal.agentHistoryExpiry.advance, {
        nextCursor,
        handover,
      }));
      if (handover && position) return null;
    }

    if (failedTables.length > 0) {
      throw new Error(`Expired agent history was not deleted from ${failedTables.join(', ')}`);
    }
    return null;
  },
});
