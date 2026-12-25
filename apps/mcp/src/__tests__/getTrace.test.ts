import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SELF } from 'cloudflare:test';

const OWNER_BEARER = '22345678-1234-4123-8123-123456789abc';
const OTHER_TENANT_BEARER = '32345678-1234-4123-8123-123456789abc';
const STORED_TRACE_ID = 'abcdef0123456789abcdef0123456789';
const MISSING_TRACE_ID = '0123456789abcdef0123456789abcdef';
const PROTOCOL_VERSION = '2026-07-28';

const NO_SPANS_SUMMARY = {
  span_count: 0,
  total_duration_ms: 0,
  total_cost_usd: 0,
  total_tokens: 0,
  error_count: 0,
  first_timestamp: 0,
  last_timestamp: 0,
};

interface ToolResponse {
  result: { isError?: boolean; content: { type: string; text: string }[] };
}

async function getTrace(bearer: string, traceId: string): Promise<ToolResponse['result']> {
  const res = await SELF.fetch('http://localhost/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'cf-connecting-ip': '203.0.113.92',
      'MCP-Protocol-Version': PROTOCOL_VERSION,
      'Mcp-Method': 'tools/call',
      'Mcp-Name': 'get_trace',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'get_trace',
        arguments: { trace_id: traceId },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
          'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
  expect(res.status).toBe(200);
  const body: ToolResponse = await res.json();
  return body.result;
}

function notFound(traceId: string) {
  return { isError: true, content: [{ type: 'text', text: `Trace not found: ${traceId}` }] };
}

describe('POST /mcp tools/call get_trace', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname.endsWith('/authorize-api-key')) {
        const isOwner = (await req.text()).includes(OWNER_BEARER);
        return Response.json({ authorized: true, userId: isOwner ? 'owner' : 'other-tenant' });
      }
      if (url.pathname.endsWith('/mcp-backend/context')) {
        const { userId } = await req.json<{ userId: string }>();
        return Response.json({
          enabled: true,
          retentionDays: 30,
          agentVisibilityDays: 366,
          apiKeys: [{ id: `${userId}-key`, name: 'App', expiresAt: Date.now() + 60_000 }],
        });
      }
      if (url.pathname.endsWith('/mcp-backend/mint')) {
        const { apiKeyIds } = await req.json<{ apiKeyIds: string[] }>();
        return Response.json({ token: `token:${apiKeyIds.join(',')}` });
      }
      if (!url.pathname.endsWith('/mcp_trace_summary.json')) return Response.json({ data: [] });
      const visible =
        req.headers.get('Authorization') === 'Bearer token:owner-key' &&
        url.searchParams.get('trace_id') === STORED_TRACE_ID;
      return Response.json({
        data: [
          visible
            ? {
                ...NO_SPANS_SUMMARY,
                span_count: 1,
                first_timestamp: 1_700_000_000_000_000_000,
                last_timestamp: 1_700_000_000_000_000_000,
              }
            : NO_SPANS_SUMMARY,
        ],
      });
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it('returns the tool error for a missing trace', async () => {
    expect(await getTrace(OWNER_BEARER, MISSING_TRACE_ID)).toMatchObject(
      notFound(MISSING_TRACE_ID),
    );
  });

  it('returns a stored trace whose metrics are all zero', async () => {
    const result = await getTrace(OWNER_BEARER, STORED_TRACE_ID);

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      status: 'ok',
      timestamp: '2023-11-14T22:13:20.000Z',
      summary: { totals: { span_count: 1, duration_ms: 0, cost_usd: 0, tokens: 0 } },
    });
  });

  it("does not reveal that another tenant's trace exists", async () => {
    expect(await getTrace(OTHER_TENANT_BEARER, STORED_TRACE_ID)).toMatchObject(
      notFound(STORED_TRACE_ID),
    );
    expect(await getTrace(OTHER_TENANT_BEARER, MISSING_TRACE_ID)).toMatchObject(
      notFound(MISSING_TRACE_ID),
    );
  });
});
