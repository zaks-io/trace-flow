import { hasApiKeyPermission } from '../apiKeyPermissions';
import type { ActionCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
import { internal } from '../_generated/api';
import {
  resolveApiKeyIds,
  type McpApiKeyMeta,
  type McpBackend,
  type McpUserContext,
} from '@trace-flow/mcp-core';
import { AGENT_VISIBILITY_DAYS, RETENTION_DAYS, type SubscriptionTier } from '@trace-flow/types';
import { resolveApiKeyAnalyticsId } from '../lib/apiKeyHelpers';
import type { Scope } from '@sentry/core';
import { serializeConvexTraceContext } from '../convexTracing';

/**
 * Adapts the Convex action ctx to the host-agnostic `McpBackend` the dispatch
 * core in `@trace-flow/mcp-core` expects. Bound to one `userId` per request so
 * `mintToken` can resolve owned key ids to analytics identifiers and the org id
 * locally. Raw keys and the Tinybird admin token never leave Convex.
 *
 * Both the in-process MCP handler (during transition) and the shared-secret
 * `/mcp-backend/*` routes the dedicated MCP worker calls use this same adapter,
 * so the row-security boundary is identical regardless of who dispatches.
 */
export function createMcpBackend(
  ctx: ActionCtx,
  userId: Id<'users'>,
  sentryScope?: Scope,
  expectedOrgId?: Id<'organizations'>,
): McpBackend {
  // One key fetch per request, shared across listApiKeys/resolveKeyIds/mintToken.
  let keysPromise: ReturnType<typeof loadKeys> | null = null;
  const loadKeys = async () => {
    const keys = await ctx.runQuery(internal.apiKeys.listForUser, { userId });
    return expectedOrgId ? keys.filter((key) => !key.orgId || key.orgId === expectedOrgId) : keys;
  };
  const getKeys = () => (keysPromise ??= loadKeys());
  const loadTier = async (orgId: Id<'organizations'> | undefined): Promise<SubscriptionTier> => {
    if (!orgId) return 'hobby';
    const subscription = await ctx.runQuery(internal.billing.subscriptions.getByOrgId, { orgId });
    return subscription?.tier ?? 'hobby';
  };

  const unexpiredMeta = async (): Promise<McpApiKeyMeta[]> => {
    const now = Date.now();
    return (await getKeys())
      .filter((k) => k.expiresAt > now && hasApiKeyPermission(k, 'ingest'))
      .map((k) => ({ id: k._id, name: k.name ?? null, expiresAt: k.expiresAt }));
  };

  return {
    mintToken: async (scopes, apiKeyIds) => {
      const activeMembership = await ctx.runQuery(
        internal.auth.users.hasActiveOrganizationMembership,
        { userId },
      );
      if (!activeMembership) throw new Error('Active organization membership required');
      const keys = await getKeys();
      const now = Date.now();
      const ids = new Set(apiKeyIds);
      const analyticsKeyIds = (
        await Promise.all(
          keys
            .filter(
              (key) =>
                ids.has(key._id) && key.expiresAt > now && hasApiKeyPermission(key, 'ingest'),
            )
            .map((key) => resolveApiKeyAnalyticsId(key)),
        )
      ).filter((id): id is string => id !== null);
      const user = await ctx.runQuery(internal.auth.users.getUserById, { id: userId });
      if (expectedOrgId && (!user?.enabled || user.orgId !== expectedOrgId)) {
        throw new Error('Active organization membership required');
      }
      const orgId = expectedOrgId ?? user?.orgId;
      return ctx.runAction(internal.integrations.tinybird.generateTokenInternal, {
        scopes,
        analyticsKeyIds,
        tier: await loadTier(orgId),
        orgId,
        traceContext: serializeConvexTraceContext(sentryScope),
      });
    },
    listApiKeys: () => unexpiredMeta(),
    resolveKeyIds: async (requestedIds) => resolveApiKeyIds(await unexpiredMeta(), requestedIds),
    getUserContext: async (): Promise<McpUserContext | null> => {
      const user = await ctx.runQuery(internal.auth.users.getUserById, { id: userId });
      if (
        !user ||
        (expectedOrgId && user.orgId !== expectedOrgId) ||
        !(await ctx.runQuery(internal.auth.users.hasActiveOrganizationMembership, { userId }))
      ) {
        return null;
      }
      const tier = await loadTier(expectedOrgId ?? user.orgId);
      return {
        enabled: user.enabled,
        retentionDays: RETENTION_DAYS[tier],
        agentVisibilityDays: AGENT_VISIBILITY_DAYS[tier],
      };
    },
  };
}
