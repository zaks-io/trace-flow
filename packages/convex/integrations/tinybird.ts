import { action, internalAction, type ActionCtx } from '../_generated/server';
import { v } from 'convex/values';
import { SignJWT } from 'jose';
import { startDeleteRows, waitForDeleteRows } from '@trace-flow/tinybird-client';
import { requireAuthenticated } from '../auth/auth';
import { requireEnabledActionUser } from '../auth/actionUser';
import type { Doc } from '../_generated/dataModel';
import { internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import {
  AGENT_VISIBILITY_DAYS,
  LLM_ROLLUP_VISIBILITY_DAYS,
  RETENTION_DAYS,
  type SubscriptionTier,
} from '@trace-flow/types';
import { rateLimiter } from '../rateLimits';
import { subscriptionTierValidator } from '../validators';
import { NORMALIZED_API_KEY_SQL, sanitizeAnalyticsKeyIds, sqlStringLiteral } from '../tinybirdSql';
import { signPipesAccessGrant } from '../pipesAccessGrant';
import { withConvexActionTracing } from '../convexTracing';
import { convexTraceContextValidator } from '../traceContext';

export { sanitizeAnalyticsKeyIds } from '../tinybirdSql';

const adminToken = process.env.TINYBIRD_ADMIN_TOKEN;
const workspaceId = process.env.TINYBIRD_WORKSPACE_ID;
export const tinybirdApiUrl =
  process.env.TINYBIRD_API_URL ?? 'https://api.us-west-2.aws.tinybird.co';

if (!adminToken) {
  throw new Error('TINYBIRD_ADMIN_TOKEN environment variable is not set');
}
const tinybirdAdminToken = adminToken;

if (!workspaceId) {
  throw new Error('TINYBIRD_WORKSPACE_ID environment variable is not set');
}

interface TinybirdScope {
  type: string;
  resource: string;
  fixed_params?: Record<string, unknown>;
}

export const WEB_READ_TOKEN_TTL_SECONDS = 5 * 60;
const PIPES_UPSTREAM_TOKEN_TTL_SECONDS = 60;
const RECAP_TOKEN_TTL_SECONDS = 2 * 60;

export const WEB_TINYBIRD_PIPES = [
  'filter_options',
  'traces_list',
  'traces_grouped',
  'traces_for_alerts',
  'trace_detail',
  'llm_usage_summary',
  'llm_request_stats',
  'llm_usage_timeseries',
  'llm_usage_by_model',
  'llm_usage_by_provider',
  'operations_leaderboard',
  'llm_usage_by_api_key',
  'llm_usage_by_account',
  'llm_usage_by_source_model',
  'llm_cost_forecast',
  'llm_cost_tail_risk',
  'llm_token_ratio_drift',
  'operation_user_breakdown',
  'agent_usage_timeseries',
  'agent_usage_summary',
  'agent_usage_breakdown',
  'agent_session_cost_distribution',
  'agent_cost_by_depth',
  'agent_sessions_browser',
  'agent_session_identity',
  'agent_notable_changes',
  'agent_context_health',
  'agent_failure_leaderboard',
  'agent_tool_period_delta',
  'agent_repo_directory',
  'agent_review_unit_costs',
] as const;

const WEB_TINYBIRD_PIPE_SET = new Set<string>(WEB_TINYBIRD_PIPES);

export const MCP_TINYBIRD_PIPES = [
  'mcp_traces_list',
  'mcp_trace_detail',
  'mcp_trace_events',
  'mcp_trace_summaries',
  'mcp_trace_summary',
  'mcp_trace_by_provider',
  'mcp_trace_by_model',
  'llm_usage_summary',
  'operations_leaderboard',
  'llm_usage_by_model',
  'agent_usage_summary',
  'agent_usage_timeseries',
  'agent_usage_breakdown',
  'agent_context_health',
  'agent_failure_leaderboard',
  'agent_tool_period_delta',
  'agent_repo_directory',
  'agent_review_unit_costs',
] as const;

const MCP_TINYBIRD_PIPE_SET = new Set<string>(MCP_TINYBIRD_PIPES);

// Read only by the year recap job. They filter by person and cover a whole year on every plan, so
// they must never join the web or MCP lists, whose tokens name no person.
const RECAP_PIPES = [
  'agent_recap_activity',
  'agent_recap_models',
  'agent_recap_providers',
  'agent_recap_sessions',
  'agent_recap_time',
  'agent_recap_projects',
  'agent_recap_tools',
  'agent_recap_files',
  'llm_recap_usage',
] as const;

export type RecapPipe = (typeof RECAP_PIPES)[number];

const LLM_ROLLUP_PIPES = new Set([
  'llm_usage_summary',
  'llm_usage_timeseries',
  'llm_usage_by_model',
  'llm_usage_by_provider',
  'llm_usage_by_api_key',
  'operations_leaderboard',
  'llm_cost_forecast',
  'llm_cost_hourly_spike',
]);

// Sentinels keep a token scoped to nothing rather than matching empty strings,
// so a keyless/orgless caller can never read another tenant's rows.
const NO_KEYS_SENTINEL = '__NO_KEYS__';
const NO_ORG_SENTINEL = '__NO_ORG__';

interface RowSecurityParams {
  apiKeyString: string;
  tier: SubscriptionTier;
  orgId: string;
}

/**
 * Use the tier's visibility window for the pipe's backing data. Rollup pipes that also
 * support user filtering enforce the shorter fact window in that query branch. They read every fact
 * only when this window exceeds Pro's 365 days, which only Unlimited does.
 */
export function visibilityDaysForPipe(resource: string, tier: SubscriptionTier): number {
  if (resource.startsWith('agent_')) return AGENT_VISIBILITY_DAYS[tier];
  if (LLM_ROLLUP_PIPES.has(resource)) return LLM_ROLLUP_VISIBILITY_DAYS[tier];
  return RETENTION_DAYS[tier];
}

/**
 * Stamp the row-security fixed_params onto every scope. `api_keys` +
 * `retention_days` gate LLM usage and trace pipes; `org_id` + `retention_days`
 * gate the agent pipes (which deliberately do NOT use `api_keys`). Both
 * token-minting paths (`generateWebReadToken` and the MCP `generateTokenInternal`)
 * build their fixed_params here so neither can silently issue a token missing
 * `org_id` or a caller-chosen visibility window.
 */
export function withRowSecurityParams(
  scopes: TinybirdScope[],
  params: RowSecurityParams,
): TinybirdScope[] {
  return scopes.map((scope) => ({
    ...scope,
    fixed_params: {
      ...scope.fixed_params,
      api_keys: params.apiKeyString || NO_KEYS_SENTINEL,
      retention_days: visibilityDaysForPipe(scope.resource, params.tier),
      org_id: params.orgId || NO_ORG_SENTINEL,
    },
  }));
}

export function buildWebReadScopes(pipe?: string): TinybirdScope[] {
  if (pipe !== undefined) {
    if (!WEB_TINYBIRD_PIPE_SET.has(pipe)) {
      throw new Error(`Tinybird web pipe is not allowed: ${pipe}`);
    }
    return [{ type: 'PIPES:READ', resource: pipe }];
  }

  return WEB_TINYBIRD_PIPES.map((resource) => ({ type: 'PIPES:READ', resource }));
}

export function validateMcpTinybirdScopes(scopes: TinybirdScope[]): TinybirdScope[] {
  if (scopes.length === 0) {
    throw new Error('Tinybird MCP scopes must not be empty');
  }

  return scopes.map((scope) => {
    if (scope.type !== 'PIPES:READ') {
      throw new Error(`Tinybird MCP scope type is not allowed: ${scope.type}`);
    }
    if (!MCP_TINYBIRD_PIPE_SET.has(scope.resource)) {
      throw new Error(`Tinybird MCP pipe is not allowed: ${scope.resource}`);
    }
    return { type: 'PIPES:READ', resource: scope.resource };
  });
}

async function signTinybirdToken(
  scopes: TinybirdScope[],
  opts: { name: string; ttlSeconds: number },
): Promise<{ token: string; expiresAt: number; name: string }> {
  const expiresAt = Math.floor(Date.now() / 1000) + opts.ttlSeconds;
  const payload = {
    workspace_id: workspaceId,
    name: opts.name,
    scopes,
  };

  const secret = new TextEncoder().encode(adminToken);
  const token = await new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime(expiresAt)
    .sign(secret);

  return {
    token,
    expiresAt,
    name: opts.name,
  };
}

/** A short-lived token that can read only this person's year, and only through the recap pipes. */
export async function generateRecapToken(person: {
  orgId: Id<'organizations'>;
  userId: Id<'users'>;
  apiKeys: { analyticsKeyId: string }[];
  timeZone: string;
  year: number;
}): Promise<string> {
  const fixed_params = {
    org_id: person.orgId,
    user_id: person.userId,
    api_keys: joinAnalyticsKeyIds(person.apiKeys) || NO_KEYS_SENTINEL,
    time_zone: person.timeZone,
    year_start: `${person.year}-01-01 00:00:00`,
    year_end: `${person.year + 1}-01-01 00:00:00`,
  };
  const { token } = await signTinybirdToken(
    RECAP_PIPES.map((resource) => ({ type: 'PIPES:READ', resource, fixed_params })),
    { name: 'year_recap', ttlSeconds: RECAP_TOKEN_TTL_SECONDS },
  );
  return token;
}

async function getUserRowSecurityParams(
  ctx: ActionCtx,
  user: Doc<'users'>,
): Promise<RowSecurityParams> {
  if (!user.orgId) throw new Error('Active organization membership required');

  const apiKeyString = await getApiKeyString(ctx, user._id);
  const subscription = await ctx.runQuery(internal.billing.subscriptions.getByOrgId, {
    orgId: user.orgId,
  });

  return {
    apiKeyString,
    tier: subscription?.tier ?? 'hobby',
    orgId: user.orgId,
  };
}

export const generateWebReadToken = action({
  args: {
    pipe: v.optional(v.string()),
  },
  returns: v.object({
    token: v.string(),
    expiresAt: v.number(),
    name: v.string(),
  }),
  handler: async (ctx, args) => {
    await requireAuthenticated(ctx);
    const user = await requireEnabledActionUser(ctx);
    await rateLimiter.limit(ctx, 'generateTinybirdJwt', { key: user._id, throws: true });

    buildWebReadScopes(args.pipe);
    if (!user.orgId) throw new Error('Active organization membership required');
    const secret = process.env.PIPES_API_SHARED_SECRET;
    if (!secret) throw new Error('PIPES_API_SHARED_SECRET environment variable is not set');
    const result = await signPipesAccessGrant(
      { userId: user._id, orgId: user.orgId, pipe: args.pipe },
      secret,
      WEB_READ_TOKEN_TTL_SECONDS,
    );
    return { ...result, name: `web_read_grant_${Date.now()}` };
  },
});

/** Build comma-separated analytics key identifiers for JWT fixed_params. */
export function joinAnalyticsKeyIds(apiKeys: { analyticsKeyId: string }[]): string {
  return sanitizeAnalyticsKeyIds(apiKeys.map((apiKey) => apiKey.analyticsKeyId)).join(',');
}

export const LLM_API_KEY_DATASOURCES = [
  'otel_trace_spans',
  'otel_genai_spans',
  'trace_filter_options',
  'llm_request_facts',
  'llm_execution_accounts',
  'llm_execution_account_plans',
  'llm_usage_hourly',
  'llm_usage_daily',
  'llm_usage_monthly',
] as const;

export const AGENT_ORG_DATASOURCES = [
  'agent_capability_snapshot_fact_versions',
  'agent_context_call_buckets_hourly_snapshots',
  'agent_delivery_receipts',
  'agent_fact_identity_days',
  'agent_file_event_fact_versions',
  'agent_message_fact_versions',
  'agent_pull_request_fact_versions',
  'agent_repositories_snapshots',
  'agent_review_unit_attribution_versions',
  'agent_session_file_signals',
  'agent_session_file_signals_snapshots',
  'agent_session_signals',
  'agent_session_signals_snapshots',
  'agent_session_summaries_snapshots',
  'agent_snapshot_manifest',
  'agent_tool_event_fact_versions',
  'agent_tool_usage_daily_snapshots',
  'agent_tool_usage_hourly_snapshots',
  'agent_usage_daily_snapshots',
  'agent_usage_hourly_snapshots',
] as const;

export interface TinybirdDeleteStatement {
  datasource: string;
  condition: string;
}

export type TinybirdDeleteOutcome = 'deleted';

/** Statements that delete the LLM trace rows of the given API keys, by analytics key id. */
export function buildApiKeyTraceDeleteConditions(
  analyticsKeyIds: string[],
): TinybirdDeleteStatement[] {
  const validIds = sanitizeAnalyticsKeyIds(analyticsKeyIds);
  if (validIds.length === 0) return [];
  const analyticsKeyIdsInClause = validIds.map(sqlStringLiteral).join(',');
  return LLM_API_KEY_DATASOURCES.map((datasource) => ({
    datasource,
    condition: `${NORMALIZED_API_KEY_SQL} IN (${analyticsKeyIdsInClause})`,
  }));
}

export function buildOrgTraceDeleteConditions(params: {
  analyticsKeyIds: string[];
  orgId: string;
}): TinybirdDeleteStatement[] {
  const orgIdLiteral = sqlStringLiteral(params.orgId);
  return [
    ...buildApiKeyTraceDeleteConditions(params.analyticsKeyIds),
    ...AGENT_ORG_DATASOURCES.map((datasource) => ({
      datasource,
      condition: `OrgId = ${orgIdLiteral}`,
    })),
  ];
}

export async function deleteOrgTraceStatement(
  statement: TinybirdDeleteStatement,
  deadlineAt: number,
): Promise<TinybirdDeleteOutcome> {
  const options = {
    baseUrl: tinybirdApiUrl,
    token: tinybirdAdminToken,
    datasource: statement.datasource,
    condition: statement.condition,
  };
  const jobId = await startDeleteRows(options);
  await waitForDeleteRows(options, jobId, deadlineAt);
  return 'deleted';
}

async function getApiKeyString(ctx: ActionCtx, userId: Id<'users'>): Promise<string> {
  const apiKeys = await ctx.runQuery(internal.apiKeys.listForUser, { userId });
  return joinAnalyticsKeyIds(apiKeys);
}

export const authorizePipesQuery = internalAction({
  args: {
    userId: v.id('users'),
    orgId: v.id('organizations'),
    pipe: v.string(),
    traceContext: v.optional(convexTraceContextValidator),
  },
  returns: v.union(v.null(), v.object({ token: v.string(), expiresAt: v.number() })),
  handler: async (ctx, args) =>
    withConvexActionTracing('convex.authorizePipesQuery', args.traceContext, async () => {
      const [user, activeMembership] = await Promise.all([
        ctx.runQuery(internal.auth.users.getUserById, { id: args.userId }),
        ctx.runQuery(internal.auth.users.hasActiveOrganizationMembership, {
          userId: args.userId,
        }),
      ]);
      if (!user?.enabled || user.orgId !== args.orgId || !activeMembership) return null;

      const scopes = withRowSecurityParams(
        buildWebReadScopes(args.pipe),
        await getUserRowSecurityParams(ctx, user),
      );
      const result = await signTinybirdToken(scopes, {
        ttlSeconds: PIPES_UPSTREAM_TOKEN_TTL_SECONDS,
        name: `pipes_api_jwt_${Date.now()}`,
      });
      return { token: result.token, expiresAt: result.expiresAt };
    }),
});

// Internal action for MCP. The backend resolves owned key ids to analytics ids.
export const generateTokenInternal = internalAction({
  args: {
    scopes: v.array(v.object({ type: v.string(), resource: v.string() })),
    analyticsKeyIds: v.array(v.string()),
    tier: subscriptionTierValidator,
    orgId: v.optional(v.string()),
    traceContext: v.optional(convexTraceContextValidator),
  },
  returns: v.string(),
  handler: async (_, args) =>
    withConvexActionTracing('convex.generateTokenInternal', args.traceContext, async () => {
      const analyticsKeyIds = sanitizeAnalyticsKeyIds(args.analyticsKeyIds);

      // Same fixed_param builder as the web token path: always emits org_id
      // (sentinel when the caller has no org), so MCP cannot issue an agent JWT
      // that is unscoped on org_id.
      const scopesWithApiKeys = withRowSecurityParams(validateMcpTinybirdScopes(args.scopes), {
        apiKeyString: analyticsKeyIds.join(','),
        tier: args.tier,
        orgId: args.orgId ?? '',
      });

      const result = await signTinybirdToken(scopesWithApiKeys, {
        ttlSeconds: 600,
        name: `mcp_jwt_${Date.now()}`,
      });
      return result.token;
    }),
});

type TinybirdDeleteResults = Record<string, { success: boolean; error?: string }>;

const TINYBIRD_DELETE_BUDGET_MS = 5 * 60_000;
const TINYBIRD_DELETE_CONCURRENCY = 4;

/** Runs the statements a few at a time and reports each datasource's result. */
async function runTraceDeleteStatements(
  statements: TinybirdDeleteStatement[],
): Promise<TinybirdDeleteResults> {
  const results: TinybirdDeleteResults = {};
  const deadlineAt = Date.now() + TINYBIRD_DELETE_BUDGET_MS;
  for (let offset = 0; offset < statements.length; offset += TINYBIRD_DELETE_CONCURRENCY) {
    await Promise.all(
      statements.slice(offset, offset + TINYBIRD_DELETE_CONCURRENCY).map(async (statement) => {
        const { datasource } = statement;
        try {
          if (Date.now() >= deadlineAt) throw new Error('Analytics deletion deadline exceeded');
          await deleteOrgTraceStatement(statement, deadlineAt);
          results[datasource] = { success: true };
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Unknown Tinybird deletion failure';
          results[datasource] = { success: false, error: message };
          console.error(`Failed to delete traces for ${datasource}:`, message);
        }
      }),
    );
  }
  return results;
}

function failedDatasources(results: TinybirdDeleteResults): string[] {
  return Object.entries(results)
    .filter(([, result]) => !result.success)
    .map(([name]) => name);
}

/**
 * Deletes all trace data for an organization across Tinybird datasources.
 * LLM traces are API-key scoped; agent analytics rows are org scoped and must
 * still be deleted when an org has no API keys left.
 */
export const deleteOrgTraces = internalAction({
  args: {
    orgId: v.id('organizations'),
  },
  returns: v.union(
    v.object({ deleted: v.literal(false), reason: v.string() }),
    v.object({
      deleted: v.literal(true),
      results: v.record(
        v.string(),
        v.object({ success: v.boolean(), error: v.optional(v.string()) }),
      ),
    }),
  ),
  handler: async (ctx, args) => {
    const [apiKeys, pending] = await Promise.all([
      ctx.runQuery(internal.apiKeys.listByOrgId, args),
      ctx.runQuery(internal.apiKeys.listPendingErasuresByOrgId, args),
    ]);
    const analyticsKeyIds = [...new Set([...apiKeys.map((key) => key.analyticsKeyId), ...pending])];
    const results = await runTraceDeleteStatements(
      buildOrgTraceDeleteConditions({ analyticsKeyIds, orgId: args.orgId }),
    );
    const failed = failedDatasources(results);
    if (failed.length > 0)
      throw new Error(`Organization analytics deletion incomplete: ${failed.join(', ')}`);
    return { deleted: true as const, results };
  },
});

// Convex runs a scheduled action at most once, so a failed erasure schedules its own retry,
// waiting 1, 2, 4 and 8 minutes. A retry repeats only the datasources whose delete failed or never
// started, so a slow datasource cannot use up every attempt's budget before the later ones run.
const API_KEY_ERASURE_ATTEMPTS = 5;
const API_KEY_ERASURE_RETRY_BASE_MS = 60_000;

/** Deletes a removed API key's LLM trace rows, retrying until they are gone or attempts run out. */
export const deleteApiKeyTraces = internalAction({
  args: {
    analyticsKeyId: v.string(),
    erasureId: v.optional(v.id('apiKeyErasures')),
    pass: v.optional(v.union(v.literal('initial'), v.literal('final'))),
    attempt: v.optional(v.number()),
    datasources: v.optional(v.array(v.string())),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const attempt = args.attempt ?? 1;
    const statements = buildApiKeyTraceDeleteConditions([args.analyticsKeyId]);
    if (statements.length === 0) throw new Error('Invalid analytics key id');
    const pending = args.datasources ?? statements.map((statement) => statement.datasource);
    const unknown = pending.filter(
      (name) => !statements.some((statement) => statement.datasource === name),
    );
    if (unknown.length > 0) throw new Error(`Unknown API key datasources: ${unknown.join(', ')}`);

    const failed = failedDatasources(
      await runTraceDeleteStatements(
        statements.filter((statement) => pending.includes(statement.datasource)),
      ),
    );
    if (failed.length === 0) {
      if (args.pass === 'final' && args.erasureId !== undefined) {
        await ctx.runMutation(internal.apiKeys.completeApiKeyErasure, {
          erasureId: args.erasureId,
        });
      }
      return null;
    }

    console.error(
      `API key analytics erasure failed on attempt ${attempt} of ${API_KEY_ERASURE_ATTEMPTS}`,
      { failed },
    );
    if (attempt < API_KEY_ERASURE_ATTEMPTS) {
      await ctx.scheduler.runAfter(
        API_KEY_ERASURE_RETRY_BASE_MS * 2 ** (attempt - 1),
        internal.integrations.tinybird.deleteApiKeyTraces,
        { ...args, attempt: attempt + 1, datasources: failed },
      );
    }
    throw new Error(`API key analytics erasure incomplete: ${failed.join(', ')}`);
  },
});
