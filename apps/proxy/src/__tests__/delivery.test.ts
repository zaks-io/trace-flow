import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '@trace-flow/logging';
import type { OTLPQueueMessage } from '@trace-flow/types';
import { isEncryptedStoredBodiesPayload } from '@trace-flow/types';
import { decryptStoredBodyPayload } from '@trace-flow/utils';
import {
  buildTraceDeliveryEnvelope,
  enqueueTraceDelivery,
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
});
