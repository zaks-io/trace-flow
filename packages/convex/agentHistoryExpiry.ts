import { v } from 'convex/values';
import { agentAnalyticsDayBounds } from '@trace-flow/utils';
import { AGENT_SNAPSHOT_TARGETS } from '@trace-flow/tinybird-client';
import { internal } from './_generated/api';
import { internalAction, internalQuery, type ActionCtx } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { getSubscriptionByOrgId } from './billing/currentPeriod';
import { createDeleteSlotController, resolveCleanupEnv } from './agentSnapshotCleanup';
import { deleteRowsAndWait, sqlLiteral } from './agentSnapshotCleanupLib';

const PAGE_SIZE = 100;
// Keeps one delete condition well below ClickHouse's 256 KiB query limit.
const ORGS_PER_DELETE = 500;
// Convex stops an action after 10 minutes.
const RUN_BUDGET_MS = 9 * 60 * 1000;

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
    const page = await ctx.db.query('organizations').paginate({ cursor, numItems: PAGE_SIZE });
    const orgIds: Id<'organizations'>[] = [];
    for (const org of page.page) {
      if (org.deletedAt !== undefined || org.deletionStartedAt !== undefined) continue;
      const subscription = await getSubscriptionByOrgId(ctx, org._id);
      if (subscription?.tier !== 'unlimited') orgIds.push(org._id);
    }
    return { orgIds, nextCursor: page.isDone ? null : page.continueCursor };
  },
});

async function listExpiringOrganizations(ctx: ActionCtx): Promise<Id<'organizations'>[]> {
  const orgIds: Id<'organizations'>[] = [];
  let cursor: string | null = null;
  do {
    const page: { orgIds: Id<'organizations'>[]; nextCursor: string | null } = await ctx.runQuery(
      internal.agentHistoryExpiry.expiringOrganizations,
      { cursor },
    );
    orgIds.push(...page.orgIds);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return orgIds;
}

/**
 * Deletes agent facts and snapshots older than one calendar year. The Tinybird TTL cannot do this,
 * because it applies to a whole table and Unlimited organizations keep their history. Deletes name
 * the organizations to expire, so a missing organization keeps its data instead of losing it.
 */
export const run = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const env = resolveCleanupEnv();
    const deleteSlot = createDeleteSlotController(ctx);
    const now = Date.now();
    const { oldestDay } = agentAnalyticsDayBounds(now);

    for (const [datasource, day] of HISTORY_TABLES) {
      // Read the tiers again for every table, so a grant made during the run takes effect.
      const orgIds = await listExpiringOrganizations(ctx);
      for (let start = 0; start < orgIds.length; start += ORGS_PER_DELETE) {
        const orgs = orgIds.slice(start, start + ORGS_PER_DELETE).map(sqlLiteral);
        await deleteRowsAndWait(
          env,
          datasource,
          `OrgId IN (${orgs.join(', ')}) AND ${day} < toDate('${oldestDay}')`,
          now + RUN_BUDGET_MS,
          deleteSlot,
        );
      }
    }
    return null;
  },
});
