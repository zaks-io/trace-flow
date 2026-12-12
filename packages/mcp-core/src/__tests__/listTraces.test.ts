import { describe, it, expect } from 'vitest';
import { formatTraceRow, type TraceRow } from '../tools/listTracesAction';

describe('formatTraceRow', () => {
  const baseRow: TraceRow = {
    trace_id: 'abcdef0123456789abcdef0123456789',
    timestamp: '2024-01-15T10:30:00Z',
    duration_ms: 150,
    status: 'ok',
    provider: 'openai',
    model: 'gpt-4',
    prompt_tokens: 100,
    completion_tokens: 50,
    total_tokens: 150,
    cost_usd: 0.003,
    total_count: 1,
  };

  it('maps fields, non-zero tokens, and positive cost', () => {
    expect(formatTraceRow(baseRow)).toEqual({
      trace_id: 'abcdef0123456789abcdef0123456789',
      timestamp: '2024-01-15T10:30:00Z',
      duration_ms: 150,
      status: 'ok',
      provider: 'openai',
      model: 'gpt-4',
      tokens: { prompt: 100, completion: 50, total: 150 },
      cost_usd: 0.003,
    });
  });

  it('strips zero token counts and omits tokens when all are zero', () => {
    expect(
      formatTraceRow({ ...baseRow, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 })
        .tokens,
    ).toBeUndefined();
    expect(
      formatTraceRow({ ...baseRow, prompt_tokens: 100, completion_tokens: 0, total_tokens: 100 })
        .tokens,
    ).toEqual({ prompt: 100, total: 100 });
  });

  it('omits cost_usd when zero or negative', () => {
    expect(formatTraceRow({ ...baseRow, cost_usd: 0 }).cost_usd).toBeUndefined();
    expect(formatTraceRow({ ...baseRow, cost_usd: -0.001 }).cost_usd).toBeUndefined();
  });
});
