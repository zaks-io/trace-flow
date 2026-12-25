import type { Context } from 'hono';
import { axiomConfigFromEnv, createWorkerLogger } from '@trace-flow/logging';
import {
  isProviderQuotaReport,
  type ProviderQuotaAccount,
  type ProviderQuotaReading,
  type ProviderQuotaReport,
  type ProviderQuotaResponse,
} from '@trace-flow/types';
import {
  BodySizeLimitError,
  PROVIDER_QUOTA_SCOPE,
  readRequestBodyWithLimit,
  type CollectorCredential,
} from '@trace-flow/utils';
import { internalTraceHeaders } from '@trace-flow/utils/sentry-tracing';
import { authenticateCollector, COLLECTOR_SECRET_HEADER } from './auth';
import type { AgentIngestEnv } from './context';

/** Eight full readings fit in well under half of this. */
const MAX_REPORT_BYTES = 32 * 1024;
const CONTROL_PLANE_TIMEOUT_MS = 15_000;

/** A Convex account row as the control plane returns it. */
interface StoredAccount {
  provider: ProviderQuotaReading['provider'];
  accountKey: string;
  accountHint: string | null;
  plan: string | null;
  windows: {
    key: string;
    label: string | null;
    lengthMinutes: number | null;
    usedPercent: number;
    resetsAt: number | null;
  }[];
  observedAt: number;
}

/**
 * `POST /v1/provider-quota`: saves this machine's quota readings and returns the user's current
 * accounts from every machine. The report is small and replaced within minutes, so it goes straight
 * to Convex with no queue. See docs/adr/0016-provider-usage-tracking.md.
 */
export async function handleProviderQuota(
  c: Context<{ Bindings: AgentIngestEnv }>,
): Promise<Response> {
  const logger = createWorkerLogger({
    service: 'agent-ingest',
    request: c.req.raw,
    axiom: axiomConfigFromEnv(c.env),
    context: { component: 'provider_quota' },
  });
  const reject = (status: 400 | 403 | 413 | 429 | 503, error: string) => {
    logger.warn('agent_ingest.provider_quota_rejected', { status, reason: error });
    return c.json({ error }, status);
  };

  try {
    const auth = await authenticateCollector(c.env, c.req.header(COLLECTOR_SECRET_HEADER), logger);
    if (!auth.ok) return c.json({ error: 'unauthorized', reason: auth.reason }, 401);
    const { credential } = auth;
    if (!credential.scopes.includes(PROVIDER_QUOTA_SCOPE)) return reject(403, 'scope_required');

    // A separate budget, so polling cannot use up the organization's transcript uploads.
    const { success } = await c.env.AGENT_INGEST_LIMITER.limit({
      key: `provider-quota:${credential.orgId}`,
    });
    if (!success) return reject(429, 'rate_limited');

    let report: unknown;
    try {
      const body = await readRequestBodyWithLimit(c.req.raw, MAX_REPORT_BYTES);
      report = JSON.parse(new TextDecoder().decode(body));
    } catch (error) {
      if (error instanceof BodySizeLimitError) return reject(413, 'payload_too_large');
      if (error instanceof SyntaxError) return reject(400, 'invalid_report');
      throw error;
    }
    if (!isProviderQuotaReport(report)) return reject(400, 'invalid_report');

    let res: Response;
    try {
      res = await sendReport(c.env, credential, report);
    } catch (error) {
      logger.error('agent_ingest.provider_quota_unreachable', error);
      return c.json({ error: 'quota_unavailable' }, 503);
    }
    // Convex holds the authoritative scopes, so it can refuse what a stale KV record allowed.
    if (res.status === 403) return reject(403, 'scope_required');
    if (!res.ok) {
      logger.error('agent_ingest.provider_quota_failed', undefined, { status: res.status });
      return c.json({ error: 'quota_unavailable' }, 503);
    }

    const { accounts } = await res.json<{ accounts: StoredAccount[] }>();
    return c.json({ accounts: accounts.map(toWireAccount) } satisfies ProviderQuotaResponse);
  } finally {
    await logger.flush();
  }
}

function sendReport(
  env: AgentIngestEnv,
  credential: CollectorCredential,
  report: ProviderQuotaReport,
): Promise<Response> {
  return fetch(`${env.CONVEX_SITE_URL}/agent-ingest/provider-quota`, {
    method: 'POST',
    headers: internalTraceHeaders({
      Authorization: `Bearer ${env.AGENT_INGEST_SHARED_SECRET}`,
      'Content-Type': 'application/json',
    }),
    body: JSON.stringify({
      orgId: credential.orgId,
      userId: credential.userId,
      collectorId: credential.collectorId,
      hashedSecret: credential.collectorCredentialId,
      readings: report.readings.map(toStoredReading),
    }),
    signal: AbortSignal.timeout(CONTROL_PLANE_TIMEOUT_MS),
  });
}

function toStoredReading(reading: ProviderQuotaReading): Omit<StoredAccount, 'observedAt'> {
  return {
    provider: reading.provider,
    accountKey: reading.account_key,
    accountHint: reading.account_hint,
    plan: reading.plan,
    windows: reading.windows.map((window) => ({
      key: window.key,
      label: window.label,
      lengthMinutes: window.length_minutes,
      usedPercent: window.used_percent,
      resetsAt: window.resets_at,
    })),
  };
}

function toWireAccount(account: StoredAccount): ProviderQuotaAccount {
  return {
    provider: account.provider,
    account_key: account.accountKey,
    account_hint: account.accountHint,
    plan: account.plan,
    observed_at: account.observedAt,
    windows: account.windows.map((window) => ({
      key: window.key,
      label: window.label,
      length_minutes: window.lengthMinutes,
      used_percent: window.usedPercent,
      resets_at: window.resetsAt,
    })),
  };
}
