import {
  internalAction,
  internalMutation,
  internalQuery,
  action,
  type ActionCtx,
  type QueryCtx,
} from '../_generated/server';
import { v, type Infer } from 'convex/values';
import { internal } from '../_generated/api';
import { requireAuthenticated } from '../auth/auth';
import { collectorCredentialValidator, subscriptionValidator } from '../validators';
import { analyticsKeyId } from '@trace-flow/utils';
import { getActiveOrganizationMembership, isLiveOrganization } from '../auth/userHelpers';
import type { Doc, Id } from '../_generated/dataModel';
import {
  CloudflareKvClient,
  KV_BATCH_SIZE,
  reconcileKvWrite,
  runCloudflareKvSync,
  type KvConfig,
  type KvEntry,
} from './cloudflareApi';

function getCloudflareConfig(): KvConfig {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  const namespaceId = process.env.CLOUDFLARE_KV_NAMESPACE_ID;

  if (!accountId) throw new Error('CLOUDFLARE_ACCOUNT_ID environment variable is not set');
  if (!apiToken) throw new Error('CLOUDFLARE_API_TOKEN environment variable is not set');
  if (!namespaceId) throw new Error('CLOUDFLARE_KV_NAMESPACE_ID environment variable is not set');

  return { accountId, apiToken, namespaceId };
}

// Collector Credentials live in their own KV namespace, separate from the
// API-key store, so a hidden desktop credential never collides with or leaks
// into the user-facing API-key path.
function getCollectorCredsConfig(): KvConfig {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  const namespaceId = process.env.CLOUDFLARE_COLLECTOR_CREDS_NAMESPACE_ID;

  if (!accountId) throw new Error('CLOUDFLARE_ACCOUNT_ID environment variable is not set');
  if (!apiToken) throw new Error('CLOUDFLARE_API_TOKEN environment variable is not set');
  if (!namespaceId)
    throw new Error('CLOUDFLARE_COLLECTOR_CREDS_NAMESPACE_ID environment variable is not set');

  return { accountId, apiToken, namespaceId };
}

// KV key for a Collector Credential. The Worker hashes the header secret with
// SHA-256 and looks up `collector:<hash>`; the plaintext secret is never stored.
function collectorKvKey(hashedSecret: string): string {
  return `collector:${hashedSecret}`;
}

export const getApiKeyAuthorizationData = internalQuery({
  args: { key: v.string() },
  returns: v.any(),
  handler: async (ctx, args) => {
    if (!args.key) return null;
    const hashedId = await analyticsKeyId(args.key);
    const apiKey =
      (await ctx.db
        .query('apiKeys')
        .withIndex('by_analytics_key_id', (q) => q.eq('analyticsKeyId', hashedId))
        .first()) ??
      (await ctx.db
        .query('apiKeys')
        .withIndex('by_key', (q) => q.eq('key', args.key))
        .first());
    if (!apiKey?.orgId || !apiKey.userId) return null;
    const user = await ctx.db.get(apiKey.userId);
    const active = user ? await getActiveOrganizationMembership(ctx, user) : null;
    if (active?.orgId !== apiKey.orgId) return null;
    const { key: _plaintextKey, ...safeApiKey } = apiKey;
    return safeApiKey;
  },
});

async function activeCollectorCredential(
  ctx: QueryCtx,
  credential: Doc<'collectorCredentials'> | null,
) {
  if (
    credential?.status !== 'active' ||
    (credential.expiresAt !== undefined && credential.expiresAt <= Date.now())
  )
    return null;

  const user = await ctx.db.get(credential.userId);
  const active = user ? await getActiveOrganizationMembership(ctx, user) : null;
  return active?.orgId === credential.orgId ? credential : null;
}

export const getCollectorCredentialSyncData = internalQuery({
  args: { hashedSecret: v.string() },
  returns: v.union(collectorCredentialValidator, v.null()),
  handler: async (ctx, { hashedSecret }) => {
    return activeCollectorCredential(ctx, await collectorByHash(ctx, hashedSecret));
  },
});

function collectorByHash(ctx: QueryCtx, hashedSecret: string) {
  return ctx.db
    .query('collectorCredentials')
    .withIndex('by_hashed_secret', (q) => q.eq('hashedSecret', hashedSecret))
    .first();
}

async function currentSubscription(ctx: QueryCtx, orgId: Id<'organizations'>) {
  if (!isLiveOrganization(await ctx.db.get(orgId))) return null;
  return ctx.db
    .query('subscriptions')
    .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
    .first();
}

export const getSubscriptionSyncData = internalQuery({
  args: { orgId: v.id('organizations') },
  returns: v.union(subscriptionValidator, v.null()),
  handler: (ctx, { orgId }) => currentSubscription(ctx, orgId),
});

function collectorValue(credential: Doc<'collectorCredentials'>): string {
  return JSON.stringify({
    orgId: credential.orgId,
    userId: credential.userId,
    collectorId: credential.collectorId,
    expiresAt: credential.expiresAt,
    status: credential.status,
    createdAt: credential._creationTime,
  });
}

function subscriptionValue(subscription: Doc<'subscriptions'>): string {
  return JSON.stringify({
    tier: subscription.tier,
    monthlyUnits: subscription.monthlyUnits,
    addonUnits: subscription.addonUnits,
    status: subscription.status,
    currentPeriodStart: subscription.currentPeriodStart,
    currentPeriodEnd: subscription.currentPeriodEnd,
    autoOverage: subscription.autoOverage,
    overageCapCents: subscription.overageCapCents,
    cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
  });
}

export const syncCollectorCredToKV = internalAction({
  args: {
    hashedSecret: v.string(),
    orgId: v.string(),
    userId: v.string(),
    collectorId: v.string(),
    expiresAt: v.optional(v.number()),
    status: v.union(v.literal('active'), v.literal('revoked')),
    createdAt: v.number(),
    retryCount: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const current = await ctx.runQuery(
      internal.integrations.cloudflare.getCollectorCredentialSyncData,
      { hashedSecret: args.hashedSecret },
    );
    const key = collectorKvKey(args.hashedSecret);
    await runCloudflareKvSync(
      {
        functionName: 'cloudflare.syncCollectorCredToKV',
        keyKind: 'collector_credential',
        operation: current ? 'write' : 'delete',
        retryCount: args.retryCount,
        scheduleRetry: (delay, retryCount) =>
          ctx.scheduler.runAfter(delay, internal.integrations.cloudflare.syncCollectorCredToKV, {
            ...args,
            retryCount,
          }),
      },
      async (kv) => {
        const config = getCollectorCredsConfig();
        if (!current) {
          await kv.value(config, key, 'DELETE');
          return;
        }
        await reconcileKvWrite(kv.value(config, key, 'PUT', collectorValue(current)), () =>
          scheduleCollectorCleanup(ctx, [args.hashedSecret]),
        );
      },
    );
    return null;
  },
});

export const deleteCollectorCredFromKV = internalAction({
  args: { hashedSecret: v.string(), retryCount: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runCloudflareKvSync(
      {
        functionName: 'cloudflare.deleteCollectorCredFromKV',
        keyKind: 'collector_credential',
        operation: 'delete',
        retryCount: args.retryCount,
        scheduleRetry: (delay, retryCount) =>
          ctx.scheduler.runAfter(
            delay,
            internal.integrations.cloudflare.deleteCollectorCredFromKV,
            {
              ...args,
              retryCount,
            },
          ),
      },
      async (kv) => {
        await kv.value(getCollectorCredsConfig(), collectorKvKey(args.hashedSecret), 'DELETE');
      },
    );
    return null;
  },
});

export const syncSubscriptionToKV = internalAction({
  args: {
    // Older scheduled jobs still carry subscription fields. Always read live data.
    orgId: v.string(),
    tier: v.optional(v.string()),
    monthlyUnits: v.optional(v.number()),
    addonUnits: v.optional(v.number()),
    status: v.optional(v.string()),
    currentPeriodStart: v.optional(v.number()),
    currentPeriodEnd: v.optional(v.number()),
    autoOverage: v.optional(v.boolean()),
    overageCapCents: v.optional(v.number()),
    cancelAtPeriodEnd: v.optional(v.boolean()),
    retryCount: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const orgId = args.orgId as Id<'organizations'>;
    const current = await ctx.runQuery(internal.integrations.cloudflare.getSubscriptionSyncData, {
      orgId,
    });
    const key = `sub:${orgId}`;
    const value = current ? subscriptionValue(current) : null;
    await runCloudflareKvSync(
      {
        functionName: 'cloudflare.syncSubscriptionToKV',
        orgId,
        keyKind: 'subscription',
        operation: current ? 'write' : 'delete',
        retryCount: args.retryCount,
        scheduleRetry: (delay, retryCount) =>
          ctx.scheduler.runAfter(delay, internal.integrations.cloudflare.syncSubscriptionToKV, {
            orgId,
            retryCount,
          }),
      },
      async (kv) => {
        const config = getCloudflareConfig();
        const write =
          value === null ? kv.value(config, key, 'DELETE') : kv.value(config, key, 'PUT', value);
        await reconcileKvWrite(write, () =>
          ctx.runMutation(internal.integrations.cloudflare.repairSubscriptionSync, {
            records: [{ orgId, value }],
          }),
        );
      },
    );
    return null;
  },
});

export const repairSubscriptionSync = internalMutation({
  args: {
    records: v.array(
      v.object({
        orgId: v.id('organizations'),
        value: v.union(v.string(), v.null()),
      }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, { records }) => {
    const latest = await Promise.all(records.map(({ orgId }) => currentSubscription(ctx, orgId)));
    for (const [index, { orgId, value }] of records.entries()) {
      const subscription = latest[index];
      const current = subscription ? subscriptionValue(subscription) : null;
      if (value !== current) {
        await ctx.scheduler.runAfter(0, internal.integrations.cloudflare.syncSubscriptionToKV, {
          orgId,
        });
      }
    }
    return null;
  },
});

export const checkSubscriptionInKV = internalAction({
  args: { orgId: v.id('organizations') },
  returns: v.boolean(),
  handler: async (_ctx, args): Promise<boolean> => {
    return new CloudflareKvClient().hasValue(getCloudflareConfig(), `sub:${args.orgId}`);
  },
});

export const isCallerAdmin = internalQuery({
  args: {},
  returns: v.boolean(),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return false;
    const user = await ctx.db
      .query('users')
      .withIndex('by_token_identifier', (q) => q.eq('tokenIdentifier', identity.tokenIdentifier))
      .first();
    return user?.enabled === true && user.isAdmin === true;
  },
});

export const getInactiveCollectorHashes = internalQuery({
  args: { hashes: v.array(v.string()) },
  returns: v.array(v.string()),
  handler: async (ctx, { hashes }) => {
    const active = await Promise.all(
      hashes.map(async (hash) => activeCollectorCredential(ctx, await collectorByHash(ctx, hash))),
    );
    return hashes.filter((_, index) => !active[index]);
  },
});

export const deleteCollectorBatchFromKV = internalAction({
  args: { hashes: v.array(v.string()), retryCount: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { hashes, retryCount }) => {
    await runCloudflareKvSync(
      {
        functionName: 'cloudflare.deleteCollectorBatchFromKV',
        keyKind: 'collector_credential',
        operation: 'delete',
        retryCount,
        scheduleRetry: (delay, retryCount) =>
          ctx.scheduler.runAfter(
            delay,
            internal.integrations.cloudflare.deleteCollectorBatchFromKV,
            {
              hashes,
              retryCount,
            },
          ),
      },
      async (kv) => {
        const inactive = await ctx.runQuery(
          internal.integrations.cloudflare.getInactiveCollectorHashes,
          { hashes },
        );
        if (inactive.length)
          await kv.bulkDelete(getCollectorCredsConfig(), inactive.map(collectorKvKey));
      },
    );
    return null;
  },
});

async function scheduleCollectorCleanup(ctx: ActionCtx, hashes: string[]) {
  if (!hashes.length) return;
  const inactive = await ctx.runQuery(internal.integrations.cloudflare.getInactiveCollectorHashes, {
    hashes,
  });
  if (inactive.length) {
    await ctx.scheduler.runAfter(0, internal.integrations.cloudflare.deleteCollectorBatchFromKV, {
      hashes: inactive,
    });
  }
}

const syncPageArgs = {
  keyKind: v.union(v.literal('subscription'), v.literal('collector_credential')),
  cursor: v.union(v.string(), v.null()),
  retryCount: v.optional(v.number()),
};
const syncCounts = v.object({
  subSynced: v.number(),
  collectorCredSynced: v.number(),
  retryScheduled: v.boolean(),
});

export const getSyncPage = internalQuery({
  args: { keyKind: syncPageArgs.keyKind, cursor: syncPageArgs.cursor },
  returns: v.object({
    records: v.array(v.object({ key: v.string(), value: v.union(v.string(), v.null()) })),
    continueCursor: v.string(),
    isDone: v.boolean(),
  }),
  handler: async (ctx, { keyKind, cursor }) => {
    const pagination = { cursor, numItems: KV_BATCH_SIZE };
    if (keyKind === 'subscription') {
      const { page, continueCursor, isDone } = await ctx.db
        .query('subscriptions')
        .paginate(pagination);
      const records = await Promise.all(
        page.map(async (sub) => ({
          key: `sub:${sub.orgId}`,
          value: isLiveOrganization(await ctx.db.get(sub.orgId)) ? subscriptionValue(sub) : null,
        })),
      );
      return { records, continueCursor, isDone };
    }

    const { page, continueCursor, isDone } = await ctx.db
      .query('collectorCredentials')
      .paginate(pagination);
    const records = await Promise.all(
      page.map(async (cred) => ({
        key: collectorKvKey(cred.hashedSecret),
        value: (await activeCollectorCredential(ctx, cred)) ? collectorValue(cred) : null,
      })),
    );
    return { records, continueCursor, isDone };
  },
});

interface SyncPage {
  keyKind: Infer<typeof syncPageArgs.keyKind>;
  cursor: string | null;
  retryCount?: number;
}
type SyncCounts = Infer<typeof syncCounts>;

async function syncRemaining(ctx: ActionCtx, start: SyncPage): Promise<SyncCounts> {
  const counts = { subSynced: 0, collectorCredSynced: 0 };
  const client = new CloudflareKvClient();
  let { cursor, keyKind, retryCount } = start;
  while (true) {
    const collector = keyKind === 'collector_credential';
    const page = await ctx.runQuery(internal.integrations.cloudflare.getSyncPage, {
      keyKind,
      cursor,
    });
    const writes: KvEntry[] = [];
    const deletes: string[] = [];
    for (const { key, value } of page.records) {
      if (value === null) deletes.push(key);
      else writes.push({ key, value });
    }

    const synced = await runCloudflareKvSync(
      {
        functionName: 'cloudflare.syncAll',
        keyKind,
        operation: deletes.length && !writes.length ? 'delete' : 'reconcile',
        includesRevocation: collector && deletes.length > 0,
        client,
        retryCount,
        scheduleRetry: (delay, retryCount) =>
          ctx.scheduler.runAfter(delay, internal.integrations.cloudflare.resumeSyncAll, {
            keyKind,
            cursor,
            retryCount,
          }),
      },
      async (kv) => {
        if (page.records.length) {
          const config = collector ? getCollectorCredsConfig() : getCloudflareConfig();
          const write = kv.bulkWrite(config, writes).then(() => kv.bulkDelete(config, deletes));
          await reconcileKvWrite(write, () =>
            collector
              ? scheduleCollectorCleanup(
                  ctx,
                  writes.map(({ key }) => key.slice('collector:'.length)),
                )
              : ctx.runMutation(internal.integrations.cloudflare.repairSubscriptionSync, {
                  records: page.records.map(({ key, value }) => ({
                    orgId: key.slice('sub:'.length) as Id<'organizations'>,
                    value,
                  })),
                }),
          );
        }
        return page.records.length;
      },
    );
    if (synced === undefined) return { ...counts, retryScheduled: true };
    if (collector) counts.collectorCredSynced += synced;
    else counts.subSynced += synced;

    retryCount = undefined;
    cursor = page.continueCursor;
    if (!page.isDone) continue;
    if (collector) return { ...counts, retryScheduled: false };
    keyKind = 'collector_credential';
    cursor = null;
  }
}

export const resumeSyncAll = internalAction({
  args: syncPageArgs,
  returns: syncCounts,
  handler: syncRemaining,
});

export const syncAll = action({
  args: {},
  returns: syncCounts,
  handler: async (ctx): Promise<SyncCounts> => {
    await requireAuthenticated(ctx);
    const isAdmin = await ctx.runQuery(internal.integrations.cloudflare.isCallerAdmin);
    if (!isAdmin) throw new Error('Admin access required');
    return syncRemaining(ctx, { keyKind: 'subscription', cursor: null });
  },
});
