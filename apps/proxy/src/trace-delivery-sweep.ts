import { DurableObject } from 'cloudflare:workers';
import * as Sentry from '@sentry/cloudflare';
import { axiomConfigFromEnv, createLogger } from '@trace-flow/logging';
import {
  DURABLE_OBJECT_IGNORED_SPANS,
  sentryRequestPrivacy,
  TRACE_FLOW_PROPAGATION_TARGETS,
} from '@trace-flow/utils/sentry-tracing';
import type { QueueMessageUnion } from '@trace-flow/types';
import { provisionalTraceDeliveryPrefix, validateNamespace } from './delivery';
import { TRACE_DELIVERY_PREFIX, sentryTracesSampleRate } from '@trace-flow/utils';
import {
  createProvisionalSweepMetrics,
  createSweepMetrics,
  SWEEP_BUDGET_MS,
  sweepProvisionalTraceDeliveries,
  sweepTraceDeliveries,
} from './delivery-sweep';
import { checkProvisionalDeliveriesAccepted } from './provisional-acceptance';

export interface TraceDeliverySweepEnv {
  REQUEST_QUEUE: Queue<QueueMessageUnion>;
  STORAGE: R2Bucket;
  USAGE_TRACKER: DurableObjectNamespace;
  TRACE_DELIVERY_NAMESPACE: string;
  AXIOM_TOKEN?: string;
  AXIOM_DATASET?: string;
  AXIOM_DOMAIN?: string;
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  CF_VERSION_METADATA?: { id: string };
}

interface SweepPosition {
  namespace: string;
  startAfter?: string;
  passStartedAt: number;
}

class TraceDeliverySweepBase extends DurableObject<TraceDeliverySweepEnv> {
  private running = false;

  private async loadPosition(storageKey: string, namespace: string, expectedPrefix: string) {
    const position = (await this.ctx.storage.get<SweepPosition>(storageKey)) ?? {
      namespace,
      passStartedAt: Date.now(),
    };
    if (
      position.namespace !== namespace ||
      !Number.isFinite(position.passStartedAt) ||
      (position.startAfter !== undefined && !position.startAfter.startsWith(expectedPrefix))
    ) {
      throw new Error(`Invalid trace delivery sweep position (${storageKey})`);
    }
    await this.ctx.storage.put(storageKey, position);
    return position;
  }

  async run(cron: string): Promise<void> {
    const logger = createLogger({
      service: 'proxy',
      runtime: 'durable-object',
      axiom: axiomConfigFromEnv(this.env),
      context: { component: 'trace-delivery-sweep' },
    });
    const context = { cron, environment: this.env.TRACE_DELIVERY_NAMESPACE };
    if (this.running) {
      logger.info('proxy.delivery_sweep_skipped', { ...context, reason: 'already_running' });
      this.ctx.waitUntil(logger.flush());
      return;
    }
    this.running = true;
    const runStartedAt = Date.now();
    const committedMetrics = createSweepMetrics(false);
    try {
      const namespace = validateNamespace(this.env.TRACE_DELIVERY_NAMESPACE);
      const committedPrefix = `${TRACE_DELIVERY_PREFIX}${namespace}-`;
      const position = await this.loadPosition('position', namespace, committedPrefix);
      committedMetrics.resumed = position.startAfter !== undefined;
      try {
        await sweepTraceDeliveries(this.env.STORAGE, this.env.REQUEST_QUEUE, logger, namespace, {
          startAfter: position.startAfter,
          metrics: committedMetrics,
          checkpoint: async (startAfter) => {
            if (startAfter === undefined) await this.ctx.storage.delete('position');
            else await this.ctx.storage.put('position', { ...position, startAfter });
          },
        });
      } finally {
        committedMetrics.passAgeMs = Date.now() - position.passStartedAt;
      }
      // The oldest envelope age covers pages scanned in this run, including a resumed run.
      logger.info('proxy.delivery_sweep_completed', { ...context, ...committedMetrics });

      const remainingBudgetMs = SWEEP_BUDGET_MS - (Date.now() - runStartedAt);
      if (remainingBudgetMs <= 0) return;

      const provisionalMetrics = createProvisionalSweepMetrics(false);
      try {
        const provisionalPrefix = provisionalTraceDeliveryPrefix(namespace);
        const provisionalPosition = await this.loadPosition(
          'provisional_position',
          namespace,
          provisionalPrefix,
        );
        provisionalMetrics.resumed = provisionalPosition.startAfter !== undefined;
        try {
          await sweepProvisionalTraceDeliveries(
            this.env.STORAGE,
            this.env.REQUEST_QUEUE,
            logger,
            namespace,
            {
              startAfter: provisionalPosition.startAfter,
              metrics: provisionalMetrics,
              checkpoint: async (startAfter) => {
                if (startAfter === undefined) await this.ctx.storage.delete('provisional_position');
                else
                  await this.ctx.storage.put('provisional_position', {
                    ...provisionalPosition,
                    startAfter,
                  });
              },
            },
            (orgId, keys) =>
              checkProvisionalDeliveriesAccepted(this.env.USAGE_TRACKER, orgId, keys),
            { budgetMs: remainingBudgetMs },
          );
        } finally {
          provisionalMetrics.passAgeMs = Date.now() - provisionalPosition.passStartedAt;
        }
        logger.info('proxy.provisional_delivery_sweep_completed', {
          ...context,
          ...provisionalMetrics,
        });
      } catch (error) {
        logger.error('proxy.provisional_delivery_sweep_failed', error, {
          ...context,
          ...provisionalMetrics,
        });
        throw error;
      }
    } catch (error) {
      if (committedMetrics.stopReason === 'error') {
        logger.error('proxy.delivery_sweep_failed', error, { ...context, ...committedMetrics });
      }
      throw error;
    } finally {
      // Keep overlapping RPCs excluded until this run's log upload settles.
      this.ctx.waitUntil(
        logger.flush().finally(() => {
          this.running = false;
        }),
      );
    }
  }
}

export const TraceDeliverySweep = Sentry.instrumentDurableObjectWithSentry(
  (env: TraceDeliverySweepEnv) => ({
    dsn: env.SENTRY_DSN,
    release: env.CF_VERSION_METADATA?.id,
    environment: env.SENTRY_ENVIRONMENT ?? 'development',
    tracesSampleRate: sentryTracesSampleRate(env.SENTRY_ENVIRONMENT ?? 'development'),
    enableRpcTracePropagation: true,
    tracePropagationTargets: TRACE_FLOW_PROPAGATION_TARGETS,
    ...sentryRequestPrivacy(),
    ignoreSpans: DURABLE_OBJECT_IGNORED_SPANS,
  }),
  TraceDeliverySweepBase,
);
