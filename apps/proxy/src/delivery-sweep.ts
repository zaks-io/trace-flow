import type { Logger } from '@trace-flow/logging';
import type { TraceDeliveryMessage } from '@trace-flow/types';
import { TRACE_DELIVERY_PREFIX } from '@trace-flow/utils';
import { OUTBOUND_CONCURRENCY, runWithConcurrency } from './concurrency';
import { isProvisionalTraceDeliveryObject, validateNamespace } from './delivery';

const LIST_PAGE_SIZE = 1_000;
const MAX_SWEEP_PAGES = 10;
const QUEUE_BATCH_SIZE = 100;
const SWEEP_MIN_AGE_MS = 5 * 60_000;
const SWEEP_BUDGET_MS = 30_000;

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
  provisionalDiscarded: number;
  provisionalDiscardFailures: number;
  latencyMs: number;
  resumed: boolean;
  hasMore: boolean;
  stopReason: 'complete' | 'page_limit' | 'time_budget' | 'error';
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
    provisionalDiscarded: 0,
    provisionalDiscardFailures: 0,
    latencyMs: 0,
    resumed,
    hasMore: true,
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
  checkProvisionalAccepted: ProvisionalAcceptanceChecker,
  now = Date.now(),
): Promise<SweepMetrics> {
  const validatedNamespace = validateNamespace(namespace);
  const prefix = `${TRACE_DELIVERY_PREFIX}${validatedNamespace}-`;
  const { metrics, checkpoint } = progress;
  let startAfter = progress.startAfter;
  const startedAt = Date.now();

  try {
    while (metrics.pages < MAX_SWEEP_PAGES) {
      if (metrics.pages > 0 && Date.now() - startedAt >= SWEEP_BUDGET_MS) {
        metrics.stopReason = 'time_budget';
        return metrics;
      }
      const page = await listTraceDeliveryPage(
        storage,
        { prefix, limit: LIST_PAGE_SIZE, startAfter, include: ['customMetadata'] },
        metrics,
      );
      metrics.pages++;
      metrics.scanned += page.objects.length;
      const lastKey = page.objects.at(-1)?.key;
      if (page.truncated && (!lastKey || (startAfter !== undefined && lastKey <= startAfter))) {
        throw new Error('Trace delivery sweep position did not advance');
      }

      const aged = page.objects.filter(
        (object) => now - object.uploaded.getTime() >= SWEEP_MIN_AGE_MS,
      );
      const pending: R2Object[] = [];
      const provisionalByOrg = new Map<string, R2Object[]>();
      const unacceptedProvisional: R2Object[] = [];

      for (const object of aged) {
        if (!isProvisionalTraceDeliveryObject(object, validatedNamespace)) {
          pending.push(object);
          continue;
        }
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
          const acceptedKeys = await checkProvisionalAccepted(
            orgId,
            objects.map((object) => object.key),
          );
          for (const object of objects) {
            if (acceptedKeys.has(object.key)) pending.push(object);
            else unacceptedProvisional.push(object);
          }
        },
      );

      for (const object of pending) {
        const ageMs = now - object.uploaded.getTime();
        metrics.oldestEnvelopeAgeMs = Math.max(metrics.oldestEnvelopeAgeMs, ageMs);
      }

      for (let offset = 0; offset < pending.length; offset += QUEUE_BATCH_SIZE) {
        const batch = pending.slice(offset, offset + QUEUE_BATCH_SIZE);
        metrics.queueBatchAttempts++;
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

      await runWithConcurrency(unacceptedProvisional, OUTBOUND_CONCURRENCY, async (object) => {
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

async function listTraceDeliveryPage(
  storage: R2Bucket,
  options: R2ListOptions,
  metrics: SweepMetrics,
) {
  for (let attempt = 0; ; attempt++) {
    metrics.listAttempts++;
    try {
      return await storage.list(options);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.endsWith('(10058)')) throw error;
      metrics.throttles++;
      if (attempt >= 3) throw error;
      const delay = 1_000 * 2 ** attempt + Math.floor(Math.random() * 250);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
