import type { Logger } from '@trace-flow/logging';
import type { TraceDeliveryMessage } from '@trace-flow/types';
import { TRACE_DELIVERY_PREFIX } from '@trace-flow/utils';
import { captureSafeException } from '@trace-flow/utils/sentry-tracing';
import { OUTBOUND_CONCURRENCY, runWithConcurrency } from './concurrency';
import { provisionalTraceDeliveryPrefix, validateNamespace } from './delivery';

const LIST_PAGE_SIZE = 1_000;
const PROVISIONAL_LIST_PAGE_SIZE = 100;
const MAX_LIST_ATTEMPTS = 4;
const MAX_SWEEP_PAGES = 10;
const MAX_PROVISIONAL_SUBREQUESTS = 600;
const QUEUE_BATCH_SIZE = 100;
const SWEEP_MIN_AGE_MS = 5 * 60_000;
export const SWEEP_BUDGET_MS = 30_000;

export interface SweepMetrics {
  pages: number;
  listAttempts: number;
  throttles: number;
  queueBatchAttempts: number;
  passAgeMs: number;
  oldestEnvelopeAgeMs: number;
  scanned: number;
  enqueued: number;
  enqueueFailures: number;
  latencyMs: number;
  resumed: boolean;
  hasMore: boolean;
  stopReason: 'complete' | 'page_limit' | 'time_budget' | 'error';
}

export interface ProvisionalSweepMetrics extends Omit<SweepMetrics, 'stopReason'> {
  provisionalDiscarded: number;
  provisionalDiscardFailures: number;
  provisionalCheckFailures: number;
  subrequests: number;
  stopReason: 'complete' | 'page_limit' | 'time_budget' | 'subrequest_budget' | 'error';
}

export type ProvisionalAcceptanceChecker = (
  orgId: string,
  keys: string[],
) => Promise<ReadonlySet<string>>;

export function createSweepMetrics(resumed: boolean): SweepMetrics {
  return {
    pages: 0,
    listAttempts: 0,
    throttles: 0,
    queueBatchAttempts: 0,
    passAgeMs: 0,
    oldestEnvelopeAgeMs: 0,
    scanned: 0,
    enqueued: 0,
    enqueueFailures: 0,
    latencyMs: 0,
    resumed,
    hasMore: true,
    stopReason: 'error',
  };
}

export function createProvisionalSweepMetrics(resumed: boolean): ProvisionalSweepMetrics {
  return {
    ...createSweepMetrics(resumed),
    provisionalDiscarded: 0,
    provisionalDiscardFailures: 0,
    provisionalCheckFailures: 0,
    subrequests: 0,
    stopReason: 'error',
  };
}

export async function sweepTraceDeliveries(
  storage: R2Bucket,
  queue: Queue<TraceDeliveryMessage>,
  logger: Logger,
  namespace: string,
  progress: {
    startAfter?: string;
    checkpoint: (startAfter: string | undefined) => Promise<void>;
    metrics: SweepMetrics;
  },
  now = Date.now(),
  budgetMs = SWEEP_BUDGET_MS,
): Promise<SweepMetrics> {
  const prefix = `${TRACE_DELIVERY_PREFIX}${validateNamespace(namespace)}-`;
  const { metrics, checkpoint } = progress;
  let startAfter = progress.startAfter;
  const startedAt = Date.now();

  try {
    while (metrics.pages < MAX_SWEEP_PAGES) {
      if (metrics.pages > 0 && Date.now() - startedAt >= budgetMs) {
        metrics.stopReason = 'time_budget';
        return metrics;
      }
      const page = await listTraceDeliveryPage(
        storage,
        { prefix, limit: LIST_PAGE_SIZE, startAfter },
        metrics,
      );
      metrics.pages++;
      metrics.scanned += page.objects.length;
      const lastKey = page.objects.at(-1)?.key;
      if (page.truncated && (!lastKey || (startAfter !== undefined && lastKey <= startAfter))) {
        throw new Error('Trace delivery sweep position did not advance');
      }

      const pending = page.objects.filter(
        (object) => now - object.uploaded.getTime() >= SWEEP_MIN_AGE_MS,
      );
      for (const object of pending) {
        const ageMs = now - object.uploaded.getTime();
        metrics.oldestEnvelopeAgeMs = Math.max(metrics.oldestEnvelopeAgeMs, ageMs);
      }

      await enqueuePendingDeliveries(queue, pending, logger, metrics);

      startAfter = page.truncated ? lastKey : undefined;
      await checkpoint(startAfter);
      metrics.hasMore = page.truncated;
      if (!page.truncated) {
        metrics.stopReason = 'complete';
        return metrics;
      }
    }
    metrics.stopReason = 'page_limit';
    return metrics;
  } finally {
    metrics.latencyMs = Date.now() - startedAt;
  }
}

export async function sweepProvisionalTraceDeliveries(
  storage: R2Bucket,
  queue: Queue<TraceDeliveryMessage>,
  logger: Logger,
  namespace: string,
  progress: {
    startAfter?: string;
    checkpoint: (startAfter: string | undefined) => Promise<void>;
    metrics: ProvisionalSweepMetrics;
  },
  checkProvisionalAccepted: ProvisionalAcceptanceChecker,
  options?: {
    now?: number;
    budgetMs?: number;
    pageSize?: number;
    maxSubrequests?: number;
  },
): Promise<ProvisionalSweepMetrics> {
  const prefix = provisionalTraceDeliveryPrefix(namespace);
  const { metrics, checkpoint } = progress;
  const now = options?.now ?? Date.now();
  const budgetMs = options?.budgetMs ?? SWEEP_BUDGET_MS;
  const pageSize = options?.pageSize ?? PROVISIONAL_LIST_PAGE_SIZE;
  const maxSubrequests = options?.maxSubrequests ?? MAX_PROVISIONAL_SUBREQUESTS;
  // Worst-case subrequests for one full page: up to 4 list attempts + 1 DO check per distinct org + queue batches + 1 delete per object.
  const worstCasePageSubrequests =
    MAX_LIST_ATTEMPTS + pageSize * 2 + Math.ceil(pageSize / QUEUE_BATCH_SIZE);
  let startAfter = progress.startAfter;
  const startedAt = Date.now();

  try {
    while (metrics.pages < MAX_SWEEP_PAGES) {
      if (metrics.pages > 0 && Date.now() - startedAt >= budgetMs) {
        metrics.stopReason = 'time_budget';
        return metrics;
      }
      if (metrics.pages > 0 && metrics.subrequests + worstCasePageSubrequests > maxSubrequests) {
        metrics.stopReason = 'subrequest_budget';
        return metrics;
      }
      const page = await listTraceDeliveryPage(
        storage,
        { prefix, limit: pageSize, startAfter, include: ['customMetadata'] },
        metrics,
        () => {
          metrics.subrequests++;
        },
      );
      metrics.pages++;
      metrics.scanned += page.objects.length;
      const lastKey = page.objects.at(-1)?.key;
      if (page.truncated && (!lastKey || (startAfter !== undefined && lastKey <= startAfter))) {
        throw new Error('Provisional trace delivery sweep position did not advance');
      }

      const aged = page.objects.filter(
        (object) => now - object.uploaded.getTime() >= SWEEP_MIN_AGE_MS,
      );
      const pending: R2Object[] = [];
      const provisionalByOrg = new Map<string, R2Object[]>();
      const unacceptedProvisional: R2Object[] = [];

      for (const object of aged) {
        const orgId = object.customMetadata?.orgId;
        if (!orgId) {
          // Fail closed when provisional metadata lacks an owning org for verification.
          unacceptedProvisional.push(object);
          continue;
        }
        const group = provisionalByOrg.get(orgId);
        if (group) group.push(object);
        else provisionalByOrg.set(orgId, [object]);
      }

      await runWithConcurrency(
        [...provisionalByOrg.entries()],
        OUTBOUND_CONCURRENCY,
        async ([orgId, objects]) => {
          metrics.subrequests++;
          try {
            const acceptedKeys = await checkProvisionalAccepted(
              orgId,
              objects.map((object) => object.key),
            );
            for (const object of objects) {
              if (acceptedKeys.has(object.key)) pending.push(object);
              else unacceptedProvisional.push(object);
            }
          } catch (error) {
            // Isolate per-org UsageTracker failures so one unhealthy organization cannot stall
            // unrelated organizations on this page or later pages. Leave this org's envelopes
            // untouched in R2 (fail closed: neither enqueued nor deleted) for the next pass.
            metrics.provisionalCheckFailures++;
            logger.error('proxy.delivery_sweep_provisional_check_failed', error, {
              orgId,
              keyCount: objects.length,
            });
            captureSafeException(error, {
              message: 'Provisional delivery acceptance check failed during sweep',
              operation: 'proxy.delivery_sweep_provisional_check',
            });
          }
        },
      );

      for (const object of pending) {
        const ageMs = now - object.uploaded.getTime();
        metrics.oldestEnvelopeAgeMs = Math.max(metrics.oldestEnvelopeAgeMs, ageMs);
      }

      await enqueuePendingDeliveries(queue, pending, logger, metrics, () => {
        metrics.subrequests++;
      });

      await runWithConcurrency(unacceptedProvisional, OUTBOUND_CONCURRENCY, async (object) => {
        metrics.subrequests++;
        try {
          await storage.delete(object.key);
          metrics.provisionalDiscarded++;
        } catch (error) {
          metrics.provisionalDiscardFailures++;
          logger.error('proxy.delivery_sweep_provisional_discard_failed', error, {
            deliveryKey: object.key,
          });
        }
      });

      startAfter = page.truncated ? lastKey : undefined;
      await checkpoint(startAfter);
      metrics.hasMore = page.truncated;
      if (!page.truncated) {
        metrics.stopReason = 'complete';
        return metrics;
      }
    }
    metrics.stopReason = 'page_limit';
    return metrics;
  } finally {
    metrics.latencyMs = Date.now() - startedAt;
  }
}

async function enqueuePendingDeliveries(
  queue: Queue<TraceDeliveryMessage>,
  pending: R2Object[],
  logger: Logger,
  metrics: Pick<SweepMetrics, 'queueBatchAttempts' | 'enqueued' | 'enqueueFailures'>,
  onSubrequest?: () => void,
): Promise<void> {
  for (let offset = 0; offset < pending.length; offset += QUEUE_BATCH_SIZE) {
    const batch = pending.slice(offset, offset + QUEUE_BATCH_SIZE);
    metrics.queueBatchAttempts++;
    onSubrequest?.();
    try {
      await queue.sendBatch(
        batch.map((object) => ({ body: { type: 'delivery', key: object.key } })),
      );
      metrics.enqueued += batch.length;
    } catch (error) {
      metrics.enqueueFailures++;
      logger.error('proxy.delivery_sweep_enqueue_failed', error, { batchSize: batch.length });
      // Retain this page's checkpoint so a failed publication cannot be skipped.
      throw error;
    }
  }
}

async function listTraceDeliveryPage(
  storage: R2Bucket,
  options: R2ListOptions,
  metrics: Pick<SweepMetrics, 'listAttempts' | 'throttles'>,
  onSubrequest?: () => void,
) {
  for (let attempt = 0; ; attempt++) {
    metrics.listAttempts++;
    onSubrequest?.();
    try {
      return await storage.list(options);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.endsWith('(10058)')) throw error;
      metrics.throttles++;
      if (attempt >= MAX_LIST_ATTEMPTS - 1) throw error;
      const delay = 1_000 * 2 ** attempt + Math.floor(Math.random() * 250);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
