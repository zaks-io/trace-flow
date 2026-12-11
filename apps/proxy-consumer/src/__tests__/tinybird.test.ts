import { afterEach, describe, it, expect, vi } from 'vitest';
import { insertIntoTinybird } from '../tinybird';
import type { TinybirdTrace } from '@trace-flow/types';
import { analyticsKeyId } from '@trace-flow/utils';

function successfulInsert(rows: number) {
  return {
    ok: true,
    status: 200,
    text: () => Promise.resolve(JSON.stringify({ successful_rows: rows, quarantined_rows: 0 })),
  };
}

describe('insertIntoTinybird', () => {
  const mockTrace: TinybirdTrace = {
    ReceivedAt: 1700000000000000000,
    Timestamp: 1000000000,
    TraceId: 'trace-123',
    SpanId: 'span-456',
    ParentSpanId: '',
    TraceState: '',
    SpanName: 'test.span',
    SpanKind: 'SPAN_KIND_CLIENT',
    ServiceName: 'test-service',
    ResourceAttributes: {},
    SpanAttributes: {},
    Duration: 500000,
    StatusCode: 'STATUS_CODE_OK',
    StatusMessage: '',
    ApiKey: 'test-key',
    'Events.Timestamp': [],
    'Events.Name': [],
    'Events.Attributes': [],
    'Links.TraceId': [],
    'Links.SpanId': [],
    'Links.TraceState': [],
    'Links.Attributes': [],
    TierAtIngestion: 'hobby',
    RetentionExpiresAt: 1700604800000000000,
  };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('should format traces as NDJSON', async () => {
    const mockFetch = vi.fn().mockResolvedValue(successfulInsert(2));
    vi.stubGlobal('fetch', mockFetch);

    const trace1 = { ...mockTrace, TraceId: 'trace-1' };
    const identifier = await analyticsKeyId(mockTrace.ApiKey);
    const trace2 = { ...mockTrace, TraceId: 'trace-2', ApiKey: identifier };

    await insertIntoTinybird(
      [trace1, trace2],
      'test-token',
      'otel_trace_spans',
      'https://api.tinybird.co',
    );

    const call = mockFetch.mock.calls[0];
    const body = call?.[1]?.body as string;

    expect(body).toContain('"TraceId":"trace-1"');
    expect(body).toContain('"TraceId":"trace-2"');
    expect(body.split('\n').length).toBe(2);
    expect(body).not.toContain(mockTrace.ApiKey);
    expect(body.split('\n').map((line) => JSON.parse(line).ApiKey)).toEqual([
      identifier,
      identifier,
    ]);
  });
});
