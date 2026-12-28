import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueueMessage, TinybirdTrace, TraceDeliveryEnvelope } from '@trace-flow/types';
import { GEN_AI, GEN_AI_COST } from '@trace-flow/otel-conventions';
import { serializeModelPricing } from '@trace-flow/pricing';
import { buildTraceDeliveryKey } from '@trace-flow/utils';
import worker from '../index';
import { calculateShardId } from '../sharding';

async function deliverMessage(payload: QueueMessage): Promise<TinybirdTrace> {
  const key = buildTraceDeliveryKey(`failed-model-${payload.requestId}`);
  const envelope: TraceDeliveryEnvelope = { version: 1, message: payload };
  await env.STORAGE.put(key, JSON.stringify(envelope));

  const shard = calculateShardId(payload.apiKey, env.NUM_SHARDS ?? 10);
  const batcher = env.TRACE_BATCHER.get(env.TRACE_BATCHER.idFromName(`batcher-${shard}`));
  const ack = vi.fn();
  const retry = vi.fn();
  const ctx = createExecutionContext();

  await worker.queue(
    {
      queue: 'trace-flow-requests-dev',
      messages: [
        {
          id: `queue-${payload.requestId}`,
          timestamp: new Date(),
          body: { type: 'delivery', key },
          attempts: 0,
          ack,
          retry,
        },
      ],
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      ackAll: vi.fn(),
      retryAll: vi.fn(),
    },
    env,
    ctx,
  );

  expect(retry).not.toHaveBeenCalled();
  expect(ack).toHaveBeenCalledOnce();
  await waitOnExecutionContext(ctx);

  const rows = await runInDurableObject(batcher, async (_instance, state) => {
    const staged = [...state.storage.sql.exec<{ data: string }>('SELECT data FROM traces')];
    await state.storage.deleteAlarm();
    return staged
      .flatMap(({ data }) => JSON.parse(data) as TinybirdTrace[])
      .filter((row) => row.TraceId === payload.traceId);
  });

  const roots = rows.filter((row) => row.SpanAttributes[GEN_AI.OPERATION_NAME]);
  expect(roots).toHaveLength(1);
  return roots[0]!;
}

function makeMessage(overrides: Partial<QueueMessage> = {}): QueueMessage {
  const requestId = crypto.randomUUID();
  return {
    requestId,
    traceId: requestId.replaceAll('-', ''),
    apiKey: `failed-key-${requestId}`,
    orgId: `failed-org-${requestId}`,
    operationName: 'chat',
    targetUrl: 'https://api.openai.com/v1/responses',
    request: {
      id: requestId,
      provider: 'openai',
      model: 'gpt-4.1-mini',
      messages: [],
      timestamp: 1000,
    },
    response: {
      id: requestId,
      provider: 'openai',
      status: 401,
      timestamp: 1100,
      latency: 100,
    },
    timing: {
      requestStart: 1000,
      requestSent: 1010,
      responseReceived: 1090,
      responseComplete: 1100,
    },
    error: {
      type: 'invalid_request_error',
      message: 'Incorrect API key provided',
      code: 'invalid_api_key',
    },
    receivedAt: Date.now() * 1_000_000,
    ...overrides,
  };
}

describe('failed-call model attribution and pricing boundary in proxy-consumer', () => {
  beforeEach(async () => {
    await env.MODEL_PRICING.put(
      'pricing:openai:gpt-4.1-mini',
      serializeModelPricing({
        promptCostPerMillion: 400_000,
        completionCostPerMillion: 1_600_000,
        source: 'manual',
        updatedAt: 1,
      }),
    );
    await env.MODEL_PRICING.put(
      'pricing:anthropic:claude-sonnet-4-5-20250929',
      serializeModelPricing({
        promptCostPerMillion: 3_000_000,
        completionCostPerMillion: 15_000_000,
        source: 'manual',
        updatedAt: 1,
      }),
    );
  });

  afterEach(() => vi.restoreAllMocks());

  it('emits gen_ai.request.model on a 401 span without inferring gen_ai.response.model or cost', async () => {
    const root = await deliverMessage(makeMessage());

    expect(root.SpanName).toBe('chat gpt-4.1-mini');
    expect(root.StatusCode).toBe('STATUS_CODE_ERROR');
    expect(root.SpanAttributes[GEN_AI.SYSTEM]).toBe('openai');
    expect(root.SpanAttributes[GEN_AI.REQUEST_MODEL]).toBe('gpt-4.1-mini');
    expect(root.SpanAttributes[GEN_AI.RESPONSE_MODEL]).toBeUndefined();
    expect(root.SpanAttributes[GEN_AI_COST.TOTAL]).toBeUndefined();
  });

  it('never prices partial tokens on a failed stream when responseMetadata.model is absent', async () => {
    const root = await deliverMessage(
      makeMessage({
        response: {
          id: 'req-partial',
          provider: 'openai',
          status: 200,
          timestamp: 1100,
          latency: 100,
        },
        sseStreamData: {
          messages: [
            { messageStart: 1050, events: [{ type: 'content_block_delta', timestamp: 1060 }] },
          ],
        },
        tokens: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
        error: {
          type: 'stream_incomplete',
          message: 'Upstream stream ended before its terminal event',
        },
      }),
    );

    expect(root.SpanAttributes[GEN_AI.REQUEST_MODEL]).toBe('gpt-4.1-mini');
    expect(root.SpanAttributes[GEN_AI.RESPONSE_MODEL]).toBeUndefined();
    expect(root.SpanAttributes[GEN_AI_COST.TOTAL]).toBeUndefined();
  });

  it('keeps pricing on a failed stream when provider responseMetadata.model is present', async () => {
    const root = await deliverMessage(
      makeMessage({
        targetUrl: 'https://api.anthropic.com/v1/messages',
        request: {
          id: 'req-anthropic-partial',
          provider: 'anthropic',
          model: 'claude-sonnet-4-5-20250929',
          messages: [],
          timestamp: 1000,
        },
        response: {
          id: 'req-anthropic-partial',
          provider: 'anthropic',
          status: 200,
          timestamp: 1100,
          latency: 100,
        },
        sseStreamData: {
          messages: [
            {
              messageStart: 1050,
              events: [{ type: 'message_start', timestamp: 1050 }],
              metadata: { model: 'claude-sonnet-4-5-20250929' },
            },
          ],
        },
        responseMetadata: { model: 'claude-sonnet-4-5-20250929' },
        tokens: { promptTokens: 1000, completionTokens: 0, totalTokens: 1000 },
        error: { type: 'overloaded_error', message: 'Overloaded' },
      }),
    );

    expect(root.SpanAttributes[GEN_AI.REQUEST_MODEL]).toBe('claude-sonnet-4-5-20250929');
    expect(root.SpanAttributes[GEN_AI.RESPONSE_MODEL]).toBe('claude-sonnet-4-5-20250929');
    expect(root.SpanAttributes[GEN_AI_COST.TOTAL]).toBe('0.003');
  });
});
