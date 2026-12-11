import {
  createExecutionContext,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TraceDeliveryMessage } from '@trace-flow/types';
import worker, { app } from '../../index';
import type { ProxyEnv } from '../../context';
import { _clearAll } from '../../cache';
import { _clearUsageCache } from '../../usage';
import { checkProvisionalDeliveriesAccepted } from '../../provisional-acceptance';
import { PROVISIONAL_GC_MIN_AGE_MS, PROVISIONAL_GC_RECHECK_MS } from '../../usage-period';
import { API_KEY, otlpBody } from './durableFixtures';

const bindings = env as unknown as ProxyEnv;

function loggedEvents(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls.flatMap(([value]) => {
    try {
      return [JSON.parse(String(value)) as { event: string; data?: Record<string, unknown> }];
    } catch {
      return [];
    }
  });
}

async function setupScenario(options?: {
  monthlyUnits?: number;
  addonUnits?: number;
  storageOverride?: Partial<R2Bucket>;
  queueOverride?: Partial<ProxyEnv['REQUEST_QUEUE']>;
  usageTrackerOverride?: DurableObjectNamespace;
}) {
  const namespace = `otlp-prov-${crypto.randomUUID()}`;
  const orgId = `org-prov-${crypto.randomUUID()}`;

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/worker/authorize-api-key')) {
        return Response.json({
          authorized: true,
          expiresAt: Date.now() + 60_000,
          createdAt: 1,
          orgId,
        });
      }
      if (url.endsWith('/usage/record')) {
        return new Response(null, { status: 200 });
      }
      throw new Error(`Unexpected fetch in provisional sweep test: ${url}`);
    }),
  );

  const storage: R2Bucket = {
    put: (key: string, value: unknown, opts?: R2PutOptions) =>
      bindings.STORAGE.put(key, value as string, opts),
    get: (key: string) => bindings.STORAGE.get(key),
    head: (key: string) => bindings.STORAGE.head(key),
    delete: (keys: string | string[]) => bindings.STORAGE.delete(keys),
    list: (opts?: R2ListOptions) => bindings.STORAGE.list(opts),
    ...options?.storageOverride,
  } as unknown as R2Bucket;

  const queueSend = vi.fn().mockResolvedValue(undefined);
  const queueSendBatch = vi.fn((messages: MessageSendRequest<TraceDeliveryMessage>[]) =>
    bindings.REQUEST_QUEUE.sendBatch(messages),
  );
  const requestQueue = {
    send: queueSend,
    sendBatch: queueSendBatch,
    ...options?.queueOverride,
  } as unknown as ProxyEnv['REQUEST_QUEUE'];

  const usageTracker = options?.usageTrackerOverride ?? bindings.USAGE_TRACKER;

  const requestEnv: ProxyEnv = {
    ...bindings,
    AXIOM_TOKEN: undefined,
    SENTRY_DSN: '',
    TRACE_DELIVERY_NAMESPACE: namespace,
    STORAGE: storage,
    REQUEST_QUEUE: requestQueue,
    USAGE_TRACKER: usageTracker,
    API_KEYS: {
      get: vi.fn(async (key: string) => {
        if (key === `sub:${orgId}`) {
          return JSON.stringify({
            tier: 'pro',
            status: 'active',
            monthlyUnits: options?.monthlyUnits ?? 10,
            addonUnits: options?.addonUnits ?? 0,
            currentPeriodStart: Date.now() - 60_000,
            currentPeriodEnd: Date.now() + 86_400_000,
          });
        }
        return null;
      }),
    } as unknown as KVNamespace,
    ORG_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
    IP_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
  };

  const sweepStub = bindings.TRACE_DELIVERY_SWEEP.get(
    bindings.TRACE_DELIVERY_SWEEP.idFromName(namespace),
  );
  const configureSweep = async (overrides: Partial<ProxyEnv> = {}) => {
    await runInDurableObject(sweepStub, (instance) => {
      (instance as unknown as { env: ProxyEnv }).env = {
        ...bindings,
        AXIOM_TOKEN: undefined,
        SENTRY_DSN: undefined,
        TRACE_DELIVERY_NAMESPACE: namespace,
        STORAGE: storage,
        REQUEST_QUEUE: requestQueue,
        USAGE_TRACKER: bindings.USAGE_TRACKER,
        ...overrides,
      };
    });
  };
  await configureSweep();

  const postOtlp = async () => {
    const ctx = createExecutionContext();
    const response = await app.request(
      '/v1/traces',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Trace-Flow-Api-Key': API_KEY,
        },
        body: JSON.stringify(otlpBody()),
      },
      requestEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
  };

  const runScheduledSweep = async () => {
    const ctx = createExecutionContext();
    await worker.scheduled(
      { cron: '*/5 * * * *', scheduledTime: Date.now(), noRetry() {} },
      requestEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
  };

  return {
    namespace,
    orgId,
    requestEnv,
    sweepStub,
    configureSweep,
    queueSend,
    queueSendBatch,
    postOtlp,
    runScheduledSweep,
  };
}

async function requireSingleProvisionalKey(namespace: string): Promise<string> {
  const { objects } = await bindings.STORAGE.list({ prefix: `trace-deliveries/${namespace}-` });
  expect(objects).toHaveLength(1);
  const first = objects[0];
  if (!first) {
    throw new Error(`Expected one provisional object for namespace ${namespace}`);
  }
  return first.key;
}

describe('OTLP provisional delivery sweep and durability in workerd', () => {
  beforeEach(async () => {
    await _clearAll();
    _clearUsageCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('never enqueues a policy-rejected OTLP export after provisional delete failure and discards it on sweep', async () => {
    const deleteFn = vi
      .fn<(keys: string | string[]) => Promise<void>>()
      .mockRejectedValueOnce(new Error('R2 delete unavailable'))
      .mockImplementation((keys) => bindings.STORAGE.delete(keys));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

    const scenario = await setupScenario({
      monthlyUnits: 0,
      addonUnits: 0,
      storageOverride: { delete: deleteFn },
    });

    const response = await scenario.postOtlp();

    expect(response.status).toBe(200);
    expect(response.headers.get('X-Trace-Flow-Recording')).toBe('false');
    expect(await response.json()).toMatchObject({ partialSuccess: { rejectedSpans: 1 } });
    expect(scenario.queueSend).not.toHaveBeenCalled();
    expect(deleteFn).toHaveBeenCalledTimes(1);
    expect(loggedEvents(errorSpy)).toContainEqual(
      expect.objectContaining({ event: 'otlp.provisional_delivery_discard_failed' }),
    );

    const listedBeforeSweep = await bindings.STORAGE.list({
      prefix: `trace-deliveries/${scenario.namespace}-`,
      include: ['customMetadata'],
    });
    expect(listedBeforeSweep.objects).toHaveLength(1);
    const provisionalKey = listedBeforeSweep.objects[0]!.key;
    expect(provisionalKey).toContain(`trace-deliveries/${scenario.namespace}-provisional-`);
    expect(listedBeforeSweep.objects[0]!.customMetadata).toEqual({
      provisional: '1',
      orgId: scenario.orgId,
    });

    // Advance past the 5-minute sweep eligibility threshold and run the real scheduled sweep.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    await scenario.runScheduledSweep();

    expect(scenario.queueSendBatch).not.toHaveBeenCalled();
    expect(await bindings.STORAGE.get(provisionalKey)).toBeNull();
    expect(loggedEvents(infoSpy)).toContainEqual(
      expect.objectContaining({
        event: 'proxy.delivery_sweep_completed',
        data: expect.objectContaining({
          scanned: 1,
          enqueued: 0,
          provisionalDiscarded: 1,
          provisionalDiscardFailures: 0,
        }),
      }),
    );
  });

  it('keeps a rejected provisional export un-enqueued even when sweep deletion also fails, then cleans it up on retry', async () => {
    const deleteFn = vi
      .fn<(keys: string | string[]) => Promise<void>>()
      .mockRejectedValueOnce(new Error('R2 delete failed on request'))
      .mockRejectedValueOnce(new Error('R2 delete failed on first sweep'))
      .mockImplementation((keys) => bindings.STORAGE.delete(keys));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

    const scenario = await setupScenario({
      monthlyUnits: 0,
      addonUnits: 0,
      storageOverride: { delete: deleteFn },
    });

    await scenario.postOtlp();
    const provisionalKey = await requireSingleProvisionalKey(scenario.namespace);

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    await scenario.runScheduledSweep();

    expect(scenario.queueSendBatch).not.toHaveBeenCalled();
    expect(await bindings.STORAGE.get(provisionalKey)).not.toBeNull();
    expect(loggedEvents(errorSpy)).toContainEqual(
      expect.objectContaining({
        event: 'proxy.delivery_sweep_provisional_discard_failed',
        data: expect.objectContaining({ deliveryKey: provisionalKey }),
      }),
    );
    expect(loggedEvents(infoSpy)).toContainEqual(
      expect.objectContaining({
        event: 'proxy.delivery_sweep_completed',
        data: expect.objectContaining({
          enqueued: 0,
          provisionalDiscarded: 0,
          provisionalDiscardFailures: 1,
        }),
      }),
    );

    await scenario.runScheduledSweep();

    expect(scenario.queueSendBatch).not.toHaveBeenCalled();
    expect(await bindings.STORAGE.get(provisionalKey)).toBeNull();
    expect(loggedEvents(infoSpy)).toContainEqual(
      expect.objectContaining({
        event: 'proxy.delivery_sweep_completed',
        data: expect.objectContaining({
          enqueued: 0,
          provisionalDiscarded: 1,
          provisionalDiscardFailures: 0,
        }),
      }),
    );
  });

  it('still recovers an accepted provisional OTLP export when immediate queue publication fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

    const scenario = await setupScenario({
      monthlyUnits: 10,
      queueOverride: {
        send: vi.fn().mockRejectedValue(new Error('queue unavailable')),
      },
    });

    const response = await scenario.postOtlp();

    expect(response.status).toBe(200);
    expect(response.headers.get('X-Trace-Flow-Recording')).toBe('true');
    expect(loggedEvents(errorSpy)).toContainEqual(
      expect.objectContaining({ event: 'otlp.enqueue_failed' }),
    );

    const listed = await bindings.STORAGE.list({
      prefix: `trace-deliveries/${scenario.namespace}-`,
    });
    expect(listed.objects).toHaveLength(1);
    const provisionalKey = listed.objects[0]!.key;

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    await scenario.runScheduledSweep();

    expect(scenario.queueSendBatch).toHaveBeenCalledWith([
      { body: { type: 'delivery', key: provisionalKey } },
    ]);
    expect(await bindings.STORAGE.get(provisionalKey)).not.toBeNull();
    expect(loggedEvents(infoSpy)).toContainEqual(
      expect.objectContaining({
        event: 'proxy.delivery_sweep_completed',
        data: expect.objectContaining({
          scanned: 1,
          enqueued: 1,
          provisionalDiscarded: 0,
        }),
      }),
    );
  });

  it('revokes acceptance and prevents sweep when a DO response drops after commit and R2 delete fails', async () => {
    const deleteFn = vi
      .fn<(keys: string | string[]) => Promise<void>>()
      .mockRejectedValueOnce(new Error('R2 delete unavailable'))
      .mockImplementation((keys) => bindings.STORAGE.delete(keys));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    let dropFirstCheckResponse = true;
    const flakyUsageTracker = {
      idFromName: (name: string) => bindings.USAGE_TRACKER.idFromName(name),
      get: (id: DurableObjectId) => {
        const realStub = bindings.USAGE_TRACKER.get(id);
        return {
          fetch: async (request: RequestInfo | URL, init?: RequestInit) => {
            const req = new Request(request, init);
            const response = await realStub.fetch(req);
            if (new URL(req.url).pathname === '/check' && dropFirstCheckResponse) {
              dropFirstCheckResponse = false;
              await response.arrayBuffer();
              throw new Error('simulated RPC response drop after commit');
            }
            return response;
          },
        };
      },
    } as unknown as DurableObjectNamespace;

    const scenario = await setupScenario({
      monthlyUnits: 10,
      storageOverride: { delete: deleteFn },
      usageTrackerOverride: flakyUsageTracker,
    });

    const response = await scenario.postOtlp();

    expect(response.status).toBe(503);
    expect(scenario.queueSend).not.toHaveBeenCalled();

    const listed = await bindings.STORAGE.list({
      prefix: `trace-deliveries/${scenario.namespace}-`,
    });
    expect(listed.objects).toHaveLength(1);
    const provisionalKey = listed.objects[0]!.key;

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    await scenario.runScheduledSweep();

    expect(scenario.queueSendBatch).not.toHaveBeenCalled();
    expect(await bindings.STORAGE.get(provisionalKey)).toBeNull();
  });

  it('revokes acceptance and prevents sweep when R2 put times out after writing the envelope', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const timeoutAfterPut = vi.fn(
      async (key: string, value: unknown, opts?: R2PutOptions): Promise<R2Object | null> => {
        await bindings.STORAGE.put(key, value as string, opts);
        throw new Error('R2 put timed out after writing');
      },
    );

    const scenario = await setupScenario({
      monthlyUnits: 10,
      storageOverride: { put: timeoutAfterPut as unknown as R2Bucket['put'] },
    });

    const response = await scenario.postOtlp();

    expect(response.status).toBe(503);
    expect(scenario.queueSend).not.toHaveBeenCalled();

    const listed = await bindings.STORAGE.list({
      prefix: `trace-deliveries/${scenario.namespace}-`,
    });
    expect(listed.objects).toHaveLength(1);
    const provisionalKey = listed.objects[0]!.key;

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    await scenario.runScheduledSweep();

    expect(scenario.queueSendBatch).not.toHaveBeenCalled();
    expect(await bindings.STORAGE.get(provisionalKey)).toBeNull();
  });

  it('retains accepted provisional records while the R2 envelope exists and cleans them up once consumed', async () => {
    const baseNow = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    const scenario = await setupScenario({
      monthlyUnits: 10,
      queueOverride: { send: vi.fn().mockRejectedValue(new Error('queue outage')) },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});

    const response = await scenario.postOtlp();
    expect(response.status).toBe(200);

    const provisionalKey = await requireSingleProvisionalKey(scenario.namespace);
    const usageStub = bindings.USAGE_TRACKER.get(bindings.USAGE_TRACKER.idFromName(scenario.orgId));

    // Advance past the initial GC grace period while the envelope STILL sits in R2 awaiting recovery.
    clock.mockReturnValue(baseNow + PROVISIONAL_GC_MIN_AGE_MS + 60_000);
    expect(await runDurableObjectAlarm(usageStub)).toBe(true);

    // Acceptance must survive because the R2 object is still pending recovery.
    const stillAccepted = await checkProvisionalDeliveriesAccepted(
      bindings.USAGE_TRACKER,
      scenario.orgId,
      [provisionalKey],
    );
    expect(stillAccepted.has(provisionalKey)).toBe(true);

    // Simulate proxy-consumer finishing handoff and deleting the R2 envelope.
    await bindings.STORAGE.delete(provisionalKey);

    // Advance past the recheck window and run the alarm: acceptance record should now be pruned.
    clock.mockReturnValue(
      baseNow + PROVISIONAL_GC_MIN_AGE_MS + PROVISIONAL_GC_RECHECK_MS + 120_000,
    );
    expect(await runDurableObjectAlarm(usageStub)).toBe(true);

    const afterConsume = await checkProvisionalDeliveriesAccepted(
      bindings.USAGE_TRACKER,
      scenario.orgId,
      [provisionalKey],
    );
    expect(afterConsume.size).toBe(0);
    expect(await runDurableObjectAlarm(usageStub)).toBe(false);
  });

  it('fails closed without deleting or enqueueing when UsageTracker is unreachable during sweep', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const scenario = await setupScenario({
      monthlyUnits: 10,
      queueOverride: { send: vi.fn().mockRejectedValue(new Error('queue outage')) },
    });

    await scenario.postOtlp();
    const provisionalKey = await requireSingleProvisionalKey(scenario.namespace);

    const brokenUsageTracker = {
      idFromName: () => 'broken-id',
      get: () => ({
        fetch: vi.fn().mockRejectedValue(new Error('UsageTracker unavailable')),
      }),
    } as unknown as DurableObjectNamespace;
    await scenario.configureSweep({ USAGE_TRACKER: brokenUsageTracker });

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    await expect(scenario.runScheduledSweep()).rejects.toThrow('UsageTracker unavailable');

    expect(scenario.queueSendBatch).not.toHaveBeenCalled();
    expect(await bindings.STORAGE.get(provisionalKey)).not.toBeNull();

    // Once UsageTracker recovers, the next sweep enqueues the accepted provisional export cleanly.
    await scenario.configureSweep({ USAGE_TRACKER: bindings.USAGE_TRACKER });
    await scenario.runScheduledSweep();

    expect(scenario.queueSendBatch).toHaveBeenCalledWith([
      { body: { type: 'delivery', key: provisionalKey } },
    ]);
  });

  it('discards provisional envelopes that lack an owning orgId without enqueueing', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const scenario = await setupScenario();
    const orphanKey = `trace-deliveries/${scenario.namespace}-provisional-missing-org`;
    await bindings.STORAGE.put(orphanKey, JSON.stringify({ version: 1 }), {
      customMetadata: { provisional: '1' },
    });

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    await scenario.runScheduledSweep();

    expect(scenario.queueSendBatch).not.toHaveBeenCalled();
    expect(await bindings.STORAGE.get(orphanKey)).toBeNull();
    expect(loggedEvents(infoSpy)).toContainEqual(
      expect.objectContaining({
        event: 'proxy.delivery_sweep_completed',
        data: expect.objectContaining({
          enqueued: 0,
          provisionalDiscarded: 1,
        }),
      }),
    );
  });
});
