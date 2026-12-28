import {
  action,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from './_generated/server';
import { ConvexError, v } from 'convex/values';
import { internal } from './_generated/api';
import { requireAuthenticated } from './auth/auth';
import {
  getActiveOrganizationMembership,
  getCurrentEnabledUser,
  requireActiveOrganizationMembership,
} from './auth/userHelpers';
import { apiKeyPublicValidator, apiKeyValidator } from './validators';
import { apiKeyPermissionValidator, type ApiKeyPermission } from './apiKeyPermissions';
import { forgetApiUsage } from './recap';
import { rateLimiter } from './rateLimits';
import { analyticsKeyId } from '@trace-flow/utils';
import { deriveApiKeyPrefix } from './lib/apiKeyHelpers';
import type { Doc, Id } from './_generated/dataModel';

// Removing a key erases its analytics. The Proxy honors a key's grant for 30 seconds and the
// trace batcher flushes stale spans within an hour, so a second pass erases spans that were
// still in flight when the key was removed.
export const API_KEY_ERASURE_SECOND_PASS_MS = 60 * 60_000;

export async function scheduleApiKeyErasure(
  ctx: MutationCtx,
  { orgId, userId, analyticsKeyId }: Pick<Doc<'apiKeys'>, 'orgId' | 'userId' | 'analyticsKeyId'>,
) {
  await forgetApiUsage(ctx, { orgId, userId });
  const createdAt = Date.now();
  const erasureId = await ctx.db.insert('apiKeyErasures', {
    orgId,
    analyticsKeyId,
    createdAt,
    secondPassAt: createdAt + API_KEY_ERASURE_SECOND_PASS_MS,
  });
  const erase = internal.integrations.tinybird.deleteApiKeyTraces;
  await ctx.scheduler.runAfter(0, erase, { analyticsKeyId, erasureId, pass: 'initial' });
  await ctx.scheduler.runAfter(API_KEY_ERASURE_SECOND_PASS_MS, erase, {
    analyticsKeyId,
    erasureId,
    pass: 'final',
  });
}

export { deriveApiKeyPrefix };

export function toPublicApiKey(apiKey: Doc<'apiKeys'>) {
  const { analyticsKeyId: _analyticsKeyId, ...rest } = apiKey;
  return rest;
}

export function canAccessApiKey(
  user: Pick<Doc<'users'>, '_id' | 'orgId'>,
  apiKey: Pick<Doc<'apiKeys'>, 'userId' | 'orgId'>,
): boolean {
  return apiKey.userId === user._id && apiKey.orgId === user.orgId;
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

  return await ctx.db
    .query('apiKeys')
    .withIndex('by_org_id', (q) => q.eq('orgId', active.orgId))
    .collect();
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
    return apiKeys.map((apiKey) => ({
      _id: apiKey._id,
      name: apiKey.name,
      identifier: apiKey.analyticsKeyId,
    }));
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
    await scheduleApiKeyErasure(ctx, apiKey);
    return null;
  },
});

// Internal query for MCP - resolves org membership and returns the correct keys
export const listForUser = internalQuery({
  args: { userId: v.id('users') },
  returns: v.array(apiKeyValidator),
  handler: async (ctx, args) => {
    const user = await ctx.db.get(args.userId);
    const active = user ? await getActiveOrganizationMembership(ctx, user) : null;
    if (!active) return [];

    return await ctx.db
      .query('apiKeys')
      .withIndex('by_org_id', (q) => q.eq('orgId', active.orgId))
      .collect();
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

export const listPendingErasuresByOrgId = internalQuery({
  args: { orgId: v.id('organizations') },
  returns: v.array(v.string()),
  handler: async (ctx, { orgId }) => {
    const pending = await ctx.db
      .query('apiKeyErasures')
      .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
      .collect();
    return pending.map((row) => row.analyticsKeyId);
  },
});

export const completeApiKeyErasure = internalMutation({
  args: { erasureId: v.id('apiKeyErasures') },
  returns: v.null(),
  handler: async (ctx, { erasureId }) => {
    if (await ctx.db.get(erasureId)) await ctx.db.delete(erasureId);
    return null;
  },
});
