import { describe, it, expect } from 'vitest';
import type { LLMTokenUsage, QueueMessage } from '@trace-flow/types';
import {
  requestAttributes,
  tokenAttributes,
  costAttributes,
  upstreamCostAttribute,
  responseMetadataAttributes,
  timingAttributes,
  inputMessageEvents,
  outputBlockEvents,
  contentBlockSpanAttributes,
  toolCallBracketEvents,
} from '../index';

describe('requestAttributes', () => {
  it('scrubs the http.url attribute for legacy queue messages', () => {
    const message: QueueMessage = {
      requestId: 'request-1',
      apiKey: 'key-id',
      targetUrl: 'https://user:pass@api.openai.com/v1/chat/completions?key=secret-value#frag',
      request: { id: 'request-1', provider: 'openai', model: 'gpt-4o', messages: [], timestamp: 0 },
      response: { id: 'request-1', provider: 'openai', status: 200, timestamp: 1, latency: 1 },
      timing: {
        requestStart: 0,
        requestSent: 0,
        responseReceived: 1,
        firstTokenReceived: undefined,
        responseComplete: 1,
      },
      receivedAt: 1,
    };

    expect(
      requestAttributes(message, { isStreaming: false, operationName: 'chat' })['http.url'],
    ).toBe('https://api.openai.com/v1/chat/completions');
  });
});

describe('tokenAttributes', () => {
  it('preserves explicit zero fields while omitting undefined ones', () => {
    const tokens: LLMTokenUsage = {
      promptTokens: 100,
      completionTokens: 0,
      reasoningTokens: 0,
    };
    expect(tokenAttributes(tokens)).toEqual({
      'gen_ai.usage.input_tokens': '100',
      'gen_ai.usage.output_tokens': '0',
      'gen_ai.usage.reasoning_tokens': '0',
    });
  });
});

describe('costAttributes', () => {
  it('emits input/output/total/baseline/impact unconditionally; cache + reasoning only when > 0', () => {
    const attrs = costAttributes({
      inputCostMicrodollars: 1000,
      outputCostMicrodollars: 2000,
      cacheReadCostMicrodollars: 500,
      cacheWriteCostMicrodollars: 0,
      reasoningCostMicrodollars: 0,
      promptBaselineCostMicrodollars: 1500,
      cacheImpactCostMicrodollars: 500,
      totalCostMicrodollars: 3500,
    });
    expect(attrs).toEqual({
      'gen_ai.cost.input': '0.001',
      'gen_ai.cost.output': '0.002',
      'gen_ai.cost.total': '0.0035',
      'gen_ai.cost.cache_read': '0.0005',
      'gen_ai.cost.prompt_baseline': '0.0015',
      'gen_ai.cost.cache_impact': '0.0005',
    });
  });
});

describe('upstreamCostAttribute', () => {
  it('stringifies provider dollars without microdollar rounding', () => {
    expect(upstreamCostAttribute(0.0042)).toEqual({ 'gen_ai.cost.upstream': '0.0042' });
    expect(upstreamCostAttribute(1e-7)).toEqual({ 'gen_ai.cost.upstream': '1e-7' });
  });
  it('returns empty when undefined', () => {
    expect(upstreamCostAttribute(undefined)).toEqual({});
  });
});

describe('responseMetadataAttributes', () => {
  it('maps legacy refusal: null to false and non-empty reasoning to true', () => {
    expect(
      responseMetadataAttributes({
        refusal: null,
        reasoning: 'thinking...',
        hasLogprobs: false,
      }),
    ).toEqual({
      'gen_ai.has_logprobs': 'false',
      'gen_ai.has_refusal': 'false',
      'gen_ai.has_reasoning': 'true',
    });
  });
});

describe('timingAttributes', () => {
  it('emits proxy_overhead + upstream_ttfb; tokens_per_second from generation duration', () => {
    const attrs = timingAttributes(
      {
        requestStart: 0,
        requestSent: 10,
        responseReceived: 50,
        firstTokenReceived: 60,
        responseComplete: 1060,
      },
      { completionTokens: 100 },
    );
    expect(attrs['trace_flow.proxy_overhead_ms']).toBe('10');
    expect(attrs['trace_flow.upstream_ttfb_ms']).toBe('40');
    expect(attrs['gen_ai.tokens_per_second']).toBe('100.00');
  });

  it('falls back to full request latency for single-chunk responses', () => {
    const attrs = timingAttributes(
      {
        requestStart: 0,
        requestSent: 100,
        responseReceived: 200,
        firstTokenReceived: 1100,
        responseComplete: 1100,
      },
      { completionTokens: 1000 },
    );
    expect(attrs['gen_ai.tokens_per_second']).toBe('1000.00');
  });

  it('skips tokens_per_second when no completion tokens', () => {
    const attrs = timingAttributes({
      requestStart: 0,
      requestSent: 10,
      responseReceived: 50,
      responseComplete: 100,
    });
    expect(attrs['gen_ai.tokens_per_second']).toBeUndefined();
  });
});

describe('inputMessageEvents', () => {
  it('emits a single event for system messages', () => {
    const events = inputMessageEvents(
      [{ role: 'system', index: 0, contentBlocks: [{ index: 0, type: 'text' }] }],
      1000,
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.name).toBe('input.system');
  });

  it('emits one event per content block for user/assistant messages', () => {
    const events = inputMessageEvents(
      [
        {
          role: 'user',
          index: 0,
          contentBlocks: [
            { index: 0, type: 'text' },
            { index: 1, type: 'tool_use', toolUseId: 't1', toolName: 'search' },
          ],
        },
      ],
      1000,
    );
    expect(events.map((e) => e.name)).toEqual(['input.text', 'input.tool_use']);
    expect(events[1]?.attributes['gen_ai.tool.id']).toBe('t1');
    expect(events[1]?.attributes['gen_ai.tool.name']).toBe('search');
  });
});

describe('outputBlockEvents', () => {
  it('uses block stopTimestamp when available, falls back otherwise', () => {
    const events = outputBlockEvents(
      [
        { index: 0, type: 'text', startTimestamp: 100, stopTimestamp: 200 },
        { index: 1, type: 'tool_use', startTimestamp: 300, toolUseId: 't1', toolName: 'go' },
      ],
      999,
    );
    expect(events[0]?.timestampMs).toBe(200);
    expect(events[1]?.timestampMs).toBe(999);
    expect(events[1]?.attributes['gen_ai.tool.id']).toBe('t1');
  });
});

describe('contentBlockSpanAttributes', () => {
  it('computes unified message index inputMessageCount + messageIndex*100 + blockIndex', () => {
    const attrs = contentBlockSpanAttributes(
      { index: 3, type: 'text', startTimestamp: 0 },
      2,
      'req-1',
      5,
    );
    // 5 + 2*100 + 3 = 208
    expect(attrs['gen_ai.message.index']).toBe('208');
  });
});

describe('toolCallBracketEvents', () => {
  it('emits start + end for tool_use with stopTimestamp', () => {
    const events = toolCallBracketEvents({
      index: 0,
      type: 'tool_use',
      startTimestamp: 100,
      stopTimestamp: 200,
      toolUseId: 't1',
      toolName: 'go',
    });
    expect(events.map((e) => e.name)).toEqual(['tool_call.start', 'tool_call.end']);
  });

  it('emits nothing for non-tool_use blocks', () => {
    expect(
      toolCallBracketEvents({ index: 0, type: 'text', startTimestamp: 0, stopTimestamp: 1 }),
    ).toEqual([]);
  });
});
