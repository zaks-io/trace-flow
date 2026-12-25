import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpBackend } from '../backend';
import { dispatchToolCall } from '../handler';
import type { ToolCallResult } from '../protocol';

const STORED_TRACE_ID = 'abcdef0123456789abcdef0123456789';
const MISSING_TRACE_ID = '0123456789abcdef0123456789abcdef';
const OWNER_KEY = 'owner-key';
const OTHER_TENANT_KEY = 'other-tenant-key';

/** `mcp_trace_summary` has no GROUP BY, so ClickHouse returns this row when no span matches. */
const NO_SPANS_SUMMARY = {
  span_count: 0,
  total_duration_ms: 0,
  total_cost_usd: 0,
  total_tokens: 0,
  error_count: 0,
  first_timestamp: 0,
  last_timestamp: 0,
};

const ZERO_METRICS_SUMMARY = {
  ...NO_SPANS_SUMMARY,
  span_count: 1,
  first_timestamp: 1_700_000_000_000_000_000,
  last_timestamp: 1_700_000_000_000_000_000,
};

function backendFor(keyId: string): McpBackend {
  return {
    mintToken: async (_scopes, apiKeyIds) => `token:${apiKeyIds.join(',')}`,
    listApiKeys: async () => [],
    resolveKeyIds: async () => ({ ok: true, keyIds: [keyId] }),
    getUserContext: async () => ({ enabled: true, retentionDays: 30, agentVisibilityDays: 366 }),
  };
}

async function callGetTrace(keyId: string, traceId: string): Promise<ToolCallResult> {
  const response = await dispatchToolCall(backendFor(keyId), 'https://api.tinybird.test', 1, {
    name: 'get_trace',
    arguments: { trace_id: traceId },
  });
  expect(response.error).toBeUndefined();
  return response.result as ToolCallResult;
}

function notFound(traceId: string): ToolCallResult {
  return { content: [{ type: 'text', text: `Trace not found: ${traceId}` }], isError: true };
}

describe('get_trace', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const visible =
        request.headers.get('Authorization') === `Bearer token:${OWNER_KEY}` &&
        url.searchParams.get('trace_id') === STORED_TRACE_ID;
      if (!url.pathname.endsWith('/mcp_trace_summary.json')) return Response.json({ data: [] });
      return Response.json({ data: [visible ? ZERO_METRICS_SUMMARY : NO_SPANS_SUMMARY] });
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it('reports a trace with no stored spans as not found', async () => {
    expect(await callGetTrace(OWNER_KEY, MISSING_TRACE_ID)).toEqual(notFound(MISSING_TRACE_ID));
  });

  it('returns a stored trace whose metrics are all zero', async () => {
    const result = await callGetTrace(OWNER_KEY, STORED_TRACE_ID);

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]!.text!)).toEqual({
      trace_id: STORED_TRACE_ID,
      status: 'ok',
      timestamp: '2023-11-14T22:13:20.000Z',
      duration_ms: 0,
      summary: { totals: { span_count: 1, duration_ms: 0, cost_usd: 0, tokens: 0 } },
    });
  });

  it("reports another tenant's trace exactly as it reports a missing one", async () => {
    expect(await callGetTrace(OTHER_TENANT_KEY, STORED_TRACE_ID)).toEqual(
      notFound(STORED_TRACE_ID),
    );
    expect(await callGetTrace(OTHER_TENANT_KEY, MISSING_TRACE_ID)).toEqual(
      notFound(MISSING_TRACE_ID),
    );
  });
});
