import { v, type Infer } from 'convex/values';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { internal } from '../_generated/api';

const deletionStep = v.union(
  v.literal('agentIngestion'),
  v.literal('tinybird'),
  v.literal('convexRecords'),
  v.literal('billing'),
  v.literal('analyst'),
  v.literal('finalSweep'),
  v.literal('complete'),
);

export const deleteCounts = v.object({
  apiKeys: v.number(),
  collectorCredentials: v.number(),
  usage: v.number(),
  addonPurchases: v.number(),
  membersRemoved: v.number(),
  invites: v.number(),
  // Optional historical count kept for existing orgDeletions documents written before `alerts` was dropped.
  alerts: v.optional(v.number()),
  mcpSessions: v.number(),
  mcpRefreshTokens: v.number(),
  analystUsage: v.number(),
  agentSessionOwners: v.number(),
  // Absent from orgDeletions documents written before quota tracking.
  providerQuotas: v.optional(v.number()),
  providerQuotaSamples: v.optional(v.number()),
});

export const activeDeleteCountKeys = [
  'apiKeys',
  'collectorCredentials',
  'usage',
  'addonPurchases',
  'membersRemoved',
  'invites',
  'mcpSessions',
  'mcpRefreshTokens',
  'analystUsage',
  'agentSessionOwners',
  'providerQuotas',
  'providerQuotaSamples',
] as const;

export type ActiveDeleteCountKey = (typeof activeDeleteCountKeys)[number];

export function emptyDeleteCounts(): Infer<typeof deleteCounts> {
  return {
    apiKeys: 0,
    collectorCredentials: 0,
    usage: 0,
    addonPurchases: 0,
    membersRemoved: 0,
    invites: 0,
    // Initialize to 0 on writes so new orgDeletions documents stay valid on rollback to the
    // pre-cleanup schema and older admin bundles, while reads treat `alerts` as optional.
    alerts: 0,
    mcpSessions: 0,
    mcpRefreshTokens: 0,
    analystUsage: 0,
    agentSessionOwners: 0,
    providerQuotas: 0,
    providerQuotaSamples: 0,
  };
}

export const orgDeletionFields = {
  orgId: v.id('organizations'),
  step: deletionStep,
  convexDeleted: deleteCounts,
  tinybirdDatasources: v.optional(v.array(v.string())),
  pendingStripeId: v.optional(v.string()),
  confirmedStripeIds: v.optional(v.array(v.string())),
  stripeCanceled: v.boolean(),
  run: v.optional(v.object({ id: v.string(), expiresAt: v.number() })),
  nextRunAt: v.optional(v.number()),
  failed: v.optional(v.boolean()),
  retryCount: v.number(),
};

export const deletionStatusValidator = v.object({
  orgName: v.string(),
  tinybirdDatasources: v.optional(v.array(v.string())),
  step: deletionStep,
  convexDeleted: deleteCounts,
  stripe: v.union(
    v.literal('pending'),
    v.literal('canceled'),
    v.literal('no_subscription'),
    v.literal('unknown'),
  ),
  failed: v.boolean(),
  leaseExpiresAt: v.optional(v.number()),
  nextRunAt: v.optional(v.number()),
});

export type DeletionStatus = Infer<typeof deletionStatusValidator>;

export const deletionRunArgs = { orgId: v.id('organizations'), runId: v.string() };

export interface DeletionRun {
  orgId: Id<'organizations'>;
  runId: string;
}

export function getDeletion(ctx: QueryCtx | MutationCtx, orgId: Id<'organizations'>) {
  return ctx.db
    .query('orgDeletions')
    .withIndex('by_org', (q) => q.eq('orgId', orgId))
    .unique();
}

export async function getDeletionRun(ctx: QueryCtx | MutationCtx, args: DeletionRun) {
  const org = await ctx.db.get(args.orgId);
  if (!org || org.deletedAt !== undefined || org.deletionStartedAt === undefined) return null;
  const deletion = await getDeletion(ctx, args.orgId);
  if (deletion?.run?.id !== args.runId || deletion.run.expiresAt <= Date.now()) {
    return null;
  }
  return { org, deletion, startedAt: org.deletionStartedAt };
}

export async function requireDeletionRun(ctx: QueryCtx | MutationCtx, args: DeletionRun) {
  const active = await getDeletionRun(ctx, args);
  if (!active) throw new Error('Organization deletion attempt is no longer active');
  return active;
}

export function unconfirmedStripeId(
  deletion: Pick<Doc<'orgDeletions'>, 'confirmedStripeIds'>,
  subscription: Doc<'subscriptions'> | null,
) {
  const id = subscription?.stripeSubscriptionId;
  return id !== undefined && !deletion.confirmedStripeIds?.includes(id) ? id : undefined;
}

export async function scheduleDeletionRun(
  ctx: MutationCtx,
  deletion: Doc<'orgDeletions'>,
  nextRunAt: number,
) {
  await ctx.scheduler.runAt(nextRunAt, internal.admin.admin.deleteOrgDataScheduled, {
    orgId: deletion.orgId,
    scheduledFor: nextRunAt,
  });
  await ctx.db.patch(deletion._id, { nextRunAt, run: undefined });
}

export async function readDeletionStatus(
  ctx: QueryCtx,
  orgId: Id<'organizations'>,
): Promise<DeletionStatus | null> {
  const org = await ctx.db.get(orgId);
  if (!org || (org.deletionStartedAt === undefined && org.deletedAt === undefined)) return null;
  const deletion = await getDeletion(ctx, orgId);
  if (!deletion) {
    return {
      orgName: org.name,
      step: org.deletedAt === undefined ? 'agentIngestion' : 'complete',
      convexDeleted: emptyDeleteCounts(),
      stripe: org.deletedAt === undefined ? 'pending' : 'unknown',
      failed: false,
    };
  }

  const step = deletion.step;
  const billingChecked = step === 'analyst' || step === 'finalSweep' || step === 'complete';
  const stripe =
    deletion.pendingStripeId !== undefined || !billingChecked
      ? 'pending'
      : deletion.stripeCanceled
        ? 'canceled'
        : 'no_subscription';
  return {
    orgName: org.name,
    step,
    convexDeleted: deletion.convexDeleted,
    tinybirdDatasources: deletion.tinybirdDatasources,
    stripe,
    failed: deletion.failed ?? false,
    leaseExpiresAt: deletion.run?.expiresAt,
    nextRunAt: deletion.nextRunAt,
  };
}

// Older dashboard bundles read this response directly. Only report success once the remaining work
// can be represented by their contract (complete, or an explicitly scheduled Analyst erasure).
export const previousDeletionResult = v.object({
  tinybirdResults: v.union(
    v.object({ deleted: v.literal(false), reason: v.string() }),
    v.object({
      deleted: v.literal(true),
      results: v.record(v.string(), v.object({ success: v.boolean() })),
    }),
  ),
  convexDeleted: deleteCounts,
  stripeCanceled: v.boolean(),
  analystErasureAt: v.union(v.null(), v.number()),
});

export function deletionResultForDashboard(
  status: DeletionStatus,
): Infer<typeof previousDeletionResult> {
  const analystAt = status.step === 'analyst' ? status.nextRunAt : undefined;
  if (status.failed || (status.step !== 'complete' && analystAt === undefined)) {
    throw new Error(`Organization deletion is pending at ${status.step}. Retry to resume.`);
  }
  if (status.stripe === 'unknown')
    throw new Error(
      'Organization was previously deleted. Historical Stripe cancellation status is unknown.',
    );
  const datasources = status.tinybirdDatasources;
  return {
    tinybirdResults: datasources
      ? {
          deleted: true,
          results: Object.fromEntries(datasources.map((name) => [name, { success: true }])),
        }
      : { deleted: false, reason: 'No datasource confirmations recorded' },
    convexDeleted: status.convexDeleted,
    stripeCanceled: status.stripe === 'canceled',
    analystErasureAt: analystAt ?? null,
  };
}
