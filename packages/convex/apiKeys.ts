import {
  action,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type QueryCtx,
} from './_generated/server';
import { ConvexError, v } from 'convex/values';
import { internal } from './_generated/api';
import { requireAuthenticated } from './auth/auth';
import {
  getActiveOrganizationMembership,
  getCurrentEnabledUser,
  requireActiveOrganizationMembership,
} from './auth/users';
import { apiKeyPublicValidator, apiKeyValidator } from './validators';
import { apiKeyPermissionValidator, type ApiKeyPermission } from './apiKeyPermissions';
import { rateLimiter } from './rateLimits';
import { analyticsKeyId } from '@trace-flow/utils';
import { deriveApiKeyPrefix, resolveApiKeyAnalyticsId } from './lib/apiKeyHelpers';
import type { Doc, Id } from './_generated/dataModel';

// Removing a key erases its analytics. The Proxy honors a key's grant for 30 seconds and the
// trace batcher flushes stale spans within an hour, so a second pass erases spans that were
// still in flight when the key was removed.
export const API_KEY_ERASURE_SECOND_PASS_MS = 60 * 60_000;

export { deriveApiKeyPrefix, resolveApiKeyAnalyticsId };

export function toPublicApiKey(apiKey: Doc<'apiKeys'>) {
  const { key, analyticsKeyId: _analyticsKeyId, ...rest } = apiKey;
  return {
    ...rest,
    keyPrefix: apiKey.keyPrefix ?? (key ? deriveApiKeyPrefix(key) : ''),
  };
}

export function canAccessApiKey(
  user: Pick<Doc<'users'>, '_id' | 'orgId'>,
  apiKey: Pick<Doc<'apiKeys'>, 'userId' | 'orgId'>,
): boolean {
  if (apiKey.userId !== user._id) return false;
  return !apiKey.orgId || apiKey.orgId === user.orgId;
}

async function listAccessibleKeys(ctx: QueryCtx) {
  const user = await getCurrentEnabledUser(ctx);
  if (!user) return [];
  const active = await getActiveOrganizationMembership(ctx, user);
  if (!active) return [];

  const userKeys = await ctx.db
    .query('apiKeys')
    .withIndex('by_user_id', (q) => q.eq('userId', user._id))
    .collect();
  return userKeys.filter((key) => canAccessApiKey(user, key));
}

async function listAnalyticsKeys(ctx: QueryCtx) {
  const user = await getCurrentEnabledUser(ctx);
  if (!user) return [];
  const active = await getActiveOrganizationMembership(ctx, user);
  if (!active) return [];

  const [orgKeys, userKeys] = await Promise.all([
    ctx.db
      .query('apiKeys')
      .withIndex('by_org_id', (q) => q.eq('orgId', active.orgId))
      .collect(),
    ctx.db
      .query('apiKeys')
      .withIndex('by_user_id', (q) => q.eq('userId', user._id))
      .collect(),
  ]);
  const seen = new Set(orgKeys.map((key) => key._id));
  return [...orgKeys, ...userKeys.filter((key) => !seen.has(key._id) && !key.orgId)];
}

export const list = query({
  args: {},
  returns: v.array(apiKeyPublicValidator),
  handler: async (ctx) => {
    await requireAuthenticated(ctx);
    const keys = await listAccessibleKeys(ctx);
    return keys.map(toPublicApiKey);
  },
});

export const listAnalytics = query({
  args: {},
  returns: v.array(
    v.object({
      _id: v.id('apiKeys'),
      name: v.optional(v.string()),
      identifier: v.string(),
    }),
  ),
  handler: async (ctx) => {
    await requireAuthenticated(ctx);
    const apiKeys = await listAnalyticsKeys(ctx);
    const resolved = await Promise.all(
      apiKeys.map(async (apiKey) => {
        const identifier = await resolveApiKeyAnalyticsId(apiKey);
        if (!identifier) return null;
        return {
          _id: apiKey._id,
          name: apiKey.name,
          identifier,
        };
      }),
    );
    return resolved.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  },
});

export const insertHashedKey = internalMutation({
  args: {
    analyticsKeyId: v.string(),
    keyPrefix: v.string(),
    permissions: v.optional(v.array(apiKeyPermissionValidator)),
    expiresAt: v.number(),
    name: v.optional(v.string()),
  },
  returns: v.id('apiKeys'),
  handler: async (ctx, args) => {
    await requireAuthenticated(ctx);
    const { user, orgId } = await requireActiveOrganizationMembership(ctx);

    await rateLimiter.limit(ctx, 'createApiKey', { key: user._id, throws: true });

    const permissions = [...new Set<ApiKeyPermission>(args.permissions ?? ['ingest'])];
    if (permissions.length === 0) {
      throw new ConvexError('Choose at least one API key permission');
    }

    return await ctx.db.insert('apiKeys', {
      permissions,
      analyticsKeyId: args.analyticsKeyId,
      keyPrefix: args.keyPrefix,
      expiresAt: args.expiresAt,
      userId: user._id,
      orgId,
      name: args.name,
    });
  },
});

export const createKey = action({
  args: {
    permissions: v.optional(v.array(apiKeyPermissionValidator)),
    expiresAt: v.number(),
    name: v.optional(v.string()),
  },
  returns: v.object({
    id: v.id('apiKeys'),
    key: v.string(),
    keyPrefix: v.string(),
  }),
  handler: async (ctx, args): Promise<{ id: Id<'apiKeys'>; key: string; keyPrefix: string }> => {
    await requireAuthenticated(ctx);

    const permissions = [...new Set<ApiKeyPermission>(args.permissions ?? ['ingest'])];
    if (permissions.length === 0) {
      throw new ConvexError('Choose at least one API key permission');
    }

    // Mint and hash the secret inside an action so Convex never records the plaintext
    // bearer key in client mutation retry metadata (`_session_requests`).
    const key = crypto.randomUUID();
    const hashedId = await analyticsKeyId(key);
    const keyPrefix = deriveApiKeyPrefix(key);

    const id = await ctx.runMutation(internal.apiKeys.insertHashedKey, {
      analyticsKeyId: hashedId,
      keyPrefix,
      permissions,
      expiresAt: args.expiresAt,
      name: args.name,
    });

    return { id, key, keyPrefix };
  },
});

/**
 * Retired in TRA-516 so pre-deploy browser tabs (which discard the create result
 * and read plaintext keys from `list`) cannot mint an unrecoverable key during the
 * Convex-before-Web rollout window.
 */
export const create = mutation({
  args: {
    permissions: v.optional(v.array(apiKeyPermissionValidator)),
    expiresAt: v.number(),
    name: v.optional(v.string()),
  },
  returns: v.id('apiKeys'),
  handler: async (ctx) => {
    await requireAuthenticated(ctx);
    throw new ConvexError('This page is out of date. Reload the page to create an API key.');
  },
});

export const update = mutation({
  args: {
    id: v.id('apiKeys'),
    name: v.optional(v.string()),
    expiresAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireAuthenticated(ctx);
    const { user } = await requireActiveOrganizationMembership(ctx);

    const apiKey = await ctx.db.get(args.id);
    if (!apiKey) {
      throw new Error('API key not found');
    }

    if (!canAccessApiKey(user, apiKey)) {
      throw new Error('You do not have permission to edit this API key');
    }

    const patch: { name?: string; expiresAt?: number } = {};
    if (args.name !== undefined) patch.name = args.name;
    if (args.expiresAt !== undefined) patch.expiresAt = args.expiresAt;

    await ctx.db.patch(args.id, patch);
  },
});

export const remove = mutation({
  args: { id: v.id('apiKeys') },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireAuthenticated(ctx);
    const { user } = await requireActiveOrganizationMembership(ctx);

    const apiKey = await ctx.db.get(args.id);
    if (!apiKey) {
      throw new Error('API key not found');
    }

    if (!canAccessApiKey(user, apiKey)) {
      throw new Error('You do not have permission to delete this API key');
    }

    await ctx.db.delete(args.id);
    const resolvedId = await resolveApiKeyAnalyticsId(apiKey);
    if (resolvedId) {
      const erasure = { analyticsKeyId: resolvedId };
      await ctx.scheduler.runAfter(0, internal.integrations.tinybird.deleteApiKeyTraces, erasure);
      await ctx.scheduler.runAfter(
        API_KEY_ERASURE_SECOND_PASS_MS,
        internal.integrations.tinybird.deleteApiKeyTraces,
        erasure,
      );
    }
    return null;
  },
});

// Internal query for MCP - resolves org membership and returns the correct keys
export const listForUser = internalQuery({
  args: { userId: v.id('users') },
  returns: v.array(apiKeyValidator),
  handler: async (ctx, args) => {
    const user = await ctx.db.get(args.userId);
    if (!user || !(await getActiveOrganizationMembership(ctx, user))) return [];

    const orgId = user.orgId;
    if (orgId) {
      const [orgKeys, userKeys] = await Promise.all([
        ctx.db
          .query('apiKeys')
          .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
          .collect(),
        ctx.db
          .query('apiKeys')
          .withIndex('by_user_id', (q) => q.eq('userId', args.userId))
          .collect(),
      ]);
      const seen = new Set(orgKeys.map((key) => key._id));
      return [...orgKeys, ...userKeys.filter((key) => !seen.has(key._id) && !key.orgId)];
    }

    const userKeys = await ctx.db
      .query('apiKeys')
      .withIndex('by_user_id', (q) => q.eq('userId', args.userId))
      .collect();
    return userKeys.filter((key) => canAccessApiKey(user, key));
  },
});

// Internal query to get all API keys for an organization
export const listByOrgId = internalQuery({
  args: { orgId: v.id('organizations') },
  returns: v.array(apiKeyValidator),
  handler: async (ctx, args) => {
    return await ctx.db
      .query('apiKeys')
      .withIndex('by_org_id', (q) => q.eq('orgId', args.orgId))
      .collect();
  },
});
