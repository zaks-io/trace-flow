import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeTraceFlowTool, type McpBackend, type TraceFlowToolEntry } from '../index';

function createBackend(overrides: Partial<McpBackend> = {}): McpBackend {
  return {
    mintToken: vi.fn(async () => 'tb-token'),
    listApiKeys: vi.fn(async () => []),
    resolveKeyIds: vi.fn(async () => ({ ok: true as const, keyIds: [] })),
    getUserContext: vi.fn(async () => ({
      enabled: true,
      retentionDays: 30,
      agentVisibilityDays: 366,
    })),
    ...overrides,
  };
}

describe('executeTraceFlowTool', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns typed results directly without JSON-RPC envelopes', async () => {
    const backend = createBackend({
      listApiKeys: vi.fn(async () => [
        { id: 'key-1', name: 'Production', expiresAt: Date.now() + 60_000 },
      ]),
    });

    const outcome = await executeTraceFlowTool({
      backend,
      tinybirdBaseUrl: 'https://api.tinybird.test',
      surface: 'mcp',
      tool: { name: 'list_api_keys', arguments: {} },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome).not.toHaveProperty('jsonrpc');
    expect(outcome).not.toHaveProperty('id');
    expect(JSON.parse(outcome.result.content[0]!.text!)).toMatchObject({
      api_keys: [{ id: 'key-1', name: 'Production' }],
      total: 1,
    });
  });

  it('fails closed when a tool is excluded from the requested surface', async () => {
    const analystOnlyHandler = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'analyst-result' }],
    }));
    const unexposedHandler = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'never' }],
    }));
    const registry: readonly TraceFlowToolEntry[] = [
      {
        kind: 'query',
        definition: {
          name: 'analyst_only_tool',
          inputSchema: { type: 'object', properties: {} },
        },
        surfaces: ['analyst'],
        handler: analystOnlyHandler,
      },
      {
        kind: 'query',
        definition: {
          name: 'unexposed_tool',
          inputSchema: { type: 'object', properties: {} },
        },
        surfaces: [],
        handler: unexposedHandler,
      },
    ];

    const backend = createBackend();

    const listKeysOnAnalyst = await executeTraceFlowTool({
      backend,
      tinybirdBaseUrl: 'https://api.tinybird.test',
      surface: 'analyst',
      tool: { name: 'list_api_keys' },
    });
    expect(listKeysOnAnalyst).toEqual({
      ok: false,
      code: 'unknown_tool',
      message: 'Unknown tool: list_api_keys',
    });

    const analystOnlyOnMcp = await executeTraceFlowTool({
      backend,
      tinybirdBaseUrl: 'https://api.tinybird.test',
      surface: 'mcp',
      tool: { name: 'analyst_only_tool' },
      registry,
    });
    expect(analystOnlyOnMcp).toEqual({
      ok: false,
      code: 'unknown_tool',
      message: 'Unknown tool: analyst_only_tool',
    });

    const unexposedOnAnalyst = await executeTraceFlowTool({
      backend,
      tinybirdBaseUrl: 'https://api.tinybird.test',
      surface: 'analyst',
      tool: { name: 'unexposed_tool' },
      registry,
    });
    expect(unexposedOnAnalyst).toEqual({
      ok: false,
      code: 'unknown_tool',
      message: 'Unknown tool: unexposed_tool',
    });

    const protoKey = await executeTraceFlowTool({
      backend,
      tinybirdBaseUrl: 'https://api.tinybird.test',
      surface: 'mcp',
      tool: { name: 'toString' },
    });
    expect(protoKey).toEqual({
      ok: false,
      code: 'unknown_tool',
      message: 'Unknown tool: toString',
    });

    expect(backend.getUserContext).not.toHaveBeenCalled();
    expect(analystOnlyHandler).not.toHaveBeenCalled();
    expect(unexposedHandler).not.toHaveBeenCalled();

    const analystOnlyOnAnalyst = await executeTraceFlowTool({
      backend,
      tinybirdBaseUrl: 'https://api.tinybird.test',
      surface: 'analyst',
      tool: { name: 'analyst_only_tool' },
      registry,
    });
    expect(analystOnlyOnAnalyst).toEqual({
      ok: true,
      result: { content: [{ type: 'text', text: 'analyst-result' }] },
    });
    expect(analystOnlyHandler).toHaveBeenCalledOnce();
  });

  it('rejects missing tool names and disabled users', async () => {
    const backend = createBackend({
      getUserContext: vi.fn(async () => ({
        enabled: false,
        retentionDays: 30,
        agentVisibilityDays: 366,
      })),
    });

    expect(
      await executeTraceFlowTool({
        backend,
        tinybirdBaseUrl: 'https://api.tinybird.test',
        surface: 'analyst',
        tool: { name: '' },
      }),
    ).toEqual({
      ok: false,
      code: 'missing_tool_name',
      message: 'Missing tool name',
    });

    expect(
      await executeTraceFlowTool({
        backend,
        tinybirdBaseUrl: 'https://api.tinybird.test',
        surface: 'analyst',
        tool: { name: 'describe_agent_analytics', arguments: { include_values: false } },
      }),
    ).toEqual({
      ok: false,
      code: 'user_disabled',
      message: 'User not found or not enabled',
    });
    expect(backend.resolveKeyIds).not.toHaveBeenCalled();
  });

  it('disallows api_key_ids filtering on the analyst surface before key resolution', async () => {
    const backend = createBackend();

    const outcome = await executeTraceFlowTool({
      backend,
      tinybirdBaseUrl: 'https://api.tinybird.test',
      surface: 'analyst',
      tool: { name: 'list_traces', arguments: { api_key_ids: ['key-1'] } },
    });

    expect(outcome).toEqual({
      ok: false,
      code: 'invalid_api_key_ids',
      message: 'api_key_ids is not supported on the analyst surface',
    });
    expect(backend.resolveKeyIds).not.toHaveBeenCalled();
  });

  it('returns matching results on MCP and Analyst for shared tools and tool-level validation errors', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_791_589_690_000);
    const backend = createBackend();

    const [mcpSuccess, analystSuccess] = await Promise.all([
      executeTraceFlowTool({
        backend,
        tinybirdBaseUrl: 'https://api.tinybird.test',
        surface: 'mcp',
        tool: { name: 'describe_agent_analytics', arguments: { include_values: false } },
      }),
      executeTraceFlowTool({
        backend,
        tinybirdBaseUrl: 'https://api.tinybird.test',
        surface: 'analyst',
        tool: { name: 'describe_agent_analytics', arguments: { include_values: false } },
      }),
    ]);

    expect(mcpSuccess).toEqual(analystSuccess);
    expect(mcpSuccess.ok).toBe(true);

    const [mcpToolError, analystToolError] = await Promise.all([
      executeTraceFlowTool({
        backend,
        tinybirdBaseUrl: 'https://api.tinybird.test',
        surface: 'mcp',
        tool: { name: 'get_trace', arguments: { trace_id: 'not-a-valid-hex-id' } },
      }),
      executeTraceFlowTool({
        backend,
        tinybirdBaseUrl: 'https://api.tinybird.test',
        surface: 'analyst',
        tool: { name: 'get_trace', arguments: { trace_id: 'not-a-valid-hex-id' } },
      }),
    ]);

    expect(mcpToolError).toEqual(analystToolError);
    expect(mcpToolError).toMatchObject({
      ok: true,
      result: { isError: true },
    });
  });

  it('passes protocolVersion and resolved key filters on MCP', async () => {
    const handler = vi.fn(async (ctx, keys, args, visibility) => ({
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            protocolVersion: ctx.protocolVersion,
            keys,
            args,
            visibility,
          }),
        },
      ],
    }));
    const registry: readonly TraceFlowToolEntry[] = [
      {
        kind: 'query',
        definition: {
          name: 'probe_tool',
          inputSchema: { type: 'object', properties: {} },
        },
        surfaces: ['mcp'],
        handler,
      },
    ];
    const backend = createBackend({
      resolveKeyIds: vi.fn(async (requested) => ({
        ok: true as const,
        keyIds: requested ?? ['all-1'],
      })),
    });

    const outcome = await executeTraceFlowTool({
      backend,
      tinybirdBaseUrl: 'https://api.tinybird.test',
      surface: 'mcp',
      tool: { name: 'probe_tool', arguments: { api_key_ids: ['key-2'], limit: 5 } },
      protocolVersion: '2026-07-28',
      registry,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(JSON.parse(outcome.result.content[0]!.text!)).toEqual({
      protocolVersion: '2026-07-28',
      keys: ['key-2'],
      args: { api_key_ids: ['key-2'], limit: 5 },
      visibility: { retentionDays: 30, agentVisibilityDays: 366 },
    });
  });
});
