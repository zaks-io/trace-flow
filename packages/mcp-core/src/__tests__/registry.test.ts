import { describe, expect, it, vi } from 'vitest';
import {
  TOOL_DEFINITIONS,
  TRACE_FLOW_TOOL_REGISTRY,
  getTraceFlowToolDefinitions,
  getTraceFlowToolEntry,
  isTraceFlowToolAvailableOnSurface,
  type TraceFlowToolEntry,
} from '../index';
import { TOOL_DEFINITIONS_BY_NAME } from '../tools/definitions';

const EXPECTED_MCP_TOOLS = [
  'list_api_keys',
  'list_traces',
  'list_trace_summaries',
  'get_trace',
  'get_trace_spans',
  'get_trace_events',
  'get_usage_summary',
  'list_operation_usage',
  'list_model_usage',
  'describe_agent_analytics',
  'query_agent_analytics',
];

const EXPECTED_ANALYST_TOOLS = EXPECTED_MCP_TOOLS.filter((name) => name !== 'list_api_keys');

const TOOLS_WITH_API_KEY_FILTER = new Set([
  'list_traces',
  'list_trace_summaries',
  'get_trace',
  'get_trace_spans',
  'get_trace_events',
  'get_usage_summary',
  'list_operation_usage',
  'list_model_usage',
]);

describe('Trace Flow tool surface registry', () => {
  it('registers every tool definition exactly once with matching names', () => {
    const definedNames = Object.keys(TOOL_DEFINITIONS_BY_NAME);
    const registeredNames = TRACE_FLOW_TOOL_REGISTRY.map((entry) => entry.definition.name);

    expect(new Set(registeredNames).size).toBe(registeredNames.length);
    expect(registeredNames).toEqual(definedNames);
    for (const [key, definition] of Object.entries(TOOL_DEFINITIONS_BY_NAME)) {
      expect(definition.name).toBe(key);
    }
  });

  it('keeps the exact MCP advertised tool list and schemas unchanged', () => {
    const mcpDefinitions = getTraceFlowToolDefinitions('mcp');

    expect(mcpDefinitions).toEqual(TOOL_DEFINITIONS);
    expect(mcpDefinitions.map((tool) => tool.name)).toEqual(EXPECTED_MCP_TOOLS);

    for (const tool of mcpDefinitions) {
      if (TOOLS_WITH_API_KEY_FILTER.has(tool.name)) {
        expect(tool.inputSchema.properties).toHaveProperty('api_key_ids');
      } else {
        expect(tool.inputSchema.properties).not.toHaveProperty('api_key_ids');
      }
    }
  });

  it('exposes the exact Analyst tool list without list_api_keys or api_key_ids', () => {
    const analystDefinitions = getTraceFlowToolDefinitions('analyst');

    expect(analystDefinitions.map((tool) => tool.name)).toEqual(EXPECTED_ANALYST_TOOLS);
    for (const tool of analystDefinitions) {
      expect(tool.inputSchema.properties).not.toHaveProperty('api_key_ids');
    }

    expect(isTraceFlowToolAvailableOnSurface('list_api_keys', 'mcp')).toBe(true);
    expect(isTraceFlowToolAvailableOnSurface('list_api_keys', 'analyst')).toBe(false);
    expect(getTraceFlowToolEntry('list_api_keys', 'analyst')).toBeUndefined();
    expect(getTraceFlowToolEntry('list_api_keys', 'mcp')?.kind).toBe('api_keys');
  });

  it('fails closed for unknown tools and Object.prototype keys', () => {
    for (const name of ['not_a_tool', 'toString', 'constructor', '__proto__', '']) {
      expect(isTraceFlowToolAvailableOnSurface(name, 'mcp')).toBe(false);
      expect(isTraceFlowToolAvailableOnSurface(name, 'analyst')).toBe(false);
      expect(getTraceFlowToolEntry(name, 'mcp')).toBeUndefined();
      expect(getTraceFlowToolEntry(name, 'analyst')).toBeUndefined();
    }
  });

  it('requires explicit per-surface opt-in and never auto-exposes tools across surfaces', () => {
    const customRegistry: readonly TraceFlowToolEntry[] = [
      {
        kind: 'query',
        definition: {
          name: 'analyst_only_tool',
          description: 'Only available on Analyst',
          inputSchema: { type: 'object', properties: { api_key_ids: { type: 'array' } } },
        },
        surfaces: ['analyst'],
        handler: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] })),
      },
      {
        kind: 'query',
        definition: {
          name: 'unexposed_tool',
          description: 'Opted into no surfaces',
          inputSchema: { type: 'object', properties: {} },
        },
        surfaces: [],
        handler: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'never' }] })),
      },
    ];

    expect(getTraceFlowToolDefinitions('mcp', customRegistry)).toEqual([]);
    expect(getTraceFlowToolDefinitions('analyst', customRegistry)).toEqual([
      {
        name: 'analyst_only_tool',
        description: 'Only available on Analyst',
        inputSchema: { type: 'object', properties: {} },
      },
    ]);
    expect(isTraceFlowToolAvailableOnSurface('analyst_only_tool', 'mcp', customRegistry)).toBe(
      false,
    );
    expect(isTraceFlowToolAvailableOnSurface('analyst_only_tool', 'analyst', customRegistry)).toBe(
      true,
    );
    expect(isTraceFlowToolAvailableOnSurface('unexposed_tool', 'mcp', customRegistry)).toBe(false);
    expect(isTraceFlowToolAvailableOnSurface('unexposed_tool', 'analyst', customRegistry)).toBe(
      false,
    );
  });
});
