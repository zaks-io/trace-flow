import { env as workerEnv } from 'cloudflare:workers';
import * as Sentry from '@sentry/cloudflare';
import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentDeliveryCoordinatorInstance } from '../agent-delivery-coordinator';
import type { AgentDeliveryCoordinatorStats } from '../agent-delivery-coordinator-contract';
import type { AgentConsumerEnv } from '../context';
import {
  publishAgentSnapshot,
  scheduleAgentSnapshot,
  scheduleAgentSnapshotContinuation,
} from '../snapshot-schedule';

const env = workerEnv as unknown as AgentConsumerEnv;
const START = Date.now() + 24 * 60 * 60_000;

function stats(
  overrides: Partial<AgentDeliveryCoordinatorStats> = {},
): AgentDeliveryCoordinatorStats {
  return {
    lastDeliverySequence: 1,
    lastSnapshotGeneration: 1,
    activeDeliveries: 0,
    dirtyDays: 1,
    incompleteDays: 0,
    dirtyDayLinks: 0,
    capturedSnapshotDays: 1,
    gatePhase: 'snapshot',
    activeSnapshotGeneration: 1,
    gateExpiresAtMs: START - 1,
    erasureStarted: false,
    databaseSizeBytes: 1,
    ...overrides,
  };
}

describe('snapshot recovery alarm', () => {
  let host: DurableObjectStub<AgentDeliveryCoordinatorInstance>;
  let send: ReturnType<typeof vi.fn>;
  let queue: Queue<{ type: 'agent-snapshot'; org_id: string }>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    host = env.AGENT_DELIVERY_COORDINATOR.get(env.AGENT_DELIVERY_COORDINATOR.newUniqueId());
    send = vi.fn(async () => undefined);
    queue = { send } as unknown as typeof queue;
  });

  afterEach(() => vi.useRealTimers());

  const withStorage = <T>(
    callback: (storage: DurableObjectStorage) => T | Promise<T>,
  ): Promise<T> => runInDurableObject(host, (_instance, state) => callback(state.storage));

  it('debounces the first dispatch and retains a wake-up after a queue send', async () => {
    await withStorage((storage) => scheduleAgentSnapshot(storage, 'org-1'));
    expect(await withStorage((storage) => storage.getAlarm())).toBe(START + 300_000);
    expect(send).not.toHaveBeenCalled();

    vi.setSystemTime(START + 60_000);
    await withStorage((storage) => scheduleAgentSnapshot(storage, 'org-1'));
    expect(await withStorage((storage) => storage.getAlarm())).toBe(START + 300_000);
    await withStorage((storage) =>
      publishAgentSnapshot(storage, queue, stats({ gatePhase: 'open' })),
    );
    await withStorage((storage) => storage.deleteAlarm());
    vi.setSystemTime(START + 299_999);
    await withStorage((storage) =>
      publishAgentSnapshot(storage, queue, stats({ gatePhase: 'open' })),
    );
    expect(send).not.toHaveBeenCalled();

    await withStorage((storage) => storage.deleteAlarm());
    vi.setSystemTime(START + 300_000);
    await withStorage((storage) =>
      publishAgentSnapshot(storage, queue, stats({ gatePhase: 'open' })),
    );
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'agent-snapshot', org_id: 'org-1' });
    expect(await withStorage((storage) => storage.getAlarm())).toBe(Date.now() + 60_000);
  });

  it('suppresses a duplicate while a claim is live, then dispatches for crash recovery', async () => {
    await withStorage((storage) => scheduleAgentSnapshotContinuation(storage, 'org-1'));
    expect(await withStorage((storage) => storage.getAlarm())).toBe(START + 5_000);
    await withStorage((storage) => storage.deleteAlarm());
    vi.setSystemTime(START + 5_000);
    await withStorage((storage) =>
      publishAgentSnapshot(storage, queue, stats({ gateExpiresAtMs: START + 300_000 })),
    );
    expect(send).not.toHaveBeenCalled();
    expect(await withStorage((storage) => storage.getAlarm())).toBe(START + 300_000);

    await withStorage((storage) => storage.deleteAlarm());
    vi.setSystemTime(START + 300_000);
    await withStorage((storage) =>
      publishAgentSnapshot(storage, queue, stats({ gateExpiresAtMs: START + 300_000 })),
    );
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'agent-snapshot', org_id: 'org-1' });
    expect(await withStorage((storage) => storage.getAlarm())).toBe(START + 360_000);

    await withStorage((storage) => storage.deleteAlarm());
    vi.setSystemTime(START + 360_000);
    await withStorage((storage) =>
      publishAgentSnapshot(storage, queue, stats({ gateExpiresAtMs: START + 300_000 })),
    );
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('clears an idle alarm without dispatching', async () => {
    await withStorage((storage) => scheduleAgentSnapshot(storage, 'org-1'));
    await withStorage((storage) => storage.deleteAlarm());
    vi.setSystemTime(START + 300_000);
    await withStorage((storage) =>
      publishAgentSnapshot(storage, queue, stats({ gatePhase: 'open', dirtyDays: 0 })),
    );
    expect(send).not.toHaveBeenCalled();
    expect(await withStorage((storage) => storage.getAlarm())).toBeNull();
  });

  it('publishes the dispatcher span context without baggage or an original delivery parent', async () => {
    await withStorage((storage) => scheduleAgentSnapshot(storage, 'org-1'));
    vi.setSystemTime(START + 300_000);
    const traceId = '1'.repeat(32);
    let dispatcherSpanId: string | undefined;
    const ctx = createExecutionContext();
    await withStorage(async (storage) => {
      const dispatcher = Sentry.withSentry(
        () => ({
          dsn: 'https://public@example.test/1',
          tracesSampleRate: 1,
          skipOpenTelemetrySetup: true,
          transport: () => ({ send: async () => ({ statusCode: 200 }), flush: async () => true }),
        }),
        {
          async fetch(_request: Request, _env: object, _ctx: ExecutionContext) {
            dispatcherSpanId = Sentry.getActiveSpan()!.spanContext().spanId;
            await publishAgentSnapshot(storage, queue, stats({ gatePhase: 'open' }));
            return new Response('ok');
          },
        },
      );
      await dispatcher.fetch(
        new Request('https://snapshot.test', {
          headers: {
            'sentry-trace': `${traceId}-${'2'.repeat(16)}-1`,
            baggage: 'customer=private',
          },
        }),
        {},
        ctx,
      );
    });
    await waitOnExecutionContext(ctx);
    expect(send).toHaveBeenCalledExactlyOnceWith({
      type: 'agent-snapshot',
      org_id: 'org-1',
      sentry_trace_context: { 'sentry-trace': `${traceId}-${dispatcherSpanId}-1` },
    });
  });
});
