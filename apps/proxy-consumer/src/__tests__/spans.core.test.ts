import { describe, expect, it } from 'vitest';
import type { QueueMessage } from '@trace-flow/types';
import { buildSpans } from '../spans';
import { baseQueueMessage } from './spansTest.setup';

describe('buildSpans core trace generation', () => {
  describe('basic trace generation', () => {
    it('should generate root span with correct structure', () => {
      const traces = buildSpans(baseQueueMessage);

      expect(traces.length).toBeGreaterThanOrEqual(1);
      const rootSpan = traces[0]!;

      // OTel GenAI convention: "{gen_ai.operation.name} {model}"
      expect(rootSpan.SpanName).toBe('chat gpt-4');
      expect(rootSpan.SpanKind).toBe('SPAN_KIND_CLIENT');
      expect(rootSpan.TraceId).toBe('test-request-123');
      expect(rootSpan.ParentSpanId).toBe('');
      expect(rootSpan.ServiceName).toBe('llm-observability');
      expect(rootSpan.StatusCode).toBe('STATUS_CODE_OK');
      expect(rootSpan.StatusMessage).toBe('');
    });

    it('should set root span attributes correctly', () => {
      const traces = buildSpans(baseQueueMessage);
      const rootSpan = traces[0]!;

      expect(rootSpan.SpanAttributes).toMatchObject({
        'trace_flow.source': 'proxy',
        'gen_ai.request_id': 'test-request-123',
        'gen_ai.operation.name': 'chat',
        'gen_ai.system': 'openai',
        'gen_ai.request.model': 'gpt-4',
        'http.url': 'https://api.openai.com/v1/chat/completions',
        'http.response.status_code': '200',
      });
    });

    it('should calculate root span timing correctly', () => {
      const traces = buildSpans(baseQueueMessage);
      const rootSpan = traces[0]!;

      expect(rootSpan.Timestamp).toBe(1000 * 1000000);
      expect(rootSpan.Duration).toBe((1500 - 1000) * 1000000);
    });

    it('should include proxy overhead and upstream TTFB attributes', () => {
      const traces = buildSpans(baseQueueMessage);
      const rootSpan = traces[0]!;

      expect(rootSpan.SpanAttributes['trace_flow.proxy_overhead_ms']).toBe('100');
      expect(rootSpan.SpanAttributes['trace_flow.upstream_ttfb_ms']).toBe('50');
    });

    it('wires tier retention expiration and baggage attributes onto spans', () => {
      const receivedAt = 1_700_000_000_000_000_000;
      const hobby = buildSpans({
        ...baseQueueMessage,
        receivedAt,
        tier: 'hobby',
        baggage: { feature: 'beta' },
      });
      const pro = buildSpans({ ...baseQueueMessage, receivedAt, tier: 'pro' });
      const unlimited = buildSpans({ ...baseQueueMessage, receivedAt, tier: 'unlimited' });

      expect(hobby[0]!.TierAtIngestion).toBe('hobby');
      expect(hobby[0]!.RetentionExpiresAt).toBe(receivedAt + 7 * 86_400_000_000_000);
      expect(hobby[0]!.SpanAttributes['baggage.feature']).toBe('beta');
      expect(pro[0]!.TierAtIngestion).toBe('pro');
      expect(pro[0]!.RetentionExpiresAt).toBe(receivedAt + 30 * 86_400_000_000_000);
      expect(unlimited[0]!.TierAtIngestion).toBe('unlimited');
      expect(unlimited[0]!.RetentionExpiresAt).toBe(receivedAt + 18_250 * 86_400_000_000_000);
    });
  });

  describe('token usage', () => {
    it('records decisions without generated-text timing metrics', () => {
      const message: QueueMessage = {
        ...baseQueueMessage,
        targetUrl: 'https://api.typesafe.ai/v1/systemone',
        operationName: 'decision',
        request: {
          ...baseQueueMessage.request,
          provider: 'typesafe',
          model: 'jev-latest',
        },
        response: { ...baseQueueMessage.response, provider: 'typesafe' },
        responseMetadata: { model: 'jev-1.13.0' },
        tokens: {
          promptTokens: 296,
          uncachedInputTokens: 296,
          completionTokens: 20,
          totalTokens: 316,
          upstreamCost: 0,
        },
      };

      const traces = buildSpans(message, {
        promptCostPerMillion: 42_000,
        completionCostPerMillion: 0,
        updatedAt: Date.now(),
        source: 'default',
      });
      const rootSpan = traces[0]!;
      const outputSpan = traces[1]!;

      expect(rootSpan.SpanName).toBe('decision jev-1.13.0');
      expect(rootSpan.SpanAttributes).toMatchObject({
        'gen_ai.operation.name': 'decision',
        'gen_ai.request.model': 'jev-latest',
        'gen_ai.response.model': 'jev-1.13.0',
        'gen_ai.usage.input_tokens': '296',
        'gen_ai.usage.output_tokens': '20',
        'gen_ai.cost.total': '0.000012',
        'gen_ai.cost.upstream': '0',
      });
      expect(rootSpan.SpanAttributes['gen_ai.tokens_per_second']).toBeUndefined();
      expect(outputSpan.SpanName).toBe('gen_ai.response.decision');
      expect(outputSpan.SpanAttributes['gen_ai.content.type']).toBe('decision');
    });

    it('wires token usage, upstream cost, and cache cost attributes when present', () => {
      const message: QueueMessage = {
        ...baseQueueMessage,
        tokens: {
          promptTokens: 100,
          uncachedInputTokens: 20,
          completionTokens: 50,
          cacheReadTokens: 70,
          cacheCreationTokens: 10,
          cacheCreation5mTokens: 6,
          cacheCreation1hTokens: 4,
          reasoningTokens: 15,
          upstreamCost: 0.06713,
        },
      };

      const rootSpan = buildSpans(message, {
        promptCostPerMillion: 3_000_000,
        completionCostPerMillion: 15_000_000,
        cacheReadCostPerMillion: 300_000,
        cacheWriteCostPerMillion: 3_750_000,
        updatedAt: Date.now(),
        source: 'manual',
      })[0]!;

      expect(rootSpan.SpanAttributes).toMatchObject({
        'gen_ai.usage.input_tokens': '100',
        'gen_ai.usage.input_tokens_uncached': '20',
        'gen_ai.usage.output_tokens': '50',
        'gen_ai.usage.cache_read_input_tokens': '70',
        'gen_ai.usage.cache_creation_input_tokens': '10',
        'gen_ai.usage.cache_creation_5m_input_tokens': '6',
        'gen_ai.usage.cache_creation_1h_input_tokens': '4',
        'gen_ai.usage.reasoning_tokens': '15',
        'gen_ai.cost.upstream': '0.06713',
        'gen_ai.cost.prompt_baseline': '0.0003',
        'gen_ai.cost.cache_impact': '0.000181',
      });
    });

    it('omits absent token usage attributes', () => {
      const rootSpan = buildSpans(baseQueueMessage)[0]!;
      expect(rootSpan.SpanAttributes['gen_ai.usage.input_tokens']).toBeUndefined();
      expect(rootSpan.SpanAttributes['gen_ai.usage.output_tokens']).toBeUndefined();
    });
  });

  describe('error handling', () => {
    it('should mark root span as error when error is present', () => {
      const message: QueueMessage = {
        ...baseQueueMessage,
        response: {
          ...baseQueueMessage.response,
          status: 401,
        },
        error: {
          type: 'invalid_request_error',
          message: 'Invalid API key',
          code: 'invalid_api_key',
        },
      };

      const traces = buildSpans(message);
      const rootSpan = traces[0]!;

      expect(rootSpan.StatusCode).toBe('STATUS_CODE_ERROR');
      expect(rootSpan.StatusMessage).toBe('Invalid API key');
      expect(rootSpan.SpanAttributes['error.type']).toBe('invalid_request_error');
      expect(rootSpan.SpanAttributes['error.code']).toBe('invalid_api_key');
      expect(rootSpan.SpanAttributes['http.response.status_code']).toBe('401');
    });

    it('should handle error without code', () => {
      const message: QueueMessage = {
        ...baseQueueMessage,
        response: {
          ...baseQueueMessage.response,
          status: 500,
        },
        error: {
          type: 'server_error',
          message: 'Internal server error',
        },
      };

      const traces = buildSpans(message);
      const rootSpan = traces[0]!;

      expect(rootSpan.StatusCode).toBe('STATUS_CODE_ERROR');
      expect(rootSpan.StatusMessage).toBe('Internal server error');
      expect(rootSpan.SpanAttributes['error.type']).toBe('server_error');
      expect(rootSpan.SpanAttributes['error.code']).toBeUndefined();
    });
  });

  describe('SSE streaming responses', () => {
    it('should include TTFT attribute on root span when content_block_delta is present', () => {
      const message: QueueMessage = {
        ...baseQueueMessage,
        sseStreamData: {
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
        },
      };

      const traces = buildSpans(message);

      const rootSpan = traces.find((t) => t.SpanAttributes['gen_ai.operation.name'] !== undefined);
      expect(rootSpan).toBeDefined();
      expect(rootSpan?.SpanAttributes['gen_ai.server.time_to_first_token']).toBe(
        String(1250 - baseQueueMessage.timing.requestStart),
      );
    });

    it('should include TTFT attribute on root span when response.output_text.delta is present (Responses API)', () => {
      const message: QueueMessage = {
        ...baseQueueMessage,
        sseStreamData: {
          messages: [
            {
              messageStart: 1150,
              messageStop: 1480,
              events: [
                { type: 'response.created', timestamp: 1150, data: '{}' },
                { type: 'response.output_text.delta', timestamp: 1250, data: '{}' },
                { type: 'response.completed', timestamp: 1480, data: '{}' },
              ],
            },
          ],
        },
      };

      const traces = buildSpans(message);

      const rootSpan = traces.find((t) => t.SpanAttributes['gen_ai.operation.name'] !== undefined);
      expect(rootSpan).toBeDefined();
      expect(rootSpan?.SpanAttributes['gen_ai.server.time_to_first_token']).toBe(
        String(1250 - baseQueueMessage.timing.requestStart),
      );
    });

    it('should not include TTFT attribute when no content_block_delta present', () => {
      const message: QueueMessage = {
        ...baseQueueMessage,
        sseStreamData: {
          messages: [
            {
              messageStart: 1150,
              messageStop: 1480,
              events: [
                { type: 'message_start', timestamp: 1150, data: '{}' },
                { type: 'message_stop', timestamp: 1480, data: '{}' },
              ],
            },
          ],
        },
      };

      const traces = buildSpans(message);

      const rootSpan = traces.find((t) => t.SpanAttributes['gen_ai.operation.name'] !== undefined);
      expect(rootSpan).toBeDefined();
      expect(rootSpan?.SpanAttributes['gen_ai.server.time_to_first_token']).toBeUndefined();
    });

    it('should not generate content block spans when message is incomplete', () => {
      const message: QueueMessage = {
        ...baseQueueMessage,
        sseStreamData: {
          messages: [
            {
              messageStart: 1150,
              events: [{ type: 'message_start', timestamp: 1150, data: '{}' }],
              contentBlocks: [
                { index: 0, type: 'text', startTimestamp: 1200, stopTimestamp: 1400 },
              ],
            },
          ],
        },
      };

      const traces = buildSpans(message);

      const textSpan = traces.find((t) => t.SpanName === 'gen_ai.response.text');
      expect(textSpan).toBeUndefined();
    });
  });

  describe('span hierarchy', () => {
    it('should create correct parent-child relationships for SSE responses', () => {
      const message: QueueMessage = {
        ...baseQueueMessage,
        sseStreamData: {
          messages: [
            {
              messageStart: 1150,
              messageStop: 1480,
              events: [
                { type: 'message_start', timestamp: 1150, data: '{}' },
                { type: 'content_block_delta', timestamp: 1250, data: '{}' },
                { type: 'message_stop', timestamp: 1480, data: '{}' },
              ],
              contentBlocks: [
                { index: 0, type: 'text', startTimestamp: 1200, stopTimestamp: 1400 },
              ],
            },
          ],
        },
      };

      const traces = buildSpans(message);

      const rootSpan = traces.find((t) => t.SpanAttributes['gen_ai.operation.name'] !== undefined)!;
      const textSpan = traces.find((t) => t.SpanName === 'gen_ai.response.text')!;

      expect(rootSpan.ParentSpanId).toBe('');
      expect(textSpan.ParentSpanId).toBe(rootSpan.SpanId);
      // TTFT is now an attribute on root span, not a separate span
      expect(rootSpan.SpanAttributes['gen_ai.server.time_to_first_token']).toBeDefined();
    });

    it('should generate unique span IDs', () => {
      const traces = buildSpans(baseQueueMessage);

      const spanIds = traces.map((t) => t.SpanId);
      const uniqueSpanIds = new Set(spanIds);

      expect(uniqueSpanIds.size).toBe(spanIds.length);
    });

    it('should use same trace ID for all spans', () => {
      const traces = buildSpans(baseQueueMessage);

      const traceIds = traces.map((t) => t.TraceId);
      expect(new Set(traceIds).size).toBe(1);
      expect(traceIds[0]).toBe('test-request-123');
    });
  });

  describe('API key propagation', () => {
    it('should include API key in all spans', () => {
      const traces = buildSpans(baseQueueMessage);

      traces.forEach((trace) => {
        expect(trace.ApiKey).toBe('test-api-key');
      });
    });
  });
});
