import { DurableObject } from 'cloudflare:workers';
import * as Sentry from '@sentry/cloudflare';
import { axiomConfigFromEnv, createLogger, type Logger } from '@trace-flow/logging';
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

const PROVISIONAL_RESERVED_BUDGET_MS = SWEEP_BUDGET_MS / 2;
const PREFER_PROVISIONAL_KEY = 'prefer_provisional_next';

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

  private async runCommittedPass(
    namespace: string,
    logger: Logger,
    context: { cron: string; environment: string },
    budgetMs: number,
  ): Promise<void> {
    const metrics = createSweepMetrics(false);
    try {
      const committedPrefix = `${TRACE_DELIVERY_PREFIX}${namespace}-`;
      const position = await this.loadPosition('position', namespace, committedPrefix);
      metrics.resumed = position.startAfter !== undefined;
      try {
        await sweepTraceDeliveries(
          this.env.STORAGE,
          this.env.REQUEST_QUEUE,
          logger,
          namespace,
          {
            startAfter: position.startAfter,
            metrics,
            checkpoint: async (startAfter) => {
              if (startAfter === undefined) await this.ctx.storage.delete('position');
              else await this.ctx.storage.put('position', { ...position, startAfter });
            },
          },
          Date.now(),
          budgetMs,
        );
      } finally {
        metrics.passAgeMs = Date.now() - position.passStartedAt;
      }
      // The oldest envelope age covers pages scanned in this run, including a resumed run.
      logger.info('proxy.delivery_sweep_completed', { ...context, ...metrics });
    } catch (error) {
      logger.error('proxy.delivery_sweep_failed', error, { ...context, ...metrics });
      throw error;
    }
  }

  private async runProvisionalPass(
    namespace: string,
    logger: Logger,
    context: { cron: string; environment: string },
    budgetMs: number,
  ): Promise<void> {
    const metrics = createProvisionalSweepMetrics(false);
    try {
      const provisionalPrefix = provisionalTraceDeliveryPrefix(namespace);
      const position = await this.loadPosition(
        'provisional_position',
        namespace,
        provisionalPrefix,
      );
      metrics.resumed = position.startAfter !== undefined;
      try {
        await sweepProvisionalTraceDeliveries(
          this.env.STORAGE,
          this.env.REQUEST_QUEUE,
          logger,
          namespace,
          {
            startAfter: position.startAfter,
            metrics,
            checkpoint: async (startAfter) => {
              if (startAfter === undefined) await this.ctx.storage.delete('provisional_position');
              else await this.ctx.storage.put('provisional_position', { ...position, startAfter });
            },
          },
          (orgId, keys) => checkProvisionalDeliveriesAccepted(this.env.USAGE_TRACKER, orgId, keys),
          { budgetMs },
        );
      } finally {
        metrics.passAgeMs = Date.now() - position.passStartedAt;
      }
      logger.info('proxy.provisional_delivery_sweep_completed', { ...context, ...metrics });
    } catch (error) {
      logger.error('proxy.provisional_delivery_sweep_failed', error, { ...context, ...metrics });
      throw error;
    }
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
    let namespace: string;
    try {
      namespace = validateNamespace(this.env.TRACE_DELIVERY_NAMESPACE);
    } catch (error) {
      logger.error('proxy.delivery_sweep_failed', error, {
        ...context,
        ...createSweepMetrics(false),
      });
      this.ctx.waitUntil(
        logger.flush().finally(() => {
          this.running = false;
        }),
      );
      throw error;
    }
    try {
      const preferProvisional =
        (await this.ctx.storage.get<boolean>(PREFER_PROVISIONAL_KEY)) === true;

      if (preferProvisional) {
        // The previous cron exhausted its budget on committed envelopes; run provisional recovery
        // first with a reserved budget so a sustained committed backlog cannot starve it, then
        // still advance committed recovery with the remaining budget.
        await this.ctx.storage.delete(PREFER_PROVISIONAL_KEY);
        await this.runProvisionalPass(namespace, logger, context, PROVISIONAL_RESERVED_BUDGET_MS);
        const committedBudgetMs = Math.max(1, SWEEP_BUDGET_MS - (Date.now() - runStartedAt));
        await this.runCommittedPass(namespace, logger, context, committedBudgetMs);
        return;
      }

      await this.runCommittedPass(namespace, logger, context, SWEEP_BUDGET_MS);
      const remainingBudgetMs = SWEEP_BUDGET_MS - (Date.now() - runStartedAt);
      if (remainingBudgetMs <= 0) {
        await this.ctx.storage.put(PREFER_PROVISIONAL_KEY, true);
        return;
      }
      await this.runProvisionalPass(namespace, logger, context, remainingBudgetMs);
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
