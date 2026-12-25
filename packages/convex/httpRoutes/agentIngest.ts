import type { FunctionArgs } from 'convex/server';
import type { HonoWithConvex } from 'convex-helpers/server/hono';
import { traceContextFromHeaders, type TraceContext } from '@trace-flow/logging';
import { PROVIDER_QUOTA_SCOPE } from '@trace-flow/utils';
import type { ActionCtx } from '../_generated/server';
import { internal } from '../_generated/api';
import { verifyCollectorIdentity, type ClaimedCollectorIdentity } from './collectorIdentity';
import { getRequestLogger, hasValidBearerSecret } from './shared';

export function registerAgentIngestRoutes(app: HonoWithConvex<ActionCtx>): void {
  // Agent ingest: Worker claims first-writer ownership of Agent Sessions before
  // enqueueing facts. Shared-secret guarded like /usage/record (the Worker, not
  // a browser, calls this). Partial-conflict batches skip only the conflicting
  // sessions and continue, so one historical conflict never blocks current work.
  app.post('/agent-ingest/claim-sessions', async (c) => {
    const ctx = c.env;
    const requestTraceContext = traceContextFromHeaders(c.req.raw.headers);

    const authHeader = c.req.header('Authorization');
    const secret = process.env.AGENT_INGEST_SHARED_SECRET;
    if (!hasValidBearerSecret(authHeader, secret)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const body = await c.req.json<
      ClaimedCollectorIdentity & { sessionPks: string[]; traceContext?: TraceContext }
    >();
    const logger = getRequestLogger(c.req.raw, {
      operation: 'agent_claim_sessions',
      ...(body.traceContext ?? requestTraceContext),
      orgId: body.orgId,
    });

    // Cap the batch so a single request can't fan out into unbounded claim
    // mutations. The ingest Worker chunks well under this.
    const MAX_SESSION_PKS = 1000;
    if (!Array.isArray(body.sessionPks) || body.sessionPks.length > MAX_SESSION_PKS) {
      logger.warn('convex.agent_claim_batch_too_large', { count: body.sessionPks?.length });
      await logger.flush();
      return c.json({ error: `sessionPks must be an array of at most ${MAX_SESSION_PKS}` }, 400);
    }

    const identity = await verifyCollectorIdentity(ctx, body);
    if (!identity.ok) {
      logger.warn(`convex.agent_claim_${identity.reason}`);
      await logger.flush();
      return c.json({ error: identity.error }, identity.status);
    }
    const { orgId, userId } = identity;

    // One batched mutation for the whole envelope's sessions: a single OCC transaction instead of one
    // round-trip per session. OCC still enforces first-writer per (orgId, session_pk) across
    // concurrent batches. The batch is bounded by MAX_SESSION_PKS above.
    const results = await ctx.runMutation(internal.agentSessionOwners.claimSessionsBatch, {
      orgId,
      sessionPks: body.sessionPks,
      userId,
      collectorId: body.collectorId,
    });
    if (!results) {
      logger.warn('convex.agent_claim_org_not_found');
      await logger.flush();
      return c.json({ error: 'Organization not found' }, 404);
    }

    const conflicts = results.filter((r) => r.status === 'conflict').length;
    logger.info('convex.agent_sessions_claimed', {
      requested: body.sessionPks.length,
      conflicts,
    });

    await logger.flush();
    return c.json({ results });
  });

  // Agent ingest: Worker stores this machine's validated quota readings and gets back the user's
  // current accounts. The scope is checked here as well because this record, not KV, is authoritative.
  app.post('/agent-ingest/provider-quota', async (c) => {
    const ctx = c.env;
    let logger = getRequestLogger(c.req.raw, { operation: 'provider_quota_report' });
    const reject = async (reason: string, error: string, status: 400 | 401 | 403 | 404) => {
      logger.warn('convex.provider_quota_rejected', { reason });
      await logger.flush();
      return c.json({ error }, status);
    };
    if (
      !hasValidBearerSecret(c.req.header('Authorization'), process.env.AGENT_INGEST_SHARED_SECRET)
    ) {
      return reject('unauthorized', 'Unauthorized', 401);
    }

    const body = await c.req.json<
      ClaimedCollectorIdentity & {
        readings: FunctionArgs<typeof internal.providerQuota.report>['readings'];
      }
    >();
    logger = logger.child({ orgId: body.orgId });

    const identity = await verifyCollectorIdentity(ctx, body);
    if (!identity.ok) return reject(identity.reason, identity.error, identity.status);
    if (!identity.credential.scopes?.includes(PROVIDER_QUOTA_SCOPE)) {
      return reject('scope_required', 'scope_required', 403);
    }

    const accounts = await ctx.runMutation(internal.providerQuota.report, {
      orgId: identity.orgId,
      userId: identity.userId,
      readings: body.readings,
    });
    if (!accounts) return reject('org_not_found', 'Organization not found', 404);

    await logger.flush();
    return c.json({ accounts });
  });

  // Agent ingest: Worker fetches the compatibility policy (it edge-caches the
  // result). Empty policy → 404 so the Worker fails closed with
  // `policy_unavailable` rather than accepting unknown client versions.
  app.get('/agent-ingest/compatibility-policy', async (c) => {
    const ctx = c.env;

    const authHeader = c.req.header('Authorization');
    const secret = process.env.AGENT_INGEST_SHARED_SECRET;
    if (!hasValidBearerSecret(authHeader, secret)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const policy = await ctx.runQuery(
      internal.collectorCompatibilityPolicy.getActivePolicyInternal,
      {},
    );
    if (!policy) {
      const logger = getRequestLogger(c.req.raw, { operation: 'agent_compatibility_policy' });
      logger.warn('convex.agent_policy_unavailable');
      await logger.flush();
      return c.json({ error: 'policy_unavailable' }, 404);
    }

    return c.json(policy);
  });
}
