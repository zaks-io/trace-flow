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
  persistProvisionalTraceDelivery,
  persistTraceDelivery,
  provisionalTraceDeliveryPrefix,
  validateNamespace,
} from '../delivery';
import {
  createProvisionalSweepMetrics,
  createSweepMetrics,
  sweepProvisionalTraceDeliveries,
  sweepTraceDeliveries,
} from '../delivery-sweep';

const ROOT_KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const noopLogger: Logger = {
  child: () => noopLogger,
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  flush: async () => {},
};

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
        601_000,
      ),
    ).resolves.toMatchObject({ enqueued: 2, scanned: 3, pages: 2 });
    expect(storage.list).toHaveBeenNthCalledWith(2, {
      prefix: 'trace-deliveries/dev-',
      limit: 1_000,
      startAfter: 'trace-deliveries/first',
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
      600_001,
    );
    await sweepTraceDeliveries(
      storage,
      previewQueue as never,
      noopLogger,
      'preview',
      { metrics: createSweepMetrics(false), checkpoint: async () => {} },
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
        600_001,
      ),
    ).resolves.toMatchObject({ enqueued: 225, queueBatchAttempts: 3 });
    expect(queue.sendBatch.mock.calls.map(([batch]) => batch.length)).toEqual([100, 100, 25]);
  });

  it('persists provisional envelopes under a separate rollback-safe prefix with customMetadata', async () => {
    const storage = {
      put: vi.fn().mockResolvedValue({ key: 'stored' }),
    } as unknown as R2Bucket;
    const envelope = await buildTraceDeliveryEnvelope(otlpMessage);
    const key = createProvisionalTraceDeliveryKey('dev');

    expect(key.startsWith('trace-deliveries/provisional-dev-')).toBe(true);
    expect(key.startsWith('trace-deliveries/dev-')).toBe(false);
    expect(provisionalTraceDeliveryPrefix('dev')).toBe('trace-deliveries/provisional-dev-');
    expect(isProvisionalTraceDeliveryKey(key, 'dev')).toBe(true);
    expect(isProvisionalTraceDeliveryKey(key, 'prod')).toBe(false);
    expect(() => validateNamespace('provisional')).toThrow('path-safe identifier');
    expect(() => validateNamespace('provisional-dev')).toThrow('path-safe identifier');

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
  });

  it('sweeps accepted provisional envelopes, discards unaccepted ones, isolates per-org DO errors, and respects subrequest budget', async () => {
    const acceptedKey = 'trace-deliveries/provisional-dev-accepted';
    const rejectedKey = 'trace-deliveries/provisional-dev-rejected';
    const brokenOrgKey = 'trace-deliveries/provisional-dev-broken';
    const missingOrgKey = 'trace-deliveries/provisional-dev-no-org';
    const page2Key = 'trace-deliveries/provisional-dev-page2';
    const deleted: string[] = [];
    const storage = {
      list: vi
        .fn()
        .mockResolvedValueOnce({
          objects: [
            {
              key: acceptedKey,
              uploaded: new Date(1),
              customMetadata: { provisional: '1', orgId: 'org-healthy' },
            },
            {
              key: rejectedKey,
              uploaded: new Date(1),
              customMetadata: { provisional: '1', orgId: 'org-healthy' },
            },
            {
              key: brokenOrgKey,
              uploaded: new Date(1),
              customMetadata: { provisional: '1', orgId: 'org-broken' },
            },
            {
              key: missingOrgKey,
              uploaded: new Date(1),
              customMetadata: { provisional: '1' },
            },
          ],
          truncated: true,
        })
        .mockResolvedValueOnce({
          objects: [
            {
              key: page2Key,
              uploaded: new Date(1),
              customMetadata: { provisional: '1', orgId: 'org-healthy' },
            },
          ],
          truncated: false,
        }),
      delete: vi.fn(async (key: string) => {
        deleted.push(key);
      }),
    } as unknown as R2Bucket;
    const queue = { sendBatch: vi.fn().mockResolvedValue(undefined) };
    const checker = vi.fn(async (orgId: string, keys: string[]) => {
      if (orgId === 'org-broken') throw new Error('DO unavailable');
      return new Set(keys.filter((key) => key === acceptedKey || key === page2Key));
    });
    const checkpoint = vi.fn().mockResolvedValue(undefined);

    const metrics = await sweepProvisionalTraceDeliveries(
      storage,
      queue as never,
      noopLogger,
      'dev',
      { metrics: createProvisionalSweepMetrics(false), checkpoint },
      checker,
      { now: 600_001, maxSubrequests: 6 },
    );

    expect(checker).toHaveBeenCalledWith('org-healthy', [acceptedKey, rejectedKey]);
    expect(checker).toHaveBeenCalledWith('org-broken', [brokenOrgKey]);
    // Page 1 uses 1 list + 2 org checks + 1 queue batch + 2 deletes = 6 subrequests, so page 2 waits for next run.
    expect(metrics).toMatchObject({
      pages: 1,
      enqueued: 1,
      provisionalDiscarded: 2,
      provisionalDiscardFailures: 0,
      provisionalCheckFailures: 1,
      subrequests: 6,
      hasMore: true,
      stopReason: 'subrequest_budget',
    });
    expect(checkpoint).toHaveBeenCalledWith(missingOrgKey);
    expect(queue.sendBatch).toHaveBeenCalledWith([
      { body: { type: 'delivery', key: acceptedKey } },
    ]);
    // Broken org's envelope is neither enqueued nor deleted.
    expect(deleted.sort()).toEqual([missingOrgKey, rejectedKey].sort());
  });

  it('never starts another provisional page when worst-case page cost would exceed the subrequest ceiling', async () => {
    const page1Objects = Array.from({ length: 200 }, (_, i) => ({
      key: `trace-deliveries/provisional-dev-p1-${i}`,
      uploaded: new Date(1),
      customMetadata: { provisional: '1', orgId: `org-${i < 198 ? i : 0}` },
    }));
    const page2Objects = Array.from({ length: 200 }, (_, i) => ({
      key: `trace-deliveries/provisional-dev-p2-${i}`,
      uploaded: new Date(1),
      customMetadata: { provisional: '1', orgId: `org-p2-${i}` },
    }));
    const list = vi
      .fn()
      .mockResolvedValueOnce({ objects: page1Objects, truncated: true })
      .mockResolvedValueOnce({ objects: page2Objects, truncated: false });
    const storage = {
      list,
      delete: vi.fn().mockResolvedValue(undefined),
    } as unknown as R2Bucket;
    const queue = { sendBatch: vi.fn().mockResolvedValue(undefined) };
    const checker = vi.fn(async () => new Set<string>());
    const checkpoint = vi.fn().mockResolvedValue(undefined);

    const metrics = await sweepProvisionalTraceDeliveries(
      storage,
      queue as never,
      noopLogger,
      'dev',
      { metrics: createProvisionalSweepMetrics(false), checkpoint },
      checker,
      { now: 600_001, pageSize: 200, maxSubrequests: 600 },
    );

    // Page 1 uses 1 list + 198 org checks + 200 deletes = 399 subrequests.
    // Starting page 2 (worst-case 403 subrequests) would exceed 600, so sweep stops cleanly.
    expect(list).toHaveBeenCalledTimes(1);
    expect(metrics).toMatchObject({
      pages: 1,
      subrequests: 399,
      provisionalDiscarded: 200,
      hasMore: true,
      stopReason: 'subrequest_budget',
    });
    expect(checkpoint).toHaveBeenCalledWith('trace-deliveries/provisional-dev-p1-199');
  });
});
