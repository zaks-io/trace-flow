import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '@trace-flow/logging';
import type { OTLPQueueMessage } from '@trace-flow/types';
import { isEncryptedStoredBodiesPayload } from '@trace-flow/types';
import { decryptStoredBodyPayload } from '@trace-flow/utils';
import {
  buildTraceDeliveryEnvelope,
  createProvisionalTraceDeliveryKey,
  enqueueTraceDelivery,
  isProvisionalTraceDeliveryKey,
  isProvisionalTraceDeliveryObject,
  persistProvisionalTraceDelivery,
  persistTraceDelivery,
} from '../delivery';
import { createSweepMetrics, sweepTraceDeliveries } from '../delivery-sweep';

const ROOT_KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const noopLogger: Logger = {
  child: () => noopLogger,
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  flush: async () => {},
};
const noProvisionalAccepted = vi.fn(async () => new Set<string>());

const otlpMessage: OTLPQueueMessage = {
  type: 'otlp',
  apiKey: 'tf_test',
  traces: [],
  receivedAt: 1,
};

describe('trace delivery producer', () => {
  it('encrypts bodies for their canonical key before building the envelope', async () => {
    const envelope = await buildTraceDeliveryEnvelope(
      {
        requestId: 'request-id',
        apiKey: 'tf_test',
        targetUrl: 'https://api.openai.com/v1/chat/completions',
        request: {
          id: 'request-id',
          provider: 'openai',
          model: 'gpt-4o',
          messages: [],
          timestamp: 1,
        },
        response: {
          id: 'request-id',
          provider: 'openai',
          status: 200,
          timestamp: 2,
          latency: 1,
        },
        timing: { requestStart: 1, requestSent: 1, responseReceived: 2, responseComplete: 2 },
        receivedAt: 1_000_000,
        orgId: 'org-1',
      },
      {
        requestId: 'request-id',
        requestBody: 'private request',
        responseBody: 'private response',
        truncated: false,
        orgId: 'org-1',
        encryption: { rootKeyBase64: ROOT_KEY, keyId: 'v1' },
      },
    );

    expect(JSON.stringify(envelope)).not.toContain('private request');
    expect(JSON.stringify(envelope)).not.toContain('private response');
    expect(envelope.body?.key).toBe('bodies/request-id');
    expect(isEncryptedStoredBodiesPayload(envelope.body?.encryptedPayload)).toBe(true);
    await expect(
      decryptStoredBodyPayload(envelope.body!.encryptedPayload, {
        rootKeyBase64: ROOT_KEY,
        orgId: 'org-1',
        objectKey: 'bodies/request-id',
      }),
    ).resolves.toContain('private response');
  });

  it('writes the immutable envelope before queueing its small reference', async () => {
    const order: string[] = [];
    const storage = {
      put: vi.fn(async (_key: string, _value: string, options: R2PutOptions) => {
        order.push('put');
        expect(options.onlyIf).toEqual({ etagDoesNotMatch: '*' });
        return { key: 'stored' };
      }),
    } as unknown as R2Bucket;
    const queue = {
      send: vi.fn(async () => {
        order.push('send');
      }),
    } as unknown as Queue<OTLPQueueMessage>;

    const envelope = await buildTraceDeliveryEnvelope(otlpMessage);
    const key = await persistTraceDelivery(storage, envelope, 'dev');
    await enqueueTraceDelivery(queue as never, key, otlpMessage);

    expect(order).toEqual(['put', 'send']);
    expect(queue.send).toHaveBeenCalledWith({ type: 'delivery', key });
  });

  it('leaves the durable envelope available when queue send fails', async () => {
    const persisted = new Map<string, string>();
    const storage = {
      put: vi.fn(async (key: string, value: string) => {
        persisted.set(key, value);
        return { key };
      }),
      list: vi.fn(async () => ({
        objects: [...persisted.keys()].map((key) => ({ key, uploaded: new Date(1) })),
        truncated: false,
      })),
    } as unknown as R2Bucket;
    const queue = {
      sendBatch: vi.fn().mockResolvedValue(undefined),
      send: vi
        .fn()
        .mockRejectedValueOnce(new Error('queue unavailable'))
        .mockResolvedValue(undefined),
    };

    const key = await persistTraceDelivery(
      storage,
      await buildTraceDeliveryEnvelope(otlpMessage),
      'dev',
    );
    await expect(enqueueTraceDelivery(queue as never, key, otlpMessage)).rejects.toThrow(
      'queue unavailable',
    );
    expect(JSON.parse(persisted.get(key) ?? '')).toEqual({ version: 1, message: otlpMessage });
    await expect(
      sweepTraceDeliveries(
        storage,
        queue as never,
        noopLogger,
        'dev',
        { metrics: createSweepMetrics(false), checkpoint: async () => {} },
        noProvisionalAccepted,
        600_001,
      ),
    ).resolves.toMatchObject({ enqueued: 1 });
    expect(queue.sendBatch).toHaveBeenCalledWith([{ body: { type: 'delivery', key } }]);
  });

  it('fails when the initial durable write is not accepted', async () => {
    const unavailable = {
      put: vi.fn().mockRejectedValue(new Error('R2 unavailable')),
    } as unknown as R2Bucket;
    const collision = {
      put: vi.fn().mockResolvedValue(null),
    } as unknown as R2Bucket;
    const envelope = await buildTraceDeliveryEnvelope(otlpMessage);

    await expect(persistTraceDelivery(unavailable, envelope, 'dev')).rejects.toThrow(
      'R2 unavailable',
    );
    await expect(persistTraceDelivery(collision, envelope, 'dev')).rejects.toThrow('key collision');
    await expect(persistTraceDelivery(collision, envelope, '')).rejects.toThrow(
      'namespace must be a non-empty path-safe identifier',
    );
    await expect(
      persistTraceDelivery(collision, envelope, undefined as unknown as string),
    ).rejects.toThrow('namespace must be a non-empty path-safe identifier');
  });

  it('stores a large OTLP export while queueing only a small reference', async () => {
    const largeMessage: OTLPQueueMessage = {
      type: 'otlp',
      apiKey: 'tf_large',
      receivedAt: 1,
      traces: [
        {
          ReceivedAt: 1,
          Timestamp: 1,
          TraceId: 'trace',
          SpanId: 'span',
          ParentSpanId: '',
          TraceState: '',
          SpanName: 'large',
          SpanKind: 'SPAN_KIND_INTERNAL',
          ServiceName: 'test',
          ResourceAttributes: {},
          SpanAttributes: { payload: 'x'.repeat(200_000) },
          Duration: 1,
          StatusCode: 'STATUS_CODE_OK',
          StatusMessage: '',
          ApiKey: 'tf_large',
          'Events.Timestamp': [],
          'Events.Name': [],
          'Events.Attributes': [],
          'Links.TraceId': [],
          'Links.SpanId': [],
          'Links.TraceState': [],
          'Links.Attributes': [],
          TierAtIngestion: 'pro',
          RetentionExpiresAt: 2,
        },
      ],
    };
    let storedBytes = 0;
    const storage = {
      put: vi.fn(async (_key: string, value: string) => {
        storedBytes = value.length;
        return { key: 'stored' };
      }),
    } as unknown as R2Bucket;
    let queuedBytes = 0;
    const queue = {
      send: vi.fn(async (value: unknown) => {
        queuedBytes = JSON.stringify(value).length;
      }),
    };

    const key = await persistTraceDelivery(
      storage,
      await buildTraceDeliveryEnvelope(largeMessage),
      'dev',
    );
    await enqueueTraceDelivery(queue as never, key, largeMessage);

    expect(storedBytes).toBeGreaterThan(200_000);
    expect(queuedBytes).toBeLessThan(200);
  });

  it('paginates through the full outbox and skips recent objects', async () => {
    const old = new Date(1_000);
    const recent = new Date(600_000);
    const storage = {
      list: vi
        .fn()
        .mockResolvedValueOnce({
          objects: [{ key: 'trace-deliveries/first', uploaded: old }],
          truncated: true,
          cursor: 'next',
        })
        .mockResolvedValueOnce({
          objects: [
            { key: 'trace-deliveries/second', uploaded: old },
            { key: 'trace-deliveries/recent', uploaded: recent },
          ],
          truncated: false,
        }),
    } as unknown as R2Bucket;
    const queue = { sendBatch: vi.fn().mockResolvedValue(undefined) };

    await expect(
      sweepTraceDeliveries(
        storage,
        queue as never,
        noopLogger,
        'dev',
        { metrics: createSweepMetrics(false), checkpoint: async () => {} },
        noProvisionalAccepted,
        601_000,
      ),
    ).resolves.toMatchObject({ enqueued: 2, scanned: 3, pages: 2 });
    expect(storage.list).toHaveBeenNthCalledWith(2, {
      prefix: 'trace-deliveries/dev-',
      limit: 1_000,
      startAfter: 'trace-deliveries/first',
      include: ['customMetadata'],
    });
    expect(queue.sendBatch).toHaveBeenCalledWith([
      { body: { type: 'delivery', key: 'trace-deliveries/second' } },
    ]);
    expect(queue.sendBatch.mock.calls.flatMap(([batch]) => batch)).not.toContainEqual({
      body: { type: 'delivery', key: 'trace-deliveries/recent' },
    });
  });

  it('isolates scheduled sweeps by producer environment', async () => {
    const objects = [
      { key: 'trace-deliveries/dev-first', uploaded: new Date(1) },
      { key: 'trace-deliveries/preview-first', uploaded: new Date(1) },
    ];
    const storage = {
      list: vi.fn(async ({ prefix }: R2ListOptions) => ({
        objects: objects.filter((object) => object.key.startsWith(prefix ?? '')),
        truncated: false,
      })),
    } as unknown as R2Bucket;
    const devQueue = { sendBatch: vi.fn().mockResolvedValue(undefined) };
    const previewQueue = { sendBatch: vi.fn().mockResolvedValue(undefined) };

    await sweepTraceDeliveries(
      storage,
      devQueue as never,
      noopLogger,
      'dev',
      { metrics: createSweepMetrics(false), checkpoint: async () => {} },
      noProvisionalAccepted,
      600_001,
    );
    await sweepTraceDeliveries(
      storage,
      previewQueue as never,
      noopLogger,
      'preview',
      { metrics: createSweepMetrics(false), checkpoint: async () => {} },
      noProvisionalAccepted,
      600_001,
    );

    expect(devQueue.sendBatch).toHaveBeenCalledTimes(1);
    expect(devQueue.sendBatch).toHaveBeenCalledWith([
      { body: { type: 'delivery', key: 'trace-deliveries/dev-first' } },
    ]);
    expect(previewQueue.sendBatch).toHaveBeenCalledTimes(1);
    expect(previewQueue.sendBatch).toHaveBeenCalledWith([
      { body: { type: 'delivery', key: 'trace-deliveries/preview-first' } },
    ]);
  });

  it('publishes references in batches within the Queue API limit', async () => {
    const storage = {
      list: vi.fn().mockResolvedValue({
        objects: Array.from({ length: 225 }, (_, i) => ({
          key: `trace-deliveries/dev-${i}`,
          uploaded: new Date(1),
        })),
        truncated: false,
      }),
    } as unknown as R2Bucket;
    const queue = { sendBatch: vi.fn().mockResolvedValue(undefined) };
    await expect(
      sweepTraceDeliveries(
        storage,
        queue as never,
        noopLogger,
        'dev',
        {
          metrics: createSweepMetrics(false),
          checkpoint: async () => {},
        },
        noProvisionalAccepted,
        600_001,
      ),
    ).resolves.toMatchObject({ enqueued: 225, queueBatchAttempts: 3 });
    expect(queue.sendBatch.mock.calls.map(([batch]) => batch.length)).toEqual([100, 100, 25]);
  });

  it('persists provisional envelopes with provisional key segment and customMetadata', async () => {
    const storage = {
      put: vi.fn().mockResolvedValue({ key: 'stored' }),
    } as unknown as R2Bucket;
    const envelope = await buildTraceDeliveryEnvelope(otlpMessage);
    const key = createProvisionalTraceDeliveryKey('dev');

    expect(isProvisionalTraceDeliveryKey(key, 'dev')).toBe(true);
    expect(isProvisionalTraceDeliveryKey(key, 'prod')).toBe(false);

    await expect(
      persistProvisionalTraceDelivery(storage, envelope, 'dev', key, 'org-1'),
    ).resolves.toBe(key);
    expect(storage.put).toHaveBeenCalledWith(key, JSON.stringify(envelope), {
      onlyIf: { etagDoesNotMatch: '*' },
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { provisional: '1', orgId: 'org-1' },
    });

    await expect(
      persistProvisionalTraceDelivery(storage, envelope, 'prod', key, 'org-1'),
    ).rejects.toThrow('Invalid provisional trace delivery key');
    await expect(
      persistProvisionalTraceDelivery(storage, envelope, 'dev', key, ''),
    ).rejects.toThrow('non-empty organization ID');
    expect(isProvisionalTraceDeliveryObject({ key, customMetadata: undefined }, 'dev')).toBe(true);
    expect(
      isProvisionalTraceDeliveryObject(
        { key: 'trace-deliveries/dev-plain', customMetadata: { provisional: '1' } },
        'dev',
      ),
    ).toBe(true);
    expect(
      isProvisionalTraceDeliveryObject(
        { key: 'trace-deliveries/dev-plain', customMetadata: undefined },
        'dev',
      ),
    ).toBe(false);
  });

  it('sweeps direct and accepted provisional envelopes while discarding unaccepted provisional ones', async () => {
    const directKey = 'trace-deliveries/dev-direct-1';
    const acceptedKey = 'trace-deliveries/dev-provisional-accepted';
    const rejectedKey = 'trace-deliveries/dev-provisional-rejected';
    const missingOrgKey = 'trace-deliveries/dev-provisional-no-org';
    const deleted: string[] = [];
    const storage = {
      list: vi.fn().mockResolvedValue({
        objects: [
          { key: directKey, uploaded: new Date(1) },
          {
            key: acceptedKey,
            uploaded: new Date(1),
            customMetadata: { provisional: '1', orgId: 'org-a' },
          },
          {
            key: rejectedKey,
            uploaded: new Date(1),
            customMetadata: { provisional: '1', orgId: 'org-a' },
          },
          {
            key: missingOrgKey,
            uploaded: new Date(1),
            customMetadata: { provisional: '1' },
          },
        ],
        truncated: false,
      }),
      delete: vi.fn(async (key: string) => {
        deleted.push(key);
      }),
    } as unknown as R2Bucket;
    const queue = { sendBatch: vi.fn().mockResolvedValue(undefined) };
    const checker = vi.fn(
      async (_orgId: string, keys: string[]) => new Set(keys.filter((key) => key === acceptedKey)),
    );

    const metrics = await sweepTraceDeliveries(
      storage,
      queue as never,
      noopLogger,
      'dev',
      { metrics: createSweepMetrics(false), checkpoint: async () => {} },
      checker,
      600_001,
    );

    expect(checker).toHaveBeenCalledWith('org-a', [acceptedKey, rejectedKey]);
    expect(metrics).toMatchObject({
      enqueued: 2,
      provisionalDiscarded: 2,
      provisionalDiscardFailures: 0,
    });
    expect(queue.sendBatch).toHaveBeenCalledWith([
      { body: { type: 'delivery', key: directKey } },
      { body: { type: 'delivery', key: acceptedKey } },
    ]);
    expect(deleted.sort()).toEqual([missingOrgKey, rejectedKey].sort());
  });
});
