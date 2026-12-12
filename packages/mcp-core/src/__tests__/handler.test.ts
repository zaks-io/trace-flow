import { afterEach, describe, it, expect, vi } from 'vitest';
import { handleToolsList, dispatchToolCall } from '../handler';
import { getTraceFlowToolDefinitions } from '../tools/registry';
import { resolveApiKeyIds, type McpBackend } from '../backend';
import { JsonRpcErrorCode } from '../protocol';

describe('resolveApiKeyIds', () => {
  const allKeys = [
    { id: 'key-1', name: null, expiresAt: Number.MAX_SAFE_INTEGER },
    { id: 'key-2', name: null, expiresAt: Number.MAX_SAFE_INTEGER },
    { id: 'key-3', name: null, expiresAt: Number.MAX_SAFE_INTEGER },
  ];

  it('returns all ids when requestedIds is undefined', () => {
    expect(resolveApiKeyIds(allKeys, undefined)).toEqual({
      ok: true,
      keyIds: ['key-1', 'key-2', 'key-3'],
    });
  });

  it('returns all ids when requestedIds is empty', () => {
    expect(resolveApiKeyIds(allKeys, [])).toEqual({
      ok: true,
      keyIds: ['key-1', 'key-2', 'key-3'],
    });
  });

  it('returns only matching ids when valid IDs provided', () => {
    expect(resolveApiKeyIds(allKeys, ['key-1', 'key-3'])).toEqual({
      ok: true,
      keyIds: ['key-1', 'key-3'],
    });
  });

  it('dedupes requested ids while preserving order', () => {
    expect(resolveApiKeyIds(allKeys, ['key-2', 'key-1', 'key-2'])).toEqual({
      ok: true,
      keyIds: ['key-2', 'key-1'],
    });
  });

  it('returns single matching id', () => {
    expect(resolveApiKeyIds(allKeys, ['key-2'])).toEqual({ ok: true, keyIds: ['key-2'] });
  });

  it('flags an ID that does not exist', () => {
    expect(resolveApiKeyIds(allKeys, ['key-1', 'key-unknown'])).toEqual({
      ok: false,
      invalidIds: ['key-unknown'],
    });
  });

  it('flags all invalid IDs', () => {
    expect(resolveApiKeyIds(allKeys, ['bad-1', 'bad-2'])).toEqual({
      ok: false,
      invalidIds: ['bad-1', 'bad-2'],
    });
  });

  it('returns empty id list when allKeys is empty and no IDs requested', () => {
    expect(resolveApiKeyIds([], undefined)).toEqual({ ok: true, keyIds: [] });
  });

  it('flags requested IDs when allKeys is empty', () => {
    expect(resolveApiKeyIds([], ['key-1'])).toEqual({ ok: false, invalidIds: ['key-1'] });
  });
});

describe('dispatchToolCall', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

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

  it('rejects disabled users before listing API keys', async () => {
    const listApiKeys = vi.fn(async () => [
      { id: 'key-1', name: 'prod', expiresAt: Number.MAX_SAFE_INTEGER },
    ]);
    const backend = createBackend({
      listApiKeys,
      getUserContext: vi.fn(async () => ({
        enabled: false,
        retentionDays: 30,
        agentVisibilityDays: 366,
      })),
    });

    const response = await dispatchToolCall(backend, 'https://api.tinybird.test', 1, {
      name: 'list_api_keys',
      arguments: {},
    });

    expect(response.error?.code).toBe(JsonRpcErrorCode.InvalidRequest);
    expect(response.error?.message).toBe('User not found or not enabled');
    expect(listApiKeys).not.toHaveBeenCalled();
  });

  it('rejects unknown tools before hitting the backend', async () => {
    const backend = createBackend();

    const response = await dispatchToolCall(backend, 'https://api.tinybird.test', 1, {
      name: 'not_a_tool',
      arguments: {},
    });

    expect(response.error?.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(response.error?.message).toBe('Unknown tool: not_a_tool');
    expect(backend.getUserContext).not.toHaveBeenCalled();
    expect(backend.resolveKeyIds).not.toHaveBeenCalled();
  });

  it('rejects api_key_ids that are not string arrays', async () => {
    const backend = createBackend();

    const response = await dispatchToolCall(backend, 'https://api.tinybird.test', 1, {
      name: 'list_traces',
      arguments: { api_key_ids: 'key-1' },
    });

    expect(response.error?.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(response.error?.message).toBe('api_key_ids must be an array of strings');
    expect(backend.resolveKeyIds).not.toHaveBeenCalled();
  });

  it('rejects unowned api key ids', async () => {
    const backend = createBackend({
      resolveKeyIds: vi.fn(async () => ({ ok: false as const, invalidIds: ['bad-1', 'bad-2'] })),
    });

    const response = await dispatchToolCall(backend, 'https://api.tinybird.test', 1, {
      name: 'list_traces',
      arguments: { api_key_ids: ['bad-1', 'bad-2'] },
    });

    expect(response.error?.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(response.error?.message).toContain('bad-1, bad-2');
  });

  it('dispatches tool calls with resolved keys and a minted Tinybird token', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      headers: new Headers(),
      json: () =>
        Promise.resolve({
          data: [
            {
              trace_id: 'abcdef0123456789abcdef0123456789',
              timestamp: '2026-03-29T12:00:00.000Z',
              duration_ms: 10,
              status: 'STATUS_CODE_OK',
              provider: 'openai',
              model: 'gpt-5',
              prompt_tokens: 1,
              completion_tokens: 2,
              total_tokens: 3,
              cost_usd: 0.01,
              total_count: 1,
            },
          ],
        }),
    } as Response);

    const mintToken = vi.fn(async () => 'tb-token');
    const backend = createBackend({
      mintToken,
      resolveKeyIds: vi.fn(async () => ({ ok: true as const, keyIds: ['key-1'] })),
    });

    const response = await dispatchToolCall(backend, 'https://api.tinybird.test', 1, {
      name: 'list_traces',
      arguments: { api_key_ids: ['key-1'] },
    });

    expect(response.error).toBeUndefined();
    expect(mintToken).toHaveBeenCalledWith(
      [{ type: 'PIPES:READ', resource: 'mcp_traces_list' }],
      ['key-1'],
    );
  });

  it('returns tool-level validation errors as JSON-RPC results with isError: true', async () => {
    const backend = createBackend();

    const response = await dispatchToolCall(backend, 'https://api.tinybird.test', 1, {
      name: 'get_trace',
      arguments: { trace_id: 'invalid' },
    });

    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({
      isError: true,
      content: [{ type: 'text' }],
    });
  });
});

describe('handleToolsList', () => {
  it('wraps surface-scoped tool definitions in a JSON-RPC success envelope', () => {
    expect(handleToolsList(1)).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { tools: getTraceFlowToolDefinitions('mcp') },
    });

    expect(handleToolsList('analyst-list', 'analyst')).toEqual({
      jsonrpc: '2.0',
      id: 'analyst-list',
      result: { tools: getTraceFlowToolDefinitions('analyst') },
    });
  });
});
