import { describe, it, expect } from 'vitest';
import { createQueueMessage } from '../queue';

describe('createQueueMessage', () => {
  const baseParams = {
    requestId: 'test-123',
    traceId: 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6',
    apiKey: 'api-key-123',
    targetUrl: 'https://api.openai.com/v1/chat/completions',
    responseStatus: 200,
    requestStart: 1000,
    requestSent: 1100,
    responseReceived: 1150,
    firstTokenReceived: 1200,
    responseComplete: 1500,
    latency: 500,
    tokens: {
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
    },
    error: undefined,
    receivedAt: 1000000000000000, // Nanoseconds
  };

  it('should create queue message with all required fields', () => {
    const result = createQueueMessage(baseParams);

    expect(result).toMatchObject({
      requestId: 'test-123',
      traceId: 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6',
      apiKey: 'api-key-123',
      targetUrl: 'https://api.openai.com/v1/chat/completions',
      tokens: {
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
      },
      error: undefined,
      receivedAt: 1000000000000000,
      timing: {
        requestStart: 1000,
        requestSent: 1100,
        responseReceived: 1150,
        firstTokenReceived: 1200,
        responseComplete: 1500,
      },
      request: {
        id: 'test-123',
        provider: 'openai',
        model: 'unknown',
        messages: [],
        timestamp: 1000,
      },
      response: {
        id: 'test-123',
        provider: 'openai',
        status: 200,
        timestamp: 1500,
        latency: 500,
      },
    });
  });

  it('strips query strings, fragments, and userinfo from the queued target URL', () => {
    const result = createQueueMessage({
      ...baseParams,
      targetUrl: 'https://user:pass@api.openai.com/v1/chat/completions?key=secret-value#frag',
    });

    expect(result.targetUrl).toBe(baseParams.targetUrl);
    expect(result.request.provider).toBe('openai');
  });

  it('should include SSE stream data when provided and non-empty', () => {
    const sseStreamData = {
      messages: [
        {
          messageStart: 1150,
          messageStop: 1480,
          events: [
            { type: 'message_start', timestamp: 1150 },
            { type: 'content_block_delta', timestamp: 1250 },
            { type: 'message_stop', timestamp: 1480 },
          ],
          usage: {
            input_tokens: 100,
            output_tokens: 50,
          },
        },
      ],
    };

    const params = {
      ...baseParams,
      sseStreamData,
    };

    const result = createQueueMessage(params);

    expect(result.sseStreamData).toEqual(sseStreamData);
  });

  it('strips raw SSE data and reasoning/refusal text from queue metadata', () => {
    const canary = 'sse-queue-canary-7f5f8b';
    const rawSseStreamData = {
      messages: [
        {
          messageStart: 1,
          events: [{ type: 'content_block_delta', timestamp: 2, data: canary }],
          metadata: { refusal: canary, reasoning: canary },
        },
      ],
    } as unknown as Parameters<typeof createQueueMessage>[0]['sseStreamData'];
    const result = createQueueMessage({
      ...baseParams,
      sseStreamData: rawSseStreamData,
      responseMetadata: { refusal: canary, reasoning: canary },
    });

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(canary);
    expect(result.sseStreamData?.messages[0]?.events[0]).toEqual({
      type: 'content_block_delta',
      timestamp: 2,
    });
    expect(result.responseMetadata).toMatchObject({
      hasRefusal: true,
      hasReasoning: true,
    });
    expect(result.responseMetadata).not.toHaveProperty('refusal');
    expect(result.responseMetadata).not.toHaveProperty('reasoning');
  });

  it('should exclude SSE stream data when messages array is empty', () => {
    const params = {
      ...baseParams,
      sseStreamData: { messages: [] },
    };

    const result = createQueueMessage(params);

    expect(result.sseStreamData).toBeUndefined();
  });

  it('uses responseMetadata.model when present (Google embed URL fallback)', () => {
    // Simulates capture.ts having backfilled responseMetadata.model from the URL path
    // for a Google embedContent request, since embed responses lack modelVersion.
    const result = createQueueMessage({
      ...baseParams,
      targetUrl:
        'https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:embedContent',
      responseMetadata: { model: 'text-embedding-004' },
    });

    expect(result.request.provider).toBe('google');
    expect(result.request.model).toBe('text-embedding-004');
    expect(result.responseMetadata).toEqual({ model: 'text-embedding-004' });
  });

  it('preserves a requested decision alias separately from the resolved model', () => {
    const result = createQueueMessage({
      ...baseParams,
      targetUrl: 'https://api.typesafe.ai/v1/systemone',
      operationName: 'decision',
      requestedModel: 'jev-latest',
      responseMetadata: { model: 'jev-1.13.0' },
    });

    expect(result.request).toMatchObject({ provider: 'typesafe', model: 'jev-latest' });
    expect(result.responseMetadata).toEqual({ model: 'jev-1.13.0' });
    expect(result.operationName).toBe('decision');
  });

  it('keeps existing chat attribution on the resolved model', () => {
    const result = createQueueMessage({
      ...baseParams,
      operationName: 'chat',
      requestedModel: 'gpt-4o',
      responseMetadata: { model: 'gpt-4o-2024-08-06' },
    });
    expect(result.request.model).toBe('gpt-4o-2024-08-06');
  });

  it('does not use requestedModel on a 2xx non-decision call when responseMetadata is absent', () => {
    const result = createQueueMessage({
      ...baseParams,
      operationName: 'chat',
      responseStatus: 200,
      requestedModel: 'gpt-4.1-mini',
      responseMetadata: undefined,
    });
    expect(result.request.model).toBe('unknown');
    expect(result.responseMetadata).toBeUndefined();
  });

  it('falls back to a sanitized requestedModel on failed calls when responseMetadata omits one', () => {
    const result = createQueueMessage({
      ...baseParams,
      operationName: 'chat',
      responseStatus: 401,
      tokens: undefined,
      requestedModel: 'gpt-4.1-mini',
      error: { type: 'invalid_request_error', message: 'Invalid API key' },
      responseMetadata: undefined,
    });
    expect(result.request.model).toBe('gpt-4.1-mini');
    expect(result.responseMetadata).toBeUndefined();
  });

  it('prefers provider responseMetadata.model over requestedModel on mid-stream errors', () => {
    const result = createQueueMessage({
      ...baseParams,
      operationName: 'chat',
      responseStatus: 200,
      requestedModel: 'claude-sonnet-4-5',
      responseMetadata: { model: 'claude-sonnet-4-5-20250929' },
      error: { type: 'overloaded_error', message: 'Overloaded' },
    });
    expect(result.request.model).toBe('claude-sonnet-4-5-20250929');
    expect(result.responseMetadata).toEqual({ model: 'claude-sonnet-4-5-20250929' });
  });

  it.each([
    'm'.repeat(129),
    'sk-proj-1234567890abcdefghij',
    'tf_1234567890abcdef',
    'user@example.com',
    'https://user:pass@api.openai.com/v1',
    'gpt-4.1-mini with spaces',
    '   ',
  ])('rejects invalid or sensitive requestedModel %j on failed calls', (unsafeModel) => {
    const result = createQueueMessage({
      ...baseParams,
      operationName: 'chat',
      responseStatus: 401,
      tokens: undefined,
      requestedModel: unsafeModel,
      error: { type: 'invalid_request_error', message: 'Unauthorized' },
      responseMetadata: undefined,
    });
    expect(result.request.model).toBe('unknown');
    expect(JSON.stringify(result)).not.toContain(unsafeModel);
  });
});
