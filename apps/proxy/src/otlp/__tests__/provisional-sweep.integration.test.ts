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
import { provisionalTraceDeliveryPrefix } from '../../delivery';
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
  namespace?: string;
  orgId?: string;
  monthlyUnits?: number;
  addonUnits?: number;
  storageOverride?: Partial<R2Bucket>;
  queueOverride?: Partial<ProxyEnv['REQUEST_QUEUE']>;
  usageTrackerOverride?: DurableObjectNamespace;
}) {
  const namespace = options?.namespace ?? `otlp-prov-${crypto.randomUUID()}`;
  const orgId = options?.orgId ?? `org-prov-${crypto.randomUUID()}`;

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

  const sendOtlp = async (waitForBackground = true) => {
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
    if (waitForBackground) {
      await waitOnExecutionContext(ctx);
    }
    return { response, ctx };
  };

  const postOtlp = async () => (await sendOtlp(true)).response;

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
    sendOtlp,
    postOtlp,
    runScheduledSweep,
  };
}

async function requireSingleKey(prefix: string): Promise<string> {
  const { objects } = await bindings.STORAGE.list({ prefix });
  expect(objects).toHaveLength(1);
  const first = objects[0];
  if (!first) {
    throw new Error(`Expected one R2 object for prefix ${prefix}`);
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

  it('never enqueues a policy-rejected OTLP export after provisional delete failure, keeps it invisible to the committed prefix, and discards it on sweep', async () => {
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

    // Rollback safety: committed prefix used by the previous sweep never sees provisional objects.
    const committedBeforeSweep = await bindings.STORAGE.list({
      prefix: `trace-deliveries/${scenario.namespace}-`,
    });
    expect(committedBeforeSweep.objects).toHaveLength(0);

    const listedBeforeSweep = await bindings.STORAGE.list({
      prefix: provisionalTraceDeliveryPrefix(scenario.namespace),
      include: ['customMetadata'],
    });
    expect(listedBeforeSweep.objects).toHaveLength(1);
    const provisionalKey = listedBeforeSweep.objects[0]!.key;
    expect(provisionalKey).toContain(`trace-deliveries/provisional-${scenario.namespace}-`);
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
        event: 'proxy.provisional_delivery_sweep_completed',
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
    const provisionalKey = await requireSingleKey(
      provisionalTraceDeliveryPrefix(scenario.namespace),
    );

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
        event: 'proxy.provisional_delivery_sweep_completed',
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
        event: 'proxy.provisional_delivery_sweep_completed',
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

    const provisionalKey = await requireSingleKey(
      provisionalTraceDeliveryPrefix(scenario.namespace),
    );

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    await scenario.runScheduledSweep();

    expect(scenario.queueSendBatch).toHaveBeenCalledWith([
      { body: { type: 'delivery', key: provisionalKey } },
    ]);
    expect(await bindings.STORAGE.get(provisionalKey)).not.toBeNull();
    expect(loggedEvents(infoSpy)).toContainEqual(
      expect.objectContaining({
        event: 'proxy.provisional_delivery_sweep_completed',
        data: expect.objectContaining({
          scanned: 1,
          enqueued: 1,
          provisionalDiscarded: 0,
        }),
      }),
    );
  });

  it('awaits bounded-retry revocation before returning 503 when a DO response drops after commit and R2 delete fails', async () => {
    const deleteFn = vi
      .fn<(keys: string | string[]) => Promise<void>>()
      .mockRejectedValueOnce(new Error('R2 delete attempt 1'))
      .mockRejectedValueOnce(new Error('R2 delete attempt 2'))
      .mockRejectedValueOnce(new Error('R2 delete attempt 3'))
      .mockImplementation((keys) => bindings.STORAGE.delete(keys));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    let dropFirstCheckResponse = true;
    let failFirstRevoke = true;
    let revokeStarted!: () => void;
    const revokeReached = new Promise<void>((resolve) => {
      revokeStarted = resolve;
    });
    let releaseRevoke!: () => void;
    const revokeGate = new Promise<void>((resolve) => {
      releaseRevoke = resolve;
    });
    const flakyUsageTracker = {
      idFromName: (name: string) => bindings.USAGE_TRACKER.idFromName(name),
      get: (id: DurableObjectId) => {
        const realStub = bindings.USAGE_TRACKER.get(id);
        return {
          fetch: async (request: RequestInfo | URL, init?: RequestInit) => {
            const req = new Request(request, init);
            const pathname = new URL(req.url).pathname;
            if (pathname === '/provisional-revoke') {
              if (failFirstRevoke) {
                failFirstRevoke = false;
                return new Response('transient DO error', { status: 503 });
              }
              revokeStarted();
              await revokeGate;
            }
            const response = await realStub.fetch(req);
            if (pathname === '/check' && dropFirstCheckResponse) {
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

    // Gate the succeeding revoke attempt to prove the handler waits BEFORE returning 503.
    let responseSettled = false;
    const responsePromise = scenario.sendOtlp(false).finally(() => {
      responseSettled = true;
    });
    await revokeReached;
    await Promise.resolve();
    expect(responseSettled).toBe(false);
    releaseRevoke();

    const { response, ctx } = await responsePromise;

    expect(response.status).toBe(503);
    expect(scenario.queueSend).not.toHaveBeenCalled();

    const provisionalKey = await requireSingleKey(
      provisionalTraceDeliveryPrefix(scenario.namespace),
    );
    const acceptedBeforeWaitUntil = await checkProvisionalDeliveriesAccepted(
      bindings.USAGE_TRACKER,
      scenario.orgId,
      [provisionalKey],
    );
    expect(acceptedBeforeWaitUntil.size).toBe(0);
    await waitOnExecutionContext(ctx);

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    await scenario.runScheduledSweep();

    expect(scenario.queueSendBatch).not.toHaveBeenCalled();
    expect(await bindings.STORAGE.get(provisionalKey)).toBeNull();
  });

  it('attempts R2 delete and awaits bounded-retry revocation before returning 503 when R2 put times out after writing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const timeoutAfterPut = vi.fn(
      async (key: string, value: unknown, opts?: R2PutOptions): Promise<R2Object | null> => {
        await bindings.STORAGE.put(key, value as string, opts);
        throw new Error('R2 put timed out after writing');
      },
    );
    // Force all 3 request-side delete attempts to fail too, proving retryable revocation still
    // protects the sweep even when BOTH put timed out AND delete failed.
    const failingDelete = vi
      .fn<(keys: string | string[]) => Promise<void>>()
      .mockRejectedValueOnce(new Error('delete 1'))
      .mockRejectedValueOnce(new Error('delete 2'))
      .mockRejectedValueOnce(new Error('delete 3'))
      .mockImplementation((keys) => bindings.STORAGE.delete(keys));

    let failFirstRevoke = true;
    let revokeStarted!: () => void;
    const revokeReached = new Promise<void>((resolve) => {
      revokeStarted = resolve;
    });
    let releaseRevoke!: () => void;
    const revokeGate = new Promise<void>((resolve) => {
      releaseRevoke = resolve;
    });
    const flakyUsageTracker = {
      idFromName: (name: string) => bindings.USAGE_TRACKER.idFromName(name),
      get: (id: DurableObjectId) => {
        const realStub = bindings.USAGE_TRACKER.get(id);
        return {
          fetch: async (request: RequestInfo | URL, init?: RequestInit) => {
            const req = new Request(request, init);
            if (new URL(req.url).pathname === '/provisional-revoke') {
              if (failFirstRevoke) {
                failFirstRevoke = false;
                throw new Error('transient revoke failure');
              }
              revokeStarted();
              await revokeGate;
            }
            return realStub.fetch(req);
          },
        };
      },
    } as unknown as DurableObjectNamespace;

    const scenario = await setupScenario({
      monthlyUnits: 10,
      storageOverride: {
        put: timeoutAfterPut as unknown as R2Bucket['put'],
        delete: failingDelete,
      },
      usageTrackerOverride: flakyUsageTracker,
    });

    // Gate the succeeding revoke attempt to prove the handler waits BEFORE returning 503.
    let responseSettled = false;
    const responsePromise = scenario.sendOtlp(false).finally(() => {
      responseSettled = true;
    });
    await revokeReached;
    await Promise.resolve();
    expect(responseSettled).toBe(false);
    releaseRevoke();

    const { response, ctx } = await responsePromise;

    expect(response.status).toBe(503);
    expect(scenario.queueSend).not.toHaveBeenCalled();
    expect(failingDelete).toHaveBeenCalledTimes(3);

    const provisionalKey = await requireSingleKey(
      provisionalTraceDeliveryPrefix(scenario.namespace),
    );
    const accepted = await checkProvisionalDeliveriesAccepted(
      bindings.USAGE_TRACKER,
      scenario.orgId,
      [provisionalKey],
    );
    expect(accepted.size).toBe(0);
    await waitOnExecutionContext(ctx);

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    await scenario.runScheduledSweep();

    expect(scenario.queueSendBatch).not.toHaveBeenCalled();
    expect(await bindings.STORAGE.get(provisionalKey)).toBeNull();
  });

  it('falls back to a committed envelope during a rolling deploy when a pre-upgrade UsageTracker omits provisionalAccepted', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    // Simulate a previous-version UsageTracker that accepts quota without recording
    // provisional_deliveries or returning `provisionalAccepted: true`.
    const legacyUsageTracker = {
      idFromName: (name: string) => bindings.USAGE_TRACKER.idFromName(name),
      get: () => ({
        fetch: vi.fn(async () => Response.json({ allowed: true })),
      }),
    } as unknown as DurableObjectNamespace;

    const scenario = await setupScenario({
      monthlyUnits: 10,
      usageTrackerOverride: legacyUsageTracker,
      queueOverride: { send: vi.fn().mockRejectedValue(new Error('queue outage')) },
    });

    const response = await scenario.postOtlp();

    expect(response.status).toBe(200);
    expect(response.headers.get('X-Trace-Flow-Recording')).toBe('true');

    // Committed envelope must exist and the unused provisional envelope must be cleaned up.
    const committedKey = await requireSingleKey(`trace-deliveries/${scenario.namespace}-`);
    const remainingProvisional = await bindings.STORAGE.list({
      prefix: provisionalTraceDeliveryPrefix(scenario.namespace),
    });
    expect(remainingProvisional.objects).toHaveLength(0);

    // Real upgraded sweep recovers the committed envelope cleanly (never deleting it).
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    await scenario.runScheduledSweep();

    expect(scenario.queueSendBatch).toHaveBeenCalledWith([
      { body: { type: 'delivery', key: committedKey } },
    ]);
  });

  it('cleans up a timed-out fallback committed write before returning 503 so the committed sweep never enqueues it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const legacyUsageTracker = {
      idFromName: (name: string) => bindings.USAGE_TRACKER.idFromName(name),
      get: () => ({
        fetch: vi.fn(async () => Response.json({ allowed: true })),
      }),
    } as unknown as DurableObjectNamespace;

    let putCount = 0;
    const timeoutSecondPut = vi.fn(
      async (key: string, value: unknown, opts?: R2PutOptions): Promise<R2Object | null> => {
        putCount++;
        const result = await bindings.STORAGE.put(key, value as string, opts);
        if (putCount === 2) {
          // Fallback committed put actually persisted in R2 before its response timed out.
          throw new Error('fallback committed R2 put timed out after writing');
        }
        return result;
      },
    );

    let committedDeleteStarted!: () => void;
    const committedDeleteReached = new Promise<void>((resolve) => {
      committedDeleteStarted = resolve;
    });
    let releaseCommittedDelete!: () => void;
    const committedDeleteGate = new Promise<void>((resolve) => {
      releaseCommittedDelete = resolve;
    });
    const gatedDelete = vi.fn(async (keys: string | string[]) => {
      if (typeof keys === 'string' && !keys.startsWith('trace-deliveries/provisional-')) {
        committedDeleteStarted();
        await committedDeleteGate;
      }
      return bindings.STORAGE.delete(keys);
    });

    const scenario = await setupScenario({
      monthlyUnits: 10,
      usageTrackerOverride: legacyUsageTracker,
      storageOverride: {
        put: timeoutSecondPut as unknown as R2Bucket['put'],
        delete: gatedDelete,
      },
    });

    // Gate committed deletion to prove the handler awaits it BEFORE returning 503.
    let responseSettled = false;
    const responsePromise = scenario.sendOtlp(false).finally(() => {
      responseSettled = true;
    });
    await committedDeleteReached;
    await Promise.resolve();
    expect(responseSettled).toBe(false);
    releaseCommittedDelete();

    const { response, ctx } = await responsePromise;

    expect(response.status).toBe(503);
    expect(scenario.queueSend).not.toHaveBeenCalled();

    const committedObjects = await bindings.STORAGE.list({
      prefix: `trace-deliveries/${scenario.namespace}-`,
    });
    expect(committedObjects.objects).toHaveLength(0);
    await waitOnExecutionContext(ctx);

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    await scenario.runScheduledSweep();

    expect(scenario.queueSendBatch).not.toHaveBeenCalled();
  });

  it('falls back to a committed envelope when a slow R2 put outlasts the GC alarm grace window', async () => {
    const baseNow = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    let resolveSlowPut!: () => void;
    let firstPut = true;
    const slowFirstPut = vi.fn(
      async (key: string, value: unknown, opts?: R2PutOptions): Promise<R2Object | null> => {
        if (firstPut) {
          firstPut = false;
          await new Promise<void>((resolve) => {
            resolveSlowPut = resolve;
          });
        }
        return bindings.STORAGE.put(key, value as string, opts);
      },
    );

    const scenario = await setupScenario({
      monthlyUnits: 10,
      storageOverride: { put: slowFirstPut as unknown as R2Bucket['put'] },
      queueOverride: { send: vi.fn().mockRejectedValue(new Error('queue outage')) },
    });

    const pendingRequest = scenario.sendOtlp(true);
    await vi.waitFor(() => expect(slowFirstPut).toHaveBeenCalledTimes(1));

    // Wait for UsageTracker to record acceptance, then jump clock past GC min age and run alarm
    // BEFORE the first R2 put finishes (so STORAGE.head returns null and GC prunes the row).
    const usageStub = bindings.USAGE_TRACKER.get(bindings.USAGE_TRACKER.idFromName(scenario.orgId));
    const provisionalKey = slowFirstPut.mock.calls[0]![0];
    await vi.waitFor(async () => {
      const accepted = await checkProvisionalDeliveriesAccepted(
        bindings.USAGE_TRACKER,
        scenario.orgId,
        [provisionalKey],
      );
      expect(accepted.has(provisionalKey)).toBe(true);
    });

    clock.mockReturnValue(baseNow + PROVISIONAL_GC_MIN_AGE_MS + 60_000);
    expect(await runDurableObjectAlarm(usageStub)).toBe(true);
    const afterAlarm = await checkProvisionalDeliveriesAccepted(
      bindings.USAGE_TRACKER,
      scenario.orgId,
      [provisionalKey],
    );
    expect(afterAlarm.size).toBe(0);

    // Now the slow R2 put finishes. The handler must detect the elapsed window, persist a
    // committed envelope before returning 200, and delete the stale provisional envelope.
    resolveSlowPut();
    const { response } = await pendingRequest;
    expect(response.status).toBe(200);
    expect(response.headers.get('X-Trace-Flow-Recording')).toBe('true');

    const committedKey = await requireSingleKey(`trace-deliveries/${scenario.namespace}-`);
    expect(await bindings.STORAGE.get(provisionalKey)).toBeNull();

    // Advance past the 5-minute sweep threshold relative to the committed write and recover it.
    clock.mockReturnValue(baseNow + PROVISIONAL_GC_MIN_AGE_MS + 660_000);
    await scenario.runScheduledSweep();

    expect(scenario.queueSendBatch).toHaveBeenCalledWith([
      { body: { type: 'delivery', key: committedKey } },
    ]);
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

    const provisionalKey = await requireSingleKey(
      provisionalTraceDeliveryPrefix(scenario.namespace),
    );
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

  it('isolates an unavailable org UsageTracker during sweep so unrelated orgs and committed envelopes still recover', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const namespace = `otlp-prov-${crypto.randomUUID()}`;
    const brokenOrgId = `org-broken-${crypto.randomUUID()}`;
    const healthyOrgId = `org-healthy-${crypto.randomUUID()}`;

    const brokenScenario = await setupScenario({
      namespace,
      orgId: brokenOrgId,
      monthlyUnits: 10,
      queueOverride: { send: vi.fn().mockRejectedValue(new Error('queue outage')) },
    });
    expect((await brokenScenario.postOtlp()).status).toBe(200);
    const brokenKey = await requireSingleKey(provisionalTraceDeliveryPrefix(namespace));

    // Clear auth cache so the second org authorizes under healthyOrgId in the same namespace.
    await _clearAll();
    _clearUsageCache();
    const healthyScenario = await setupScenario({
      namespace,
      orgId: healthyOrgId,
      monthlyUnits: 10,
      queueOverride: { send: vi.fn().mockRejectedValue(new Error('queue outage')) },
    });
    expect((await healthyScenario.postOtlp()).status).toBe(200);
    const allProvisional = (
      await bindings.STORAGE.list({ prefix: provisionalTraceDeliveryPrefix(namespace) })
    ).objects.map((o) => o.key);
    const healthyKey = allProvisional.find((key) => key !== brokenKey)!;

    const committedKey = `trace-deliveries/${namespace}-committed-1`;
    await bindings.STORAGE.put(committedKey, JSON.stringify({ version: 1 }));

    const brokenOrgIdObj = bindings.USAGE_TRACKER.idFromName(brokenOrgId);
    const partiallyBrokenUsageTracker = {
      idFromName: (name: string) => bindings.USAGE_TRACKER.idFromName(name),
      get: (id: DurableObjectId) => {
        if (id.toString() === brokenOrgIdObj.toString()) {
          return {
            fetch: vi.fn().mockRejectedValue(new Error('Org A UsageTracker unavailable')),
          };
        }
        return bindings.USAGE_TRACKER.get(id);
      },
    } as unknown as DurableObjectNamespace;
    await healthyScenario.configureSweep({ USAGE_TRACKER: partiallyBrokenUsageTracker });

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    await healthyScenario.runScheduledSweep();

    const enqueuedKeys = healthyScenario.queueSendBatch.mock.calls.flatMap(([batch]) =>
      batch.map((item) => item.body.key),
    );
    // Committed envelope AND healthy org's accepted provisional envelope both recover immediately.
    expect(enqueuedKeys).toContain(committedKey);
    expect(enqueuedKeys).toContain(healthyKey);
    // Failing org's provisional envelope is neither enqueued nor deleted.
    expect(enqueuedKeys).not.toContain(brokenKey);
    expect(await bindings.STORAGE.get(brokenKey)).not.toBeNull();
    expect(loggedEvents(errorSpy)).toContainEqual(
      expect.objectContaining({
        event: 'proxy.delivery_sweep_provisional_check_failed',
        data: expect.objectContaining({ orgId: brokenOrgId, keyCount: 1 }),
      }),
    );
    expect(loggedEvents(infoSpy)).toContainEqual(
      expect.objectContaining({
        event: 'proxy.provisional_delivery_sweep_completed',
        data: expect.objectContaining({
          enqueued: 1,
          provisionalCheckFailures: 1,
          stopReason: 'complete',
        }),
      }),
    );

    // Once brokenOrgId's UsageTracker heals, the next sweep recovers brokenKey cleanly.
    healthyScenario.queueSendBatch.mockClear();
    await healthyScenario.configureSweep({ USAGE_TRACKER: bindings.USAGE_TRACKER });
    await healthyScenario.runScheduledSweep();

    const retryKeys = healthyScenario.queueSendBatch.mock.calls.flatMap(([batch]) =>
      batch.map((item) => item.body.key),
    );
    expect(retryKeys).toContain(brokenKey);
  });

  it('discards provisional envelopes that lack an owning orgId without enqueueing', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const scenario = await setupScenario();
    const orphanKey = `${provisionalTraceDeliveryPrefix(scenario.namespace)}missing-org`;
    await bindings.STORAGE.put(orphanKey, JSON.stringify({ version: 1 }), {
      customMetadata: { provisional: '1' },
    });

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    await scenario.runScheduledSweep();

    expect(scenario.queueSendBatch).not.toHaveBeenCalled();
    expect(await bindings.STORAGE.get(orphanKey)).toBeNull();
    expect(loggedEvents(infoSpy)).toContainEqual(
      expect.objectContaining({
        event: 'proxy.provisional_delivery_sweep_completed',
        data: expect.objectContaining({
          enqueued: 0,
          provisionalDiscarded: 1,
        }),
      }),
    );
  });

  it('alternates priority to provisional recovery after a committed pass exhausts the 30s budget', async () => {
    const baseNow = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});

    const scenario = await setupScenario({
      monthlyUnits: 10,
      queueOverride: { send: vi.fn().mockRejectedValue(new Error('queue outage')) },
    });

    // Create one accepted provisional OTLP envelope awaiting recovery.
    expect((await scenario.postOtlp()).status).toBe(200);
    const provisionalKey = await requireSingleKey(
      provisionalTraceDeliveryPrefix(scenario.namespace),
    );

    // Also place committed envelopes and simulate every committed page taking 31s.
    const committedKey1 = `trace-deliveries/${scenario.namespace}-a`;
    const committedKey2 = `trace-deliveries/${scenario.namespace}-b`;
    await bindings.STORAGE.put(committedKey1, JSON.stringify({ version: 1 }));
    await bindings.STORAGE.put(committedKey2, JSON.stringify({ version: 1 }));

    const agedNow = baseNow + 600_000;
    clock.mockReturnValue(agedNow);
    let elapsed = 0;
    const sendBatch = vi.fn(async (messages: MessageSendRequest<TraceDeliveryMessage>[]) => {
      const result = await bindings.REQUEST_QUEUE.sendBatch(messages);
      if (messages.some((m) => m.body.key.startsWith(`trace-deliveries/${scenario.namespace}-`))) {
        elapsed += 31_000;
        clock.mockReturnValue(agedNow + elapsed);
      }
      return result;
    });
    const list = vi.fn((options: R2ListOptions) =>
      bindings.STORAGE.list(
        options.prefix === `trace-deliveries/${scenario.namespace}-`
          ? { ...options, limit: 1 }
          : options,
      ),
    );
    await scenario.configureSweep({
      STORAGE: {
        ...bindings.STORAGE,
        list,
        delete: (keys: string | string[]) => bindings.STORAGE.delete(keys),
      } as unknown as R2Bucket,
      REQUEST_QUEUE: {
        send: scenario.queueSend,
        sendBatch,
      } as unknown as ProxyEnv['REQUEST_QUEUE'],
    });

    // Run 1: committed pass consumes 31s (time_budget) and defers provisional to next run.
    await scenario.runScheduledSweep();
    const run1Keys = sendBatch.mock.calls.flatMap(([batch]) => batch.map((m) => m.body.key));
    expect(run1Keys).toEqual([committedKey1]);

    // Run 2: provisional pass runs FIRST with reserved budget so it is never starved,
    // and committed recovery still advances on the same cron.
    sendBatch.mockClear();
    await scenario.runScheduledSweep();
    const run2Keys = sendBatch.mock.calls.flatMap(([batch]) => batch.map((m) => m.body.key));
    expect(run2Keys).toEqual([provisionalKey, committedKey2]);
  });
});
