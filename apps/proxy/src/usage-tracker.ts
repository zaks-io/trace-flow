import { axiomConfigFromEnv, createLogger, type TraceContext } from '@trace-flow/logging';
import type { SubscriptionKVData } from '@trace-flow/types';
import { generateTraceId, sentryTracesSampleRate } from '@trace-flow/utils';
import { DurableObject, tracing } from 'cloudflare:workers';
import * as Sentry from '@sentry/cloudflare';
import {
  captureSafeException,
  DURABLE_OBJECT_IGNORED_SPANS,
  internalTraceHeaders,
  sentryRequestPrivacy,
  TRACE_FLOW_PROPAGATION_TARGETS,
} from '@trace-flow/utils/sentry-tracing';
import { withNativeTrace } from '@trace-flow/utils/native-tracing';
import { OUTBOUND_CONCURRENCY, runWithConcurrency } from './concurrency';
import { PROVISIONAL_GC_RECHECK_MS, UsagePeriod, type UsageSnapshot } from './usage-period';

/** Above ORG_LIMITER's 300 req/min cap so per-minute alarm cleanup cannot fall behind. */
const PROVISIONAL_GC_BATCH_SIZE = 350;
const PROVISIONAL_GC_RETRY_MS = 60_000;

interface Env {
  STORAGE: R2Bucket;
  CONVEX_SITE_URL: string;
  USAGE_SYNC_SECRET: string;
  AXIOM_TOKEN?: string;
  AXIOM_DATASET?: string;
  AXIOM_DOMAIN?: string;
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  CF_VERSION_METADATA?: { id: string };
}

interface CheckRequest {
  count: number;
  subscriptionConfig: SubscriptionKVData;
  orgId: string;
  provisionalDeliveryKey?: string;
}

interface ProvisionalStatusRequest {
  orgId: string;
  keys: string[];
}

interface ProvisionalRevokeRequest {
  orgId: string;
  key: string;
}

interface UsageSyncPayload extends UsageSnapshot {
  traceContext?: TraceContext;
}

export function buildUsageSyncRequestInit(secret: string, payload: UsageSyncPayload): RequestInit {
  return {
    method: 'POST',
    headers: internalTraceHeaders({
      'Content-Type': 'application/json',
      Authorization: `Bearer ${secret}`,
    }),
    body: JSON.stringify(payload),
  };
}

export function isPermanentUsageSyncFailure(status: number): boolean {
  return status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429;
}

class UsageTrackerBase extends DurableObject<Env> {
  private period?: UsagePeriod;

  private state() {
    return (this.period ??= new UsagePeriod(this.ctx.storage));
  }

  private async scheduleSync() {
    const now = Date.now();
    let target: number | null = this.state().needsSync() ? now + 60_000 : null;
    const nextProvisionalCheck = this.state().nextProvisionalCheckAt();
    if (nextProvisionalCheck !== null) {
      const provisionalTarget = Math.max(now + 60_000, nextProvisionalCheck);
      target = target === null ? provisionalTarget : Math.min(target, provisionalTarget);
    }
    if (target === null) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > target) {
      await this.ctx.storage.setAlarm(target);
    }
  }

  private logValidationFailure(operation: string, reason: string) {
    const logger = createLogger({
      service: 'proxy',
      runtime: 'durable-object',
      axiom: axiomConfigFromEnv(this.env),
      context: { component: 'usage-tracker', operation },
    });
    logger.warn('proxy.usage_tracker_invalid_request', { reason });
    this.ctx.waitUntil(logger.flush());
  }

  async fetch(request: Request): Promise<Response> {
    return withNativeTrace(tracing, 'trace_flow.usage', async () => {
      const url = new URL(request.url);
      if (request.method !== 'POST') {
        return new Response('Not found', { status: 404 });
      }
      if (url.pathname === '/check') {
        const { count, subscriptionConfig, orgId, provisionalDeliveryKey }: CheckRequest =
          await request.json();
        const result = this.state().check(
          orgId,
          subscriptionConfig,
          count,
          Date.now(),
          provisionalDeliveryKey,
        );
        await this.scheduleSync();
        return Response.json(result);
      }
      if (url.pathname === '/provisional-status') {
        const body: unknown = await request.json();
        if (
          !body ||
          typeof body !== 'object' ||
          typeof (body as ProvisionalStatusRequest).orgId !== 'string' ||
          !(body as ProvisionalStatusRequest).orgId ||
          !Array.isArray((body as ProvisionalStatusRequest).keys) ||
          !(body as ProvisionalStatusRequest).keys.every((key) => typeof key === 'string')
        ) {
          this.logValidationFailure('provisional_status', 'invalid_provisional_status_body');
          return Response.json({ error: 'Invalid provisional status request' }, { status: 400 });
        }
        const { orgId, keys } = body as ProvisionalStatusRequest;
        const acceptedKeys = this.state().acceptedProvisionalDeliveries(orgId, keys);
        return Response.json({ acceptedKeys });
      }
      if (url.pathname === '/provisional-revoke') {
        const body: unknown = await request.json();
        if (
          !body ||
          typeof body !== 'object' ||
          typeof (body as ProvisionalRevokeRequest).orgId !== 'string' ||
          !(body as ProvisionalRevokeRequest).orgId ||
          typeof (body as ProvisionalRevokeRequest).key !== 'string' ||
          !(body as ProvisionalRevokeRequest).key
        ) {
          this.logValidationFailure('provisional_revoke', 'invalid_provisional_revoke_body');
          return Response.json({ error: 'Invalid provisional revoke request' }, { status: 400 });
        }
        const { orgId, key } = body as ProvisionalRevokeRequest;
        const revoked = this.state().revokeProvisionalDelivery(orgId, key);
        return Response.json({ revoked });
      }
      return new Response('Not found', { status: 404 });
    });
  }

  async alarm() {
    return withNativeTrace(tracing, 'trace_flow.usage_alarm', async () => {
      try {
        for (const snapshot of this.state().pending()) {
          if (!(await this.pushToConvex(snapshot))) break;
          this.state().confirm(snapshot);
        }
        await this.gcProvisionalDeliveries();
      } finally {
        await this.scheduleSync();
      }
    });
  }

  private async gcProvisionalDeliveries(): Promise<void> {
    const now = Date.now();
    const due = this.state().dueProvisionalDeliveries(now, PROVISIONAL_GC_BATCH_SIZE);
    if (due.length === 0) return;

    const deletedKeys: string[] = [];
    const rescheduled: { key: string; nextCheckAt: number }[] = [];
    let headFailures = 0;
    let firstError: unknown;

    await runWithConcurrency(due, OUTBOUND_CONCURRENCY, async (key) => {
      try {
        const existing = await this.env.STORAGE.head(key);
        if (existing === null) {
          deletedKeys.push(key);
        } else {
          // Envelope still awaits delivery or sweep recovery: retain acceptance indefinitely.
          rescheduled.push({ key, nextCheckAt: now + PROVISIONAL_GC_RECHECK_MS });
        }
      } catch (error) {
        headFailures++;
        firstError ??= error;
        rescheduled.push({ key, nextCheckAt: now + PROVISIONAL_GC_RETRY_MS });
      }
    });

    this.state().reconcileProvisionalDeliveries(deletedKeys, rescheduled);

    if (headFailures > 0) {
      const logger = createLogger({
        service: 'proxy',
        runtime: 'durable-object',
        axiom: axiomConfigFromEnv(this.env),
        context: { component: 'usage-tracker', operation: 'provisional_gc' },
      });
      logger.warn('proxy.provisional_delivery_gc_head_failed', {
        failedCount: headFailures,
        checkedCount: due.length,
      });
      captureSafeException(firstError, {
        message: 'Provisional delivery GC head check failed',
        operation: 'usage.provisional_gc',
      });
      await logger.flush();
    }
  }

  private async pushToConvex(snapshot: UsageSnapshot) {
    const traceContext: TraceContext = {
      traceId: Sentry.getActiveSpan()?.spanContext().traceId ?? generateTraceId(),
      workflowId: `usage:${snapshot.orgId}:${snapshot.periodStart}:${snapshot.periodEnd}`,
      orgId: snapshot.orgId,
    };
    const logger = createLogger({
      service: 'proxy',
      runtime: 'durable-object',
      axiom: axiomConfigFromEnv(this.env),
      context: { component: 'usage-tracker', operation: 'push_usage', ...traceContext },
    });
    try {
      const response = await fetch(
        `${this.env.CONVEX_SITE_URL}/usage/record`,
        buildUsageSyncRequestInit(this.env.USAGE_SYNC_SECRET, { ...snapshot, traceContext }),
      );
      await response.arrayBuffer();
      if (!response.ok) {
        if (isPermanentUsageSyncFailure(response.status)) {
          logger.error('proxy.usage_sync_rejected', { status: response.status });
          return true;
        }
        logger.warn('proxy.usage_sync_failed', { status: response.status });
        throw new Error(`Usage synchronization failed: ${response.status}`);
      }
      logger.info('proxy.usage_synced', {
        subscriptionUnitsUsed: snapshot.subscriptionUnitsUsed,
        addonUnitsUsed: snapshot.addonUnitsUsed,
        periodStart: snapshot.periodStart,
        periodEnd: snapshot.periodEnd,
      });
      return true;
    } catch (error) {
      captureSafeException(error, {
        message: 'Usage alarm synchronization failed',
        operation: 'usage.alarm',
      });
      // The durable minute alarm owns retries; throwing also triggers platform retries.
      return false;
    } finally {
      await logger.flush();
    }
  }
}

export const UsageTracker = Sentry.instrumentDurableObjectWithSentry(
  (env: Env) => ({
    dsn: env.SENTRY_DSN,
    release: env.CF_VERSION_METADATA?.id,
    environment: env.SENTRY_ENVIRONMENT ?? 'development',
    tracesSampleRate: sentryTracesSampleRate(env.SENTRY_ENVIRONMENT ?? 'development'),
    enableRpcTracePropagation: true,
    tracePropagationTargets: TRACE_FLOW_PROPAGATION_TARGETS,
    ...sentryRequestPrivacy(),
    ignoreSpans: DURABLE_OBJECT_IGNORED_SPANS,
  }),
  UsageTrackerBase,
);
