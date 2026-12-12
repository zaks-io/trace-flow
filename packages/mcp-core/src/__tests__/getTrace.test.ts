import { describe, it, expect } from 'vitest';
import { parseSpanRow, buildOutputSpan, type ParsedSpan } from '../helpers/getTrace';

describe('parseSpanRow', () => {
  const baseRow = {
    ReceivedAt: 1700000000000000000n,
    Timestamp: 1700000000000000000n,
    TraceId: 'trace123',
    SpanId: 'span123',
    ParentSpanId: 'parent123',
    SpanName: 'gen_ai.request',
    Duration: 150000000,
    StatusCode: 'STATUS_CODE_OK',
    StatusMessage: '',
    SpanAttributes: JSON.stringify({
      'gen_ai.system': 'openai',
      'gen_ai.request.model': 'gpt-4',
      'gen_ai.usage.input_tokens': 100,
      'gen_ai.usage.output_tokens': 50,
      'gen_ai.cost.input': 0.001,
      'gen_ai.cost.output': 0.002,
      'gen_ai.cost.total': 0.003,
    }),
  };

  it('parses span fields, provider/model, tokens (zero stripped), and costs', () => {
    expect(parseSpanRow(baseRow)).toMatchObject({
      span_id: 'span123',
      parent_span_id: 'parent123',
      name: 'gen_ai.request',
      status: 'ok',
      duration_ms: 150,
      provider: 'openai',
      model: 'gpt-4',
      tokens: { prompt: 100, completion: 50, total: 150 },
      cost_usd: { input: 0.001, output: 0.002, total: 0.003 },
    });
  });

  it('preserves imported canonical buckets, known zeros, and unclassified total', () => {
    const span = parseSpanRow({
      ...baseRow,
      SpanAttributes: {
        'trace_flow.source': 'imported_execution',
        'gen_ai.usage.quality': 'unclassified',
        'gen_ai.usage.input_tokens': '100',
        'gen_ai.usage.input_tokens_uncached': '80',
        'gen_ai.usage.cache_read_input_tokens': '20',
        'gen_ai.usage.cache_creation_input_tokens': '0',
        'gen_ai.usage.output_tokens': '50',
        'gen_ai.usage.output_tokens_non_reasoning': '40',
        'gen_ai.usage.reasoning_tokens': '10',
        'gen_ai.usage.unclassified_tokens': '7',
        'gen_ai.usage.total_tokens': '157',
      },
    });
    expect(buildOutputSpan(span, new Set(['tokens']))).toMatchObject({
      source: 'imported_execution',
      usage_quality: 'unclassified',
      usage_missing: false,
      tokens: {
        prompt: 100,
        uncached_input: 80,
        cached: 20,
        cache_creation: 0,
        completion: 50,
        non_reasoning: 40,
        reasoning: 10,
        unclassified: 7,
        total: 157,
      },
    });
  });

  it('marks imported missing usage without inventing zero buckets', () => {
    const span = parseSpanRow({
      ...baseRow,
      SpanAttributes: {
        'trace_flow.source': 'imported_execution',
        'gen_ai.usage.missing': 'true',
      },
    });
    const output = buildOutputSpan(span, new Set(['tokens']));
    expect(output).toMatchObject({ source: 'imported_execution', usage_missing: true });
    expect(output).not.toHaveProperty('tokens');
    expect(output).not.toHaveProperty('usage_quality');
  });

  it('omits tokens and cost when attributes are empty', () => {
    const result = parseSpanRow({ ...baseRow, SpanAttributes: '{}' });
    expect(result.tokens).toBeUndefined();
    expect(result.cost_usd).toBeUndefined();
  });

  it('converts error status code', () => {
    const row = { ...baseRow, StatusCode: 'STATUS_CODE_ERROR' };
    const result = parseSpanRow(row);
    expect(result.status).toBe('error');
  });

  it('preserves unset status code', () => {
    const row = { ...baseRow, StatusCode: 'STATUS_CODE_UNSET' };
    const result = parseSpanRow(row);
    expect(result.status).toBe('unset');
  });

  it('treats missing status code as unset', () => {
    const row = { ...baseRow, StatusCode: undefined };
    const result = parseSpanRow(row);
    expect(result.status).toBe('unset');
  });

  it('rejects unrecognised status codes', () => {
    const row = { ...baseRow, StatusCode: 'STATUS_CODE_EROR' };
    expect(() => parseSpanRow(row)).toThrow('STATUS_CODE_EROR');
  });

  it('extracts baggage attributes', () => {
    const row = {
      ...baseRow,
      SpanAttributes: JSON.stringify({
        'baggage.userId': 'user123',
        'baggage.sessionId': 'session456',
        'gen_ai.system': 'openai',
      }),
    };
    const result = parseSpanRow(row);
    expect(result.baggage).toEqual({ userId: 'user123', sessionId: 'session456' });
  });

  it('handles object attributes (not just JSON string)', () => {
    const row = {
      ...baseRow,
      SpanAttributes: {
        'gen_ai.system': 'anthropic',
        'gen_ai.request.model': 'claude-3',
      },
    };
    const result = parseSpanRow(row);
    expect(result.provider).toBe('anthropic');
    expect(result.model).toBe('claude-3');
  });

  it('falls back safely for malformed attribute JSON', () => {
    const result = parseSpanRow({ ...baseRow, SpanAttributes: 'not json' });
    expect(result.provider).toBeUndefined();
    expect(result.tokens).toBeUndefined();
  });

  it('falls back safely for invalid numeric fields', () => {
    const result = parseSpanRow({ ...baseRow, Timestamp: 'bad', Duration: 'bad' });
    expect(result.timestamp).toBeUndefined();
    expect(result.duration_ms).toBe(0);
  });

  it('preserves zero TTFT values', () => {
    const result = parseSpanRow({
      ...baseRow,
      SpanAttributes: JSON.stringify({ 'gen_ai.server.time_to_first_token': 0 }),
    });
    expect(result.time_to_first_token_ms).toBe(0);
  });
});

describe('buildOutputSpan', () => {
  const span: ParsedSpan = {
    span_id: '123',
    parent_span_id: 'parent123',
    name: 'gen_ai.request',
    timestamp: '2024-01-01T00:00:00Z',
    duration_ms: 100,
    status: 'ok',
    status_message: 'Success',
    provider: 'openai',
    model: 'gpt-4',
    target_url: 'https://api.openai.com',
    http_status: '200',
    tokens: { prompt: 10, completion: 5, total: 15 },
    cost_usd: { input: 0.001, output: 0.002, total: 0.003 },
    time_to_first_token_ms: 50,
    baggage: { userId: 'user123' },
    operation: 'chat',
  };

  it('includes base fields by default', () => {
    const result = buildOutputSpan(span, new Set());
    expect(result.span_id).toBe('123');
    expect(result.name).toBe('gen_ai.request');
    expect(result.duration_ms).toBe(100);
    expect(result.status).toBe('ok');
    expect(result.timestamp).toBeDefined();
  });

  it('omits timestamp when unavailable', () => {
    const result = buildOutputSpan({ ...span, timestamp: undefined }, new Set());
    expect(result.timestamp).toBeUndefined();
    expect(result).not.toHaveProperty('timestamp');
  });

  it('excludes optional fields when not expanded', () => {
    const result = buildOutputSpan(span, new Set());
    expect(result.provider).toBeUndefined();
    expect(result.model).toBeUndefined();
    expect(result.tokens).toBeUndefined();
    expect(result.cost_usd).toBeUndefined();
    expect(result.baggage).toBeUndefined();
  });

  it('includes requested expanded fields while excluding unrequested ones', () => {
    expect(
      buildOutputSpan(
        span,
        new Set([
          'parent',
          'status_message',
          'provider',
          'model',
          'url',
          'http',
          'tokens',
          'costs',
          'ttft',
          'baggage',
        ]),
      ),
    ).toMatchObject({
      parent_span_id: 'parent123',
      status_message: 'Success',
      provider: 'openai',
      model: 'gpt-4',
      target_url: 'https://api.openai.com',
      http_status: '200',
      tokens: { prompt: 10, completion: 5, total: 15 },
      cost_usd: { input: 0.001, output: 0.002, total: 0.003 },
      time_to_first_token_ms: 50,
      baggage: { userId: 'user123' },
    });

    const partial = buildOutputSpan(span, new Set(['provider', 'model', 'tokens']));
    expect(partial.provider).toBe('openai');
    expect(partial.model).toBe('gpt-4');
    expect(partial.tokens).toBeDefined();
    expect(partial.cost_usd).toBeUndefined();

    expect(
      buildOutputSpan({ ...span, time_to_first_token_ms: 0 }, new Set(['ttft']))
        .time_to_first_token_ms,
    ).toBe(0);
  });

  it('does not include optional fields when value is undefined', () => {
    const spanWithoutOptionals: ParsedSpan = {
      span_id: '123',
      parent_span_id: undefined,
      name: 'test',
      timestamp: '2024-01-01T00:00:00Z',
      duration_ms: 100,
      status: 'ok',
      status_message: undefined,
      provider: undefined,
      model: undefined,
      target_url: undefined,
      http_status: undefined,
      tokens: undefined,
      cost_usd: undefined,
      time_to_first_token_ms: undefined,
      baggage: undefined,
      operation: undefined,
    };

    const result = buildOutputSpan(spanWithoutOptionals, new Set(['provider', 'model', 'tokens']));
    expect(result.provider).toBeUndefined();
    expect(result.model).toBeUndefined();
    expect(result.tokens).toBeUndefined();
  });
});
