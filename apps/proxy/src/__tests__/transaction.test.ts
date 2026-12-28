import { describe, it, expect, vi } from 'vitest';
import type { Logger } from '@trace-flow/logging';
import type { SSEStreamData } from '@trace-flow/types';
import { getProvider } from '@trace-flow/llm-providers';
import { buildTransaction, drainCapture, recordSkippedExchange } from '../transaction';
import { attachCapture } from '../pipeline/attachCapture';
import type { ProxyEnv } from '../context';
import type { AttachedCapture } from '../pipeline/attachCapture';
import type { ForwardedExchange } from '../pipeline/forwardToUpstream';

const noopLogger: Logger = {
  child: () => noopLogger,
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  flush: () => Promise.resolve(),
};

function makeDrained(opts: {
  providerId: 'openai' | 'google' | 'openrouter' | 'typesafe';
  operationName?: string;
  isSSE?: boolean;
  sseMessages?: SSEStreamData['messages'];
  responseBody?: string;
  requestBody?: string;
  responseStatus?: number;
  targetUrl?: string;
  isTruncated?: boolean;
}): Parameters<typeof buildTransaction>[0] {
  const provider = getProvider(opts.providerId);
  const isSSE = opts.isSSE ?? false;
  const sseStreamData: SSEStreamData = { messages: opts.sseMessages ?? [] };
  const response = new Response(opts.responseBody ?? '', { status: opts.responseStatus ?? 200 });
  const forwarded: ForwardedExchange = {
    validated: {
      requestId: 'req_1',
      traceId: 'trace_1',
      parentSpanId: undefined,
      traceFlags: 0,
      traceState: '',
      baggage: {},
      apiKey: 'tf_test',
      keyData: { orgId: 'org_1' },
      route: { provider },
      operationName: opts.operationName ?? 'chat',
    },
    response,
    streamToCapture: null,
    targetUrl: opts.targetUrl ?? 'https://api.openai.com/v1/chat/completions',
    requestStart: 0,
    requestSent: 0,
    responseReceived: 0,
  } as unknown as ForwardedExchange;

  const attached: AttachedCapture = {
    forwarded,
    isSSE,
    sseStreamData,
    parser: null,
    capture: {} as never,
    readable: new ReadableStream(),
    pipePromise: undefined,
  };

  return {
    attached,
    requestBody: opts.requestBody ?? '',
    responseBody: opts.responseBody ?? '',
    firstTokenReceived: undefined,
    isTruncated: opts.isTruncated ?? false,
    totalSize: 0,
    capturedSize: 0,
    responseComplete: 0,
    requestCaptureError: undefined,
    streamError: undefined,
  };
}

describe('buildTransaction', () => {
  it('parses tokens and metadata from a successful non-SSE body', () => {
    const body = JSON.stringify({
      id: 'resp_123',
      model: 'gpt-4o',
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
    const txn = buildTransaction(
      makeDrained({ providerId: 'openai', responseBody: body }),
      noopLogger,
    );
    expect(txn.tokens?.promptTokens).toBe(10);
    expect(txn.tokens?.completionTokens).toBe(5);
    expect(txn.responseMetadata?.model).toBe('gpt-4o');
    expect(txn.error).toBeUndefined();
    expect(txn.sseStreamData).toBeUndefined();
  });

  it('skips token and metadata parsing on error responses while retaining a valid requested model', () => {
    const requestBody = JSON.stringify({ model: 'gpt-4.1-mini', input: 'hello' });
    const body = JSON.stringify({ error: { message: 'oops', type: 'invalid_request_error' } });
    const txn = buildTransaction(
      makeDrained({ providerId: 'openai', requestBody, responseBody: body, responseStatus: 400 }),
      noopLogger,
    );
    expect(txn.tokens).toBeUndefined();
    expect(txn.responseMetadata).toBeUndefined();
    expect(txn.requestedModel).toBe('gpt-4.1-mini');
    expect(txn.error).toBeDefined();
    expect(txn.error?.message).toBe('oops');
  });

  it('does not retain requestedModel on successful non-decision responses', () => {
    const requestBody = JSON.stringify({ model: 'gpt-4.1-mini', input: 'hello' });
    const txn = buildTransaction(
      makeDrained({ providerId: 'openai', requestBody, responseBody: '{}', responseStatus: 200 }),
      noopLogger,
    );
    expect(txn.requestedModel).toBeUndefined();
    expect(txn.responseMetadata).toBeUndefined();
  });

  it('aggregates tokens from SSE messages instead of the response body', () => {
    const txn = buildTransaction(
      makeDrained({
        providerId: 'openai',
        isSSE: true,
        sseMessages: [
          {
            messageStart: 0,
            events: [],
            metadata: { id: 'resp_sse', model: 'gpt-4o-mini' },
            usage: { input_tokens: 8, output_tokens: 4 },
          },
        ],
      }),
      noopLogger,
    );
    expect(txn.isSSE).toBe(true);
    expect(txn.tokens?.promptTokens).toBe(8);
    expect(txn.tokens?.completionTokens).toBe(4);
    expect(txn.responseMetadata?.model).toBe('gpt-4o-mini');
    expect(txn.sseStreamData?.messages).toHaveLength(1);
  });

  it('omits sseStreamData when there are no SSE messages', () => {
    const txn = buildTransaction(
      makeDrained({ providerId: 'openai', isSSE: true, sseMessages: [] }),
      noopLogger,
    );
    expect(txn.sseStreamData).toBeUndefined();
    expect(txn.tokens).toBeUndefined();
    expect(txn.responseMetadata).toBeUndefined();
  });

  it('uses Google URL-path fallback when modelVersion is missing from body', () => {
    const body = JSON.stringify({ embedding: { values: [0.1, 0.2] } });
    const txn = buildTransaction(
      makeDrained({
        providerId: 'google',
        responseBody: body,
        targetUrl:
          'https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:embedContent',
      }),
      noopLogger,
    );
    expect(txn.responseMetadata?.model).toBe('text-embedding-004');
  });

  it('keeps requested and resolved decision models separate', () => {
    const requestBody = JSON.stringify({
      model: 'jev-latest',
      state: { model: 'customer-state' },
      questions: { usage: { type: 'noul', instructions: 'Is this urgent?' } },
    });
    const responseBody = JSON.stringify({
      model: 'jev-1.13.0',
      answers: { usage: { type: 'noul', noul: 0.8 } },
      usage: { input_tokens: 296, output_tokens: 20 },
    });

    const txn = buildTransaction(
      makeDrained({
        providerId: 'typesafe',
        operationName: 'decision',
        requestBody,
        responseBody,
        targetUrl: 'https://api.typesafe.ai/v1/systemone',
      }),
      noopLogger,
    );

    expect(txn.requestedModel).toBe('jev-latest');
    expect(txn.responseMetadata?.model).toBe('jev-1.13.0');
    expect(txn.tokens).toEqual({
      promptTokens: 296,
      uncachedInputTokens: 296,
      completionTokens: 20,
      totalTokens: 316,
    });
    expect(txn.inputMessages).toBeUndefined();
  });

  it('does not guess decision accounting from a truncated response', () => {
    const txn = buildTransaction(
      makeDrained({
        providerId: 'openrouter',
        operationName: 'decision',
        requestBody: '{"model":"~typesafe/jev-latest"}',
        responseBody: '{"usage":{"input_tokens":296,"output_tokens":',
        targetUrl: 'https://openrouter.ai/api/alpha/decisions',
        isTruncated: true,
      }),
      noopLogger,
    );

    expect(txn.requestedModel).toBe('~typesafe/jev-latest');
    expect(txn.tokens).toBeUndefined();
    expect(txn.responseMetadata).toBeUndefined();
  });

  it('parses input messages from the request body', () => {
    const requestBody = JSON.stringify({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    });
    const txn = buildTransaction(makeDrained({ providerId: 'openai', requestBody }), noopLogger);
    expect(txn.inputMessages).toBeDefined();
    expect(txn.inputMessages?.[0]?.role).toBe('user');
  });

  it('logs no payload details and continues when a provider throws on the request body', () => {
    const error = vi.fn();
    const logger: Logger = { ...noopLogger, error };
    const provider = getProvider('openai');
    const spy = vi.spyOn(provider, 'parseRequestBody').mockImplementation(() => {
      throw new Error('request-body-canary-7d3a');
    });
    try {
      const txn = buildTransaction(
        makeDrained({ providerId: 'openai', requestBody: '{}' }),
        logger,
      );
      expect(error).toHaveBeenCalledWith('proxy.request_body_parse_failed');
      expect(JSON.stringify(error.mock.calls)).not.toContain('request-body-canary-7d3a');
      expect(txn.inputMessages).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('skips input message parsing when the request body is empty', () => {
    const error = vi.fn();
    const logger: Logger = { ...noopLogger, error };
    const txn = buildTransaction(makeDrained({ providerId: 'openai', requestBody: '' }), logger);
    expect(error).not.toHaveBeenCalled();
    expect(txn.inputMessages).toBeUndefined();
  });

  it('warns on truncated responses', () => {
    const warn = vi.fn();
    const logger: Logger = { ...noopLogger, warn };
    buildTransaction(
      makeDrained({
        providerId: 'openai',
        responseBody: '{}',
        isTruncated: true,
      }),
      logger,
    );
    expect(warn).toHaveBeenCalledWith('proxy.response_truncated', expect.any(Object));
  });

  it('records interrupted response streams as explicit failed transactions', () => {
    const drained = makeDrained({
      providerId: 'openai',
      responseBody: '{"partial":',
    });
    drained.streamError = new Error('upstream stream reset');
    drained.totalSize = 11;
    drained.capturedSize = 11;

    const transaction = buildTransaction(drained, noopLogger);

    expect(transaction.responseStatus).toBe(502);
    expect(transaction.error).toEqual({
      type: 'stream_interrupted',
      message: 'Upstream response stream did not complete',
    });
    expect(transaction.responseBody).toBe('{"partial":');
    expect(transaction.responseMetadata).toBeUndefined();
  });

  it('preserves a completed upstream response when request capture fails', async () => {
    const responseBody = JSON.stringify({
      id: 'resp_123',
      model: 'gpt-4o',
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
    const provider = getProvider('openai');
    const forwarded = {
      validated: {
        requestId: 'req-capture-failure',
        traceId: 'trace-capture-failure',
        traceFlags: 1,
        traceState: '',
        baggage: {},
        apiKey: 'tf-test',
        keyData: { orgId: 'org-1' },
        route: { provider },
      },
      response: new Response(responseBody, { status: 200 }),
      streamToCapture: new ReadableStream({
        start(controller) {
          controller.error(new Error('request capture failed'));
        },
      }),
      targetUrl: 'https://api.openai.com/v1/chat/completions',
      requestStart: 0,
      requestSent: 0,
      responseReceived: 0,
    } as unknown as ForwardedExchange;
    const attached = attachCapture(forwarded);
    const clientResponse = new Response(attached.readable).text();
    const drained = await drainCapture(attached);
    attached.capture.release();
    await clientResponse;
    await attached.pipePromise;
    const error = vi.fn();

    const transaction = buildTransaction(drained, { ...noopLogger, error });

    expect(drained.requestCaptureError).toBeDefined();
    expect(drained.streamError).toBeUndefined();
    expect(transaction.responseStatus).toBe(200);
    expect(transaction.error).toBeUndefined();
    expect(transaction.tokens?.totalTokens).toBe(15);
    expect(transaction.responseMetadata?.model).toBe('gpt-4o');
    expect(transaction.isTruncated).toBe(true);
    expect(error).toHaveBeenCalledWith('proxy.request_capture_failed');
  });

  it('does not synthesize completion for an interrupted partial SSE event', async () => {
    const provider = getProvider('anthropic');
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'event: message_start\ndata: {"type":"message_start","message":{"id":"msg","model":"claude","usage":{"input_tokens":1}}}',
            ),
          );
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
    const forwarded = {
      validated: {
        requestId: 'req-sse',
        traceId: 'trace-sse',
        traceFlags: 1,
        traceState: '',
        baggage: {},
        apiKey: 'tf-test',
        keyData: { orgId: 'org-1' },
        route: { provider },
      },
      response,
      streamToCapture: null,
      targetUrl: 'https://api.anthropic.com/v1/messages',
      requestStart: 0,
      requestSent: 0,
      responseReceived: 0,
    } as unknown as ForwardedExchange;
    const attached = attachCapture(forwarded);
    const clientReader = attached.readable.getReader();
    await clientReader.read();
    attached.capture.markInterrupted(new Error('upstream reset'));

    const drained = await drainCapture(attached);
    await clientReader.cancel();
    await attached.pipePromise;

    expect(drained.streamError).toBeDefined();
    expect(attached.sseStreamData.messages).toEqual([]);
    expect(drained.responseBody).toContain('message_start');
  });

  it('keeps terminal SSE accounting after the capture cap while forwarding the full response', async () => {
    const provider = getProvider('openai');
    const event = 'data: {"choices":[{"delta":{"content":"CAPTURE_RAW_CANARY"}}]}\n\n';
    const eventCount = 5_001;
    const usageEvent =
      'data: {"choices":[],"usage":{"prompt_tokens":89,"completion_tokens":55}}\n\n';
    const doneEvent = 'data: [DONE]\n\n';
    const responseBody = `${event.repeat(eventCount)}${usageEvent}${doneEvent}`;
    const encodedEvent = new TextEncoder().encode(event);
    const encoder = new TextEncoder();
    const response = new Response(
      new ReadableStream({
        start(controller) {
          for (let index = 0; index < eventCount; index++) {
            controller.enqueue(encodedEvent);
          }
          controller.enqueue(encoder.encode(usageEvent));
          controller.enqueue(encoder.encode(doneEvent));
          controller.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
    const forwarded = {
      validated: {
        requestId: 'req-many-sse-events',
        traceId: 'trace-many-sse-events',
        traceFlags: 1,
        traceState: '',
        baggage: {},
        apiKey: 'tf-test',
        keyData: { orgId: 'org-1' },
        route: { provider },
      },
      response,
      streamToCapture: null,
      targetUrl: 'https://api.openai.com/v1/chat/completions',
      requestStart: 0,
      requestSent: 0,
      responseReceived: 0,
    } as unknown as ForwardedExchange;
    const attached = attachCapture(forwarded);
    const clientText = new Response(attached.readable).text();

    const drained = await drainCapture(attached);
    attached.capture.release();
    const [forwardedText] = await Promise.all([clientText, attached.pipePromise]);

    expect(drained.isTruncated).toBe(true);
    expect(forwardedText).toBe(responseBody);
    expect(drained.responseBody).toBe(event.repeat(5_000));
    expect(attached.capture.getCapturedChunks()).toHaveLength(5_000);
    expect(attached.sseStreamData.messages).toHaveLength(1);
    expect(attached.sseStreamData.messages[0]?.events.length).toBeLessThanOrEqual(512);
    expect(attached.sseStreamData.messages[0]?.messageStop).toEqual(expect.any(Number));
    expect(provider.aggregateSSETokens(attached.sseStreamData)).toMatchObject({
      promptTokens: 89,
      completionTokens: 55,
    });
    expect(
      attached.sseStreamData.messages[0]?.events.every(
        (eventSummary) => eventSummary.data === undefined,
      ),
    ).toBe(true);
    expect(JSON.stringify(attached.sseStreamData)).not.toContain('CAPTURE_RAW_CANARY');
  });

  it('releases skipped responses even when analytics throws', async () => {
    const provider = getProvider('openai');
    const route = { provider } as Parameters<typeof recordSkippedExchange>[2]['route'];
    const forwarded = {
      validated: {
        keyData: { orgId: 'org-1' },
        operationName: 'chat',
        route,
      },
      response: new Response('{"ok":true}', { status: 200 }),
      streamToCapture: null,
      targetUrl: 'https://api.openai.com/v1/chat/completions',
      requestStart: 0,
      requestSent: 0,
      responseReceived: 0,
    } as unknown as ForwardedExchange;
    const attached = attachCapture(forwarded);
    const responseText = new Response(attached.readable).text();
    const env = {
      ANALYTICS: {
        writeDataPoint: () => {
          throw new Error('analytics unavailable');
        },
      },
    } as unknown as ProxyEnv;

    await recordSkippedExchange(env, attached, {
      decision: { record: false, reason: 'exceeded' },
      route,
      logger: noopLogger,
    });

    await expect(responseText).resolves.toBe('{"ok":true}');
  });
});
