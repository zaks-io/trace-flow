import { describe, it, expect } from 'vitest';
import { formatEventRow, type EventRow } from '../tools/getTraceEventsAction';

describe('formatEventRow', () => {
  const baseRow: EventRow = {
    TraceId: 'abcdef0123456789abcdef0123456789',
    SpanId: '1234567890abcdef',
    SpanName: 'gen_ai.request',
    event_name: 'input.text',
    event_timestamp: 1700000000000000000,
    event_attributes: JSON.stringify({ 'gen_ai.message.role': 'user', content: 'Hello' }),
    total_count: 1,
  };

  it('parses fields, nanosecond timestamp, and safe JSON attributes', () => {
    const result = formatEventRow(baseRow);
    expect(result.span_id).toBe('1234567890abcdef');
    expect(result.span_name).toBe('gen_ai.request');
    expect(result.event_name).toBe('input.text');
    expect(result.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(result.attributes).toEqual({ 'gen_ai.message.role': 'user' });
  });

  it('falls back safely for invalid timestamps and empty or invalid attributes', () => {
    expect(formatEventRow({ ...baseRow, event_timestamp: Number.NaN }).timestamp).toBe('');
    expect(formatEventRow({ ...baseRow, event_attributes: 'not valid json' }).attributes).toEqual(
      {},
    );
    expect(formatEventRow({ ...baseRow, event_attributes: '' }).attributes).toEqual({});
    expect(formatEventRow({ ...baseRow, event_attributes: '{}' }).attributes).toEqual({});
  });

  it('keeps only safe metadata attributes', () => {
    const row: EventRow = {
      ...baseRow,
      event_attributes: JSON.stringify({
        'gen_ai.message.content': 'test message',
        'gen_ai.message.role': 'assistant',
        'gen_ai.content.type': 'text',
        'gen_ai.tool.name': 'wake',
        content: 'raw body',
      }),
    };
    const result = formatEventRow(row);
    expect(result.attributes['gen_ai.message.role']).toBe('assistant');
    expect(result.attributes['gen_ai.content.type']).toBe('text');
    expect(result.attributes['gen_ai.tool.name']).toBe('wake');
    expect(result.attributes['gen_ai.message.content']).toBeUndefined();
    expect(result.attributes.content).toBeUndefined();
  });

  it('stringifies non-string safe values', () => {
    const row: EventRow = {
      ...baseRow,
      event_attributes: JSON.stringify({
        'gen_ai.message.index': 3,
        'gen_ai.response.streaming': false,
      }),
    };
    const result = formatEventRow(row);
    expect(result.attributes).toEqual({
      'gen_ai.message.index': '3',
      'gen_ai.response.streaming': 'false',
    });
  });
});
