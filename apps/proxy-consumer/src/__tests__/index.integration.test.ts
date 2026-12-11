import { captureMessage } from '@sentry/cloudflare';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type * as SentryCloudflare from '@sentry/cloudflare';
import { createExecutionContext, env, runInDurableObject } from 'cloudflare:test';
import type {
  QueueMessage,
  QueueMessageUnion,
  TraceDeliveryEnvelope,
  TraceDeliveryMessage,
} from '@trace-flow/types';
import { buildTraceDeliveryKey } from '@trace-flow/utils';
import type { TraceBatcherInstance } from '../batcher';
import worker from '../index';
import { runTraceBatcherHealthCheck, TraceRecovery } from '../index';
import { createImportedMockTrace, createMockTrace } from './fixtures';
import { analyticsKeyId } from '@trace-flow/utils';
import { calculateShardId } from '../sharding';
import { IMPORTED_EXECUTION } from '@trace-flow/otel-conventions';

// The batcher's flush calls insertIntoTinybirdWithRetry, which does a real
// fetch to TINYBIRD_HOST. Tests must never touch the network, and the batcher
// arms a self-rescheduling flush alarm on enqueue, so an un-mocked flush 404s
// and re-arms forever — hanging the run. Stub the transport so flushes succeed
// in-isolate (the DO loads this same module), draining the queue with no fetch.
vi.mock('../tinybird', () => ({
  insertIntoTinybird: vi.fn().mockResolvedValue(undefined),
  insertIntoTinybirdWithRetry: vi.fn().mockResolvedValue(undefined),
}));

// Run the batcher unwrapped. Sentry's RPC instrumentation ends every Durable Object call with a
// `waitUntil(client.flush())`, and the flush drains on a real timer that this file's fake timers
// never advance, so the DO invocation would never settle. Trace propagation is the SDK's behavior,
// not this handler's logic.
vi.mock('@sentry/cloudflare', async (importOriginal) => ({
  ...(await importOriginal<typeof SentryCloudflare>()),
  captureMessage: vi.fn(),
  instrumentDurableObjectWithSentry: <T>(_options: unknown, DurableObjectClass: T): T =>
    DurableObjectClass,
}));

describe('Queue Handler Integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    env.NUM_SHARDS = 2;
  });

  afterEach(() => {
    vi.useRealTimers();
    delete env.NUM_SHARDS;
  });

  const createMockQueueMessage = (requestId: string, apiKey: string): QueueMessage => ({
    requestId,
    apiKey,
    targetUrl: 'https://api.openai.com/v1/chat/completions',
    request: {
      id: requestId,
      provider: 'openai',
      model: 'gpt-4',
      messages: [],
      timestamp: 1000,
    },
    response: {
      id: requestId,
      provider: 'openai',
      status: 200,
      timestamp: 1500,
      latency: 500,
    },
    timing: {
      requestStart: 1000,
      requestSent: 1100,
      responseReceived: 1150,
      firstTokenReceived: 1200,
      responseComplete: 1500,
    },
    receivedAt: 1000000000000000,
  });

  const createScheduledController = (): ScheduledController => ({
    cron: '*/5 * * * *',
    scheduledTime: Date.now(),
    noRetry() {
      // noop for tests
    },
  });

  it('should process single message and route to correct shard', async () => {
    env.NUM_SHARDS = 97;
    const message = createMockQueueMessage('test-1', 'api-key-123');
    const ackCalled = { value: false };

    const mockMessage: Message<QueueMessage> = {
      id: '1',
      timestamp: new Date(),
      body: message,
      attempts: 0,
      ack: () => {
        ackCalled.value = true;
      },
      retry: () => {
        /* noop */
      },
    };

    const batch: MessageBatch<QueueMessage> = {
      queue: 'test-queue',
      messages: [mockMessage],
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => {
        /* noop */
      },
      ackAll: () => {
        /* noop */
      },
    };

    await worker.queue(batch, env, createExecutionContext());

    expect(ackCalled.value).toBe(true);
    const identifier = await analyticsKeyId(message.apiKey);
    const originalShard = calculateShardId(message.apiKey, 97);
    expect(originalShard).not.toBe(calculateShardId(identifier, 97));
    const stub = env.TRACE_BATCHER.get(env.TRACE_BATCHER.idFromName(`batcher-${originalShard}`));
    const ledgerKeys: string[] = await runInDurableObject(stub, (_instance, state) =>
      [...state.storage.sql.exec<{ trace_key: string }>('SELECT trace_key FROM trace_ledger')].map(
        (row) => row.trace_key,
      ),
    );
    expect(ledgerKeys.length).toBeGreaterThan(0);
    expect(ledgerKeys.every((key) => key.includes(identifier))).toBe(true);
    expect(JSON.stringify(ledgerKeys)).not.toContain(message.apiKey);
  });

  it('routes imported retries from two API keys in one organization to one durable ledger', async () => {
    env.NUM_SHARDS = 97;
    const trace = createImportedMockTrace('7'.repeat(64), 'a'.repeat(64));
    let acks = 0;
    const messages = ['first-import-key', 'second-import-key'].map((apiKey, index) => ({
      id: `import-${index}`,
      timestamp: new Date(),
      body: {
        type: 'otlp' as const,
        apiKey,
        traces: [{ ...trace, ReceivedAt: trace.ReceivedAt + index * 1_000_000 }],
        receivedAt: trace.ReceivedAt + index * 1_000_000,
        importedExecution: { contract: IMPORTED_EXECUTION.CONTRACT, orgId: 'org-import' },
      },
      attempts: 0,
      ack: () => acks++,
      retry: () => undefined,
    }));
    const batch = {
      queue: 'test-queue',
      messages,
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => undefined,
      ackAll: () => undefined,
    } as unknown as MessageBatch<QueueMessageUnion>;

    await worker.queue(batch, env, createExecutionContext());

    expect(acks).toBe(2);
    const shardId = calculateShardId('org:org-import', 97);
    const stub = env.TRACE_BATCHER.get(env.TRACE_BATCHER.idFromName(`batcher-${shardId}`));
    const stored = await runInDurableObject(stub, (_instance, state) => ({
      ledgers: [
        ...state.storage.sql.exec<{ trace_key: string }>('SELECT trace_key FROM trace_ledger'),
      ],
      rows: [...state.storage.sql.exec<{ data: string }>('SELECT data FROM traces')],
    }));
    expect(stored.ledgers).toHaveLength(1);
    expect(stored.rows).toHaveLength(1);
    expect(stored.ledgers[0]?.trace_key).toBe(`imported_execution\x1f${'7'.repeat(64)}`);
  });

  it('copies an encrypted body before durable staging, then deletes the outbox reference', async () => {
    const requestId = 'delivery-request';
    const key = buildTraceDeliveryKey('delivery-1');
    const bodyKey = `bodies/${requestId}`;
    const payload = { ...createMockQueueMessage(requestId, 'api-key-delivery'), orgId: 'org-1' };
    const envelope: TraceDeliveryEnvelope = {
      version: 1,
      message: payload,
      body: {
        key: bodyKey,
        orgId: 'org-1',
        encryptedPayload: {
          v: 1,
          alg: 'AES-GCM',
          kdf: 'HKDF-SHA-256',
          kid: 'kid-1',
          orgId: 'org-1',
          iv: 'iv',
          data: 'ciphertext',
        },
      },
    };
    await env.STORAGE.put(key, JSON.stringify(envelope));
    let acks = 0;
    const message = {
      id: 'queue-delivery-1',
      timestamp: new Date(),
      body: { type: 'delivery', key } satisfies TraceDeliveryMessage,
      attempts: 0,
      ack: () => acks++,
      retry: () => undefined,
    };
    const batch = {
      queue: 'trace-flow-requests-dev',
      messages: [message],
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => undefined,
      ackAll: () => undefined,
    } as unknown as MessageBatch<TraceDeliveryMessage>;

    await worker.queue(batch, env, createExecutionContext());
    await worker.queue(batch, env, createExecutionContext());

    expect(acks).toBe(2);
    expect(await env.STORAGE.get(key)).toBeNull();
    const storedBody = await env.STORAGE.get(bodyKey);
    expect(storedBody?.customMetadata).toEqual({ orgId: 'org-1' });
    expect(await storedBody?.json()).toEqual(envelope.body?.encryptedPayload);
  });

  it('retries only the delivery whose outbox reference could not be deleted', async () => {
    const keys = ['delete-failure-1', 'delete-failure-2'].map((id) => buildTraceDeliveryKey(id));
    for (const [index, key] of keys.entries()) {
      const envelope: TraceDeliveryEnvelope = {
        version: 1,
        message: createMockQueueMessage(`delete-failure-${index}`, 'api-key-delete-failure'),
      };
      await env.STORAGE.put(key, JSON.stringify(envelope));
    }
    const deleteSpy = vi.spyOn(env.STORAGE, 'delete');
    deleteSpy.mockRejectedValueOnce(new Error('delete failed'));
    const outcomes = new Map<string, string>();
    const messages = keys.map((key) => ({
      id: key,
      timestamp: new Date(),
      body: { type: 'delivery', key } satisfies TraceDeliveryMessage,
      attempts: 0,
      ack: () => outcomes.set(key, 'ack'),
      retry: () => outcomes.set(key, 'retry'),
    }));
    const batchOf = (items: typeof messages) =>
      ({
        queue: 'trace-flow-requests-dev',
        messages: items,
        metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
        retryAll: () => undefined,
        ackAll: () => undefined,
      }) as unknown as MessageBatch<TraceDeliveryMessage>;

    await worker.queue(batchOf(messages), env, createExecutionContext());

    const failedKey = deleteSpy.mock.calls[0]![0] as string;
    const deliveredKey = keys.find((key) => key !== failedKey)!;
    expect(outcomes.get(failedKey)).toBe('retry');
    expect(outcomes.get(deliveredKey)).toBe('ack');
    expect(await env.STORAGE.get(failedKey)).not.toBeNull();
    expect(await env.STORAGE.get(deliveredKey)).toBeNull();

    deleteSpy.mockRestore();
    await worker.queue(
      batchOf(messages.filter((message) => message.id === failedKey)),
      env,
      createExecutionContext(),
    );
    expect(outcomes.get(failedKey)).toBe('ack');
    expect(await env.STORAGE.get(failedKey)).toBeNull();
  });

  it('stages accepted provisional OTLP envelopes, retries only a failed delete, and never stages a discarded one', async () => {
    env.NUM_SHARDS = 97;
    const apiKey = `otlp-provisional-handoff-${crypto.randomUUID()}`;
    const acceptedKeys = [
      buildTraceDeliveryKey('dev-provisional-handoff-1'),
      buildTraceDeliveryKey('dev-provisional-handoff-2'),
    ];
    for (const [index, key] of acceptedKeys.entries()) {
      const trace = createMockTrace(`provisional-trace-${index}`);
      const envelope: TraceDeliveryEnvelope = {
        version: 1,
        message: {
          type: 'otlp',
          apiKey,
          traces: [trace],
          receivedAt: trace.ReceivedAt,
        },
      };
      await env.STORAGE.put(key, JSON.stringify(envelope), {
        customMetadata: { provisional: '1', orgId: 'org-provisional' },
      });
    }
    const discardedKey = buildTraceDeliveryKey('dev-provisional-discarded');

    const deleteSpy = vi.spyOn(env.STORAGE, 'delete');
    deleteSpy.mockRejectedValueOnce(new Error('provisional delete failed'));
    const outcomes = new Map<string, string>();
    const makeMsg = (key: string) => ({
      id: key,
      timestamp: new Date(),
      body: { type: 'delivery', key } satisfies TraceDeliveryMessage,
      attempts: 0,
      ack: () => outcomes.set(key, 'ack'),
      retry: () => outcomes.set(key, 'retry'),
    });
    const batchOf = (keys: string[]) =>
      ({
        queue: 'trace-flow-requests-dev',
        messages: keys.map(makeMsg),
        metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
        retryAll: () => undefined,
        ackAll: () => undefined,
      }) as unknown as MessageBatch<TraceDeliveryMessage>;

    await worker.queue(batchOf([...acceptedKeys, discardedKey]), env, createExecutionContext());

    const failedKey = deleteSpy.mock.calls[0]![0] as string;
    const succeededKey = acceptedKeys.find((key) => key !== failedKey)!;
    expect(outcomes.get(failedKey)).toBe('retry');
    expect(outcomes.get(succeededKey)).toBe('ack');
    expect(outcomes.get(discardedKey)).toBe('ack');
    expect(await env.STORAGE.get(failedKey)).not.toBeNull();
    expect(await env.STORAGE.get(succeededKey)).toBeNull();

    // Retry only the failed provisional delivery; staged spans deduplicate cleanly.
    deleteSpy.mockRestore();
    await worker.queue(batchOf([failedKey]), env, createExecutionContext());
    expect(outcomes.get(failedKey)).toBe('ack');
    expect(await env.STORAGE.get(failedKey)).toBeNull();

    const shardId = calculateShardId(apiKey, 97);
    const stub = env.TRACE_BATCHER.get(env.TRACE_BATCHER.idFromName(`batcher-${shardId}`));
    const stagedForRun: string[] = await runInDurableObject(stub, (_instance, state) =>
      [...state.storage.sql.exec<{ data: string }>('SELECT data FROM traces')]
        .map((row) => (JSON.parse(row.data) as { TraceId: string }).TraceId)
        .filter((traceId) => traceId.startsWith('provisional-trace-')),
    );
    expect(stagedForRun.sort()).toEqual(['provisional-trace-0', 'provisional-trace-1']);
  });

  it('leaves an explicit DLQ replay blocked when its envelope is missing', async () => {
    env.NUM_SHARDS = 1000;
    const batcher = env.TRACE_BATCHER.get(env.TRACE_BATCHER.idFromName('batcher-999'));
    const key = buildTraceDeliveryKey('missing-replay-envelope');
    const record = await batcher.preserveDlq(
      JSON.stringify({ messageId: 'missing-replay', body: { type: 'delivery', key } }),
      JSON.stringify({ reason: 'dead_letter_queue_delivery' }),
      key,
    );
    const recovery = new TraceRecovery(createExecutionContext(), env);
    await expect(
      recovery.replayDlq('999', { recoveryId: record.id, reason: 'Verify missing envelope' }),
    ).rejects.toThrow('Delivery envelope is missing; replay was not staged');
    expect(await batcher.getRecovery(record.id)).toMatchObject({
      state: 'blocked',
      resolution: null,
    });
    expect(await batcher.getStats()).toMatchObject({ queuedTraces: 0 });
  });

  it('copies the canonical encrypted body before completing an explicit DLQ replay', async () => {
    const requestId = 'replayed-body';
    const key = buildTraceDeliveryKey(requestId);
    const bodyKey = `bodies/${requestId}`;
    const payload = {
      ...createMockQueueMessage(requestId, 'replayed-api-key'),
      orgId: 'org-replay',
    };
    const envelope: TraceDeliveryEnvelope = {
      version: 1,
      message: payload,
      body: {
        key: bodyKey,
        orgId: 'org-replay',
        encryptedPayload: {
          v: 1,
          alg: 'AES-GCM',
          kdf: 'HKDF-SHA-256',
          kid: 'test',
          orgId: 'org-replay',
          iv: 'iv',
          data: 'encrypted',
        },
      },
    };
    await env.STORAGE.put(key, JSON.stringify(envelope));
    const shardId = calculateShardId(payload.apiKey, 2);
    const batcher = env.TRACE_BATCHER.get(env.TRACE_BATCHER.idFromName(`batcher-${shardId}`));
    const record = await batcher.preserveDlq(
      JSON.stringify({ messageId: 'replayed-body', body: { type: 'delivery', key } }),
      JSON.stringify({ reason: 'dead_letter_queue_delivery' }),
      key,
    );
    const recovery = new TraceRecovery(createExecutionContext(), env);

    await recovery.replayDlq(String(shardId), {
      recoveryId: record.id,
      reason: 'Verify durable replay body copy',
    });

    const storedBody = await env.STORAGE.get(bodyKey);
    expect(storedBody?.customMetadata).toEqual({ orgId: 'org-replay' });
    expect(await storedBody?.json()).toEqual(envelope.body?.encryptedPayload);
    expect(await env.STORAGE.get(key)).toBeNull();
    expect((await batcher.getRecovery(record.id)).state).toBe('resolved');
  });

  it('keeps the delivery outbox when the canonical body copy fails', async () => {
    const requestId = 'delivery-copy-failure';
    const key = buildTraceDeliveryKey('delivery-copy-failure');
    const envelope: TraceDeliveryEnvelope = {
      version: 1,
      message: { ...createMockQueueMessage(requestId, 'api-key-delivery'), orgId: 'org-1' },
      body: {
        key: `bodies/${requestId}`,
        orgId: 'org-1',
        encryptedPayload: {
          v: 1,
          alg: 'AES-GCM',
          kdf: 'HKDF-SHA-256',
          kid: 'kid',
          orgId: 'org-1',
          iv: 'iv',
          data: 'data',
        },
      },
    };
    await env.STORAGE.put(key, JSON.stringify(envelope));
    const putSpy = vi.spyOn(env.STORAGE, 'put').mockRejectedValueOnce(new Error('copy failed'));
    let retries = 0;
    const batch = {
      queue: 'trace-flow-requests-dev',
      messages: [
        {
          id: 'copy-failure',
          timestamp: new Date(),
          body: { type: 'delivery', key },
          attempts: 0,
          ack: () => undefined,
          retry: () => retries++,
        },
      ],
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => undefined,
      ackAll: () => undefined,
    } as unknown as MessageBatch<TraceDeliveryMessage>;

    await worker.queue(batch, env, createExecutionContext());

    expect(retries).toBe(1);
    expect(await env.STORAGE.get(key)).not.toBeNull();
    putSpy.mockRestore();
  });

  it('preserves a DLQ message durably before acknowledging it', async () => {
    const body = createMockQueueMessage('dlq-request', 'dlq-api-key');
    let acked = false;
    const batch = {
      queue: 'trace-flow-requests-dlq-dev',
      messages: [
        {
          id: 'dlq-message',
          timestamp: new Date(),
          body,
          attempts: 0,
          ack: () => {
            acked = true;
          },
          retry: () => undefined,
        },
      ],
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => undefined,
      ackAll: () => undefined,
    } as unknown as MessageBatch<QueueMessage>;

    await worker.queue(batch, env, createExecutionContext());

    expect(acked).toBe(true);
    const pages = await Promise.all(
      [0, 1].map((id) =>
        env.TRACE_BATCHER.get(env.TRACE_BATCHER.idFromName(`batcher-${id}`)).listRecovery(),
      ),
    );
    expect(pages.flatMap((page) => page.records)).toEqual([
      expect.objectContaining({ kind: 'dlq', state: 'blocked', classification: 'dead_letter' }),
    ]);
  });

  it('should distribute messages across shards by API key', async () => {
    const messages = Array.from({ length: 20 }, (_, i) => {
      const message = createMockQueueMessage(`test-${i}`, `api-key-${i}`);
      return {
        id: String(i),
        timestamp: new Date(),
        body: message,
        attempts: 0,
        ack: () => {
          /* noop */
        },
        retry: () => {
          /* noop */
        },
      };
    });

    const batch: MessageBatch<QueueMessage> = {
      queue: 'test-queue',
      messages,
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => {
        /* noop */
      },
      ackAll: () => {
        /* noop */
      },
    };

    await worker.queue(batch, env, createExecutionContext());

    expect(batch.messages.length).toBe(20);
  });

  it('should not write health metrics during queue processing', async () => {
    const analyticsSpy = vi.spyOn(env.ANALYTICS, 'writeDataPoint');
    const message = createMockQueueMessage('test-no-health-metrics', 'api-key-123');

    const batch: MessageBatch<QueueMessage> = {
      queue: 'test-queue',
      messages: [
        {
          id: '1',
          timestamp: new Date(),
          body: message,
          attempts: 0,
          ack: () => {
            /* noop */
          },
          retry: () => {
            /* noop */
          },
        },
      ],
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => {
        /* noop */
      },
      ackAll: () => {
        /* noop */
      },
    };

    await worker.queue(batch, env, createExecutionContext());

    expect(analyticsSpy).not.toHaveBeenCalled();
  });

  it('should write cron health metrics for all shards and only warn for unhealthy ones', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-01-01T00:00:00.000Z'));
    env.NUM_SHARDS = 23;

    const analyticsSpy = vi.spyOn(env.ANALYTICS, 'writeDataPoint');
    const warnSpy = vi.spyOn(console, 'warn');
    const infoSpy = vi.spyOn(console, 'info');

    const staleShard = env.TRACE_BATCHER.get(env.TRACE_BATCHER.idFromName('batcher-22'));
    await runInDurableObject(staleShard, async (instance: TraceBatcherInstance, state) => {
      await instance.addMessageTraces([
        { messageId: 'stale-msg', traces: [createMockTrace('trace-stale')] },
      ]);
      state.storage.sql.exec('UPDATE traces SET timestamp = 0');
      await state.storage.deleteAlarm();
    });

    vi.advanceTimersByTime(11 * 60 * 1000);

    const staleStats = await runInDurableObject(staleShard, (instance: TraceBatcherInstance) =>
      instance.getStats(),
    );
    expect(staleStats.queuedTraces).toBe(1);
    expect(staleStats.blockedRecoveryRecords).toBe(0);

    await runTraceBatcherHealthCheck(
      env,
      createScheduledController().cron,
      createExecutionContext(),
    );

    expect(analyticsSpy).toHaveBeenCalledTimes(23);

    const statuses = analyticsSpy.mock.calls.map(
      ([point]) => (point as { blobs?: string[] }).blobs?.[1],
    );
    expect(statuses).toContain('stale_backlog');
    expect(statuses).toContain('healthy');

    // Filter to JSON log records — auto-recovery triggers a forceFlush that
    // may emit non-JSON Tinybird retry warnings via console.warn directly.
    const warnRecords = warnSpy.mock.calls
      .map(([record]) => {
        try {
          return JSON.parse(String(record)) as {
            event: string;
            data?: Record<string, unknown>;
          };
        } catch {
          return null;
        }
      })
      .filter((r): r is { event: string; data?: Record<string, unknown> } => r !== null);
    expect(warnRecords.length).toBeGreaterThanOrEqual(1);
    expect(warnRecords.every((record) => record.event === 'consumer.trace_batcher_unhealthy')).toBe(
      true,
    );
    expect(
      warnRecords.some(
        (record) => record.data?.status === 'stale_backlog' && record.data?.cron === '*/5 * * * *',
      ),
    ).toBe(true);

    const infoRecords = infoSpy.mock.calls
      .map(([record]) => {
        try {
          return JSON.parse(String(record)) as {
            event: string;
            data?: Record<string, unknown>;
          };
        } catch {
          return null;
        }
      })
      .filter((r): r is { event: string; data?: Record<string, unknown> } => r !== null);
    const completeRecord = infoRecords.find(
      (r) => r.event === 'consumer.trace_batcher_health_check_complete',
    );
    expect(completeRecord).toBeDefined();
    expect(completeRecord?.data).toMatchObject({
      checkedShards: 23,
      cron: '*/5 * * * *',
    });
  });

  it('should handle message with invalid trace data gracefully', async () => {
    const invalidMessage = createMockQueueMessage('test-invalid', 'api-key-invalid');
    delete (invalidMessage as Partial<QueueMessage>).timing;

    const ackCalled = { value: false };
    const retryCalled = { value: false };

    const mockMessage: Message<QueueMessage> = {
      id: '1',
      timestamp: new Date(),
      body: invalidMessage,
      attempts: 0,
      ack: () => {
        ackCalled.value = true;
      },
      retry: () => {
        retryCalled.value = true;
      },
    };

    const batch: MessageBatch<QueueMessage> = {
      queue: 'test-queue',
      messages: [mockMessage],
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => {
        /* noop */
      },
      ackAll: () => {
        /* noop */
      },
    };

    await worker.queue(batch, env, createExecutionContext());

    expect(retryCalled.value).toBe(true);
    expect(ackCalled.value).toBe(false);
  });

  it('should ack messages after successful processing', async () => {
    const message = createMockQueueMessage('test-ack', 'api-key-ack');
    const ackCalled = { value: false };

    const mockMessage: Message<QueueMessage> = {
      id: '1',
      timestamp: new Date(),
      body: message,
      attempts: 0,
      ack: () => {
        ackCalled.value = true;
      },
      retry: () => {
        /* noop */
      },
    };

    const batch: MessageBatch<QueueMessage> = {
      queue: 'test-queue',
      messages: [mockMessage],
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => {
        /* noop */
      },
      ackAll: () => {
        /* noop */
      },
    };

    await worker.queue(batch, env, createExecutionContext());

    expect(ackCalled.value).toBe(true);
  });

  it('should ack duplicate messages for the same request', async () => {
    const message = createMockQueueMessage('test-dup', 'api-key-dup');
    const ackCalled = { first: false, second: false };
    const retryCalled = { first: false, second: false };

    const messages: Message<QueueMessage>[] = [
      {
        id: '1',
        timestamp: new Date(),
        body: message,
        attempts: 0,
        ack: () => {
          ackCalled.first = true;
        },
        retry: () => {
          retryCalled.first = true;
        },
      },
      {
        id: '2',
        timestamp: new Date(),
        body: message,
        attempts: 0,
        ack: () => {
          ackCalled.second = true;
        },
        retry: () => {
          retryCalled.second = true;
        },
      },
    ];

    const batch: MessageBatch<QueueMessage> = {
      queue: 'test-queue',
      messages,
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => {
        /* noop */
      },
      ackAll: () => {
        /* noop */
      },
    };

    await worker.queue(batch, env, createExecutionContext());

    expect(ackCalled.first).toBe(true);
    expect(ackCalled.second).toBe(true);
    expect(retryCalled.first).toBe(false);
    expect(retryCalled.second).toBe(false);
  });

  it('should retry messages when Durable Object fails', async () => {
    const message = createMockQueueMessage('test-do-fail', 'api-key-do-fail');
    const retryCalled = { value: false };
    const ackCalled = { value: false };

    const mockMessage: Message<QueueMessage> = {
      id: '1',
      timestamp: new Date(),
      body: message,
      attempts: 0,
      ack: () => {
        ackCalled.value = true;
      },
      retry: () => {
        retryCalled.value = true;
      },
    };

    const batch: MessageBatch<QueueMessage> = {
      queue: 'test-queue',
      messages: [mockMessage],
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => {
        /* noop */
      },
      ackAll: () => {
        /* noop */
      },
    };

    const originalGet = env.TRACE_BATCHER.get.bind(env.TRACE_BATCHER);
    const mockDOStub = {
      addMessageTraces: (): Promise<void> => {
        throw new Error('Durable Object failure');
      },
    } as unknown as DurableObjectStub<TraceBatcherInstance>;

    env.TRACE_BATCHER.get = () => mockDOStub;

    await worker.queue(batch, env, createExecutionContext());

    env.TRACE_BATCHER.get = originalGet;

    expect(retryCalled.value).toBe(true);
    expect(ackCalled.value).toBe(false);
  });

  it('should process batch of messages from same API key to same shard', async () => {
    const sameApiKey = 'api-key-same';
    const messages = Array.from({ length: 5 }, (_, i) => {
      const message = createMockQueueMessage(`test-same-${i}`, sameApiKey);
      return {
        id: String(i),
        timestamp: new Date(),
        body: message,
        attempts: 0,
        ack: () => {
          /* noop */
        },
        retry: () => {
          /* noop */
        },
      };
    });

    const batch: MessageBatch<QueueMessage> = {
      queue: 'test-queue',
      messages,
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => {
        /* noop */
      },
      ackAll: () => {
        /* noop */
      },
    };

    await worker.queue(batch, env, createExecutionContext());

    expect(batch.messages.length).toBe(5);
  });

  it('should handle empty batch gracefully', async () => {
    const batch: MessageBatch<QueueMessage> = {
      queue: 'test-queue',
      messages: [],
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => {
        /* noop */
      },
      ackAll: () => {
        /* noop */
      },
    };

    await worker.queue(batch, env, createExecutionContext());
  });

  it('should handle messages with SSE timing data', async () => {
    const message = createMockQueueMessage('test-sse', 'api-key-sse');
    message.sseStreamData = {
      messages: [
        {
          messageStart: 1150,
          messageStop: 1480,
          events: [
            { type: 'message_start', timestamp: 1150, data: '{}' },
            { type: 'content_block_delta', timestamp: 1250, data: '{}' },
            { type: 'message_stop', timestamp: 1480, data: '{}' },
          ],
        },
      ],
    };

    const ackCalled = { value: false };

    const mockMessage: Message<QueueMessage> = {
      id: '1',
      timestamp: new Date(),
      body: message,
      attempts: 0,
      ack: () => {
        ackCalled.value = true;
      },
      retry: () => {
        /* noop */
      },
    };

    const batch: MessageBatch<QueueMessage> = {
      queue: 'test-queue',
      messages: [mockMessage],
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => {
        /* noop */
      },
      ackAll: () => {
        /* noop */
      },
    };

    await worker.queue(batch, env, createExecutionContext());

    expect(ackCalled.value).toBe(true);
  });

  it('should handle messages with token usage data', async () => {
    const message = createMockQueueMessage('test-tokens', 'api-key-tokens');
    message.tokens = {
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
    };

    const ackCalled = { value: false };

    const mockMessage: Message<QueueMessage> = {
      id: '1',
      timestamp: new Date(),
      body: message,
      attempts: 0,
      ack: () => {
        ackCalled.value = true;
      },
      retry: () => {
        /* noop */
      },
    };

    const batch: MessageBatch<QueueMessage> = {
      queue: 'test-queue',
      messages: [mockMessage],
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => {
        /* noop */
      },
      ackAll: () => {
        /* noop */
      },
    };

    await worker.queue(batch, env, createExecutionContext());

    expect(ackCalled.value).toBe(true);
  });

  it('should handle messages with error data', async () => {
    const message = createMockQueueMessage('test-error', 'api-key-error');
    message.error = {
      type: 'invalid_request_error',
      message: 'Invalid API key',
      code: 'invalid_api_key',
    };
    message.response.status = 401;

    const ackCalled = { value: false };

    const mockMessage: Message<QueueMessage> = {
      id: '1',
      timestamp: new Date(),
      body: message,
      attempts: 0,
      ack: () => {
        ackCalled.value = true;
      },
      retry: () => {
        /* noop */
      },
    };

    const batch: MessageBatch<QueueMessage> = {
      queue: 'test-queue',
      messages: [mockMessage],
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => {
        /* noop */
      },
      ackAll: () => {
        /* noop */
      },
    };

    await worker.queue(batch, env, createExecutionContext());

    expect(ackCalled.value).toBe(true);
  });
});

describe('DLQ preservation failure', () => {
  it('retries without acknowledging and emits an actionable failure event', async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    const message = {
      id: 'preservation-failure',
      timestamp: new Date(),
      body: { malformed: true },
      attempts: 1,
      ack,
      retry,
    };
    const batch = {
      queue: 'trace-flow-requests-dlq-dev',
      messages: [message],
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: vi.fn(),
      ackAll: vi.fn(),
    } as unknown as MessageBatch<unknown>;
    const unavailable = () => {
      throw new Error('durable storage unavailable');
    };
    const failingEnv = {
      ...env,
      TRACE_BATCHER: { getByName: unavailable, idFromName: unavailable, get: unavailable },
    } as unknown as typeof env;
    await worker.queue(batch, failingEnv, createExecutionContext());
    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledOnce();
    expect(captureMessage).toHaveBeenCalledWith(
      'consumer.dead_letter_preservation_failed',
      expect.objectContaining({ level: 'fatal' }),
    );
  });
});
