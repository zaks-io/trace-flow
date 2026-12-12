import type { ToolCallResult, ToolDefinition } from '../protocol';
import type { ToolCtx } from '../tinybird';
import type { McpBackend, McpVisibility } from '../backend';
import { TOOL_DEFINITIONS_BY_NAME } from './definitions';
import { listApiKeys } from './listApiKeys';
import { listTraces } from './listTracesAction';
import { getTrace } from './getTraceAction';
import { getTraceSpans } from './getTraceSpansAction';
import { getTraceEvents } from './getTraceEventsAction';
import { listTraceSummaries } from './listTraceSummaries';
import { getUsageSummary, listModelUsage, listOperationUsage } from './analytics';
import { describeAgentAnalytics, queryAgentAnalytics } from './agentAnalytics';

export type TraceFlowToolSurface = 'mcp' | 'analyst';

export type ToolHandler = (
  ctx: ToolCtx,
  keys: string[],
  args: Record<string, unknown>,
  visibility: McpVisibility,
) => Promise<ToolCallResult>;

export type ApiKeyListToolHandler = (
  backend: Pick<McpBackend, 'listApiKeys'>,
) => Promise<ToolCallResult>;

interface TraceFlowToolBaseEntry {
  readonly definition: ToolDefinition;
  readonly surfaces: readonly TraceFlowToolSurface[];
}

export interface TraceFlowApiKeysToolEntry extends TraceFlowToolBaseEntry {
  readonly kind: 'api_keys';
  readonly handler: ApiKeyListToolHandler;
}

export interface TraceFlowQueryToolEntry extends TraceFlowToolBaseEntry {
  readonly kind: 'query';
  readonly handler: ToolHandler;
}

export type TraceFlowToolEntry = TraceFlowApiKeysToolEntry | TraceFlowQueryToolEntry;

const MCP_ONLY: readonly TraceFlowToolSurface[] = ['mcp'];
const MCP_AND_ANALYST: readonly TraceFlowToolSurface[] = ['mcp', 'analyst'];

/**
 * Authoritative tool registry co-locating each tool's definition, handler, and
 * explicit per-surface exposure. Tools never auto-expose across surfaces; every
 * tool must explicitly list its allowed surfaces.
 */
export const TRACE_FLOW_TOOL_REGISTRY: readonly TraceFlowToolEntry[] = [
  {
    kind: 'api_keys',
    definition: TOOL_DEFINITIONS_BY_NAME.list_api_keys,
    surfaces: MCP_ONLY,
    handler: async (backend) => listApiKeys(await backend.listApiKeys()),
  },
  {
    kind: 'query',
    definition: TOOL_DEFINITIONS_BY_NAME.list_traces,
    surfaces: MCP_AND_ANALYST,
    handler: listTraces,
  },
  {
    kind: 'query',
    definition: TOOL_DEFINITIONS_BY_NAME.list_trace_summaries,
    surfaces: MCP_AND_ANALYST,
    handler: listTraceSummaries,
  },
  {
    kind: 'query',
    definition: TOOL_DEFINITIONS_BY_NAME.get_trace,
    surfaces: MCP_AND_ANALYST,
    handler: getTrace,
  },
  {
    kind: 'query',
    definition: TOOL_DEFINITIONS_BY_NAME.get_trace_spans,
    surfaces: MCP_AND_ANALYST,
    handler: getTraceSpans,
  },
  {
    kind: 'query',
    definition: TOOL_DEFINITIONS_BY_NAME.get_trace_events,
    surfaces: MCP_AND_ANALYST,
    handler: getTraceEvents,
  },
  {
    kind: 'query',
    definition: TOOL_DEFINITIONS_BY_NAME.get_usage_summary,
    surfaces: MCP_AND_ANALYST,
    handler: getUsageSummary,
  },
  {
    kind: 'query',
    definition: TOOL_DEFINITIONS_BY_NAME.list_operation_usage,
    surfaces: MCP_AND_ANALYST,
    handler: listOperationUsage,
  },
  {
    kind: 'query',
    definition: TOOL_DEFINITIONS_BY_NAME.list_model_usage,
    surfaces: MCP_AND_ANALYST,
    handler: listModelUsage,
  },
  {
    kind: 'query',
    definition: TOOL_DEFINITIONS_BY_NAME.describe_agent_analytics,
    surfaces: MCP_AND_ANALYST,
    handler: describeAgentAnalytics,
  },
  {
    kind: 'query',
    definition: TOOL_DEFINITIONS_BY_NAME.query_agent_analytics,
    surfaces: MCP_AND_ANALYST,
    handler: queryAgentAnalytics,
  },
];

export const TOOL_DEFINITIONS: ToolDefinition[] = TRACE_FLOW_TOOL_REGISTRY.map(
  (entry) => entry.definition,
);

const TRACE_FLOW_TOOL_MAP = new Map<string, TraceFlowToolEntry>(
  TRACE_FLOW_TOOL_REGISTRY.map((entry) => [entry.definition.name, entry]),
);

export function getTraceFlowToolEntry(
  name: string,
  surface: TraceFlowToolSurface,
  registry?: readonly TraceFlowToolEntry[],
): TraceFlowToolEntry | undefined {
  const entry = registry
    ? registry.find((candidate) => candidate.definition.name === name)
    : TRACE_FLOW_TOOL_MAP.get(name);
  if (!entry?.surfaces.includes(surface)) return undefined;
  return entry;
}

export function isTraceFlowToolAvailableOnSurface(
  name: string,
  surface: TraceFlowToolSurface,
  registry?: readonly TraceFlowToolEntry[],
): boolean {
  return getTraceFlowToolEntry(name, surface, registry) !== undefined;
}

export function getTraceFlowToolDefinitions(
  surface: TraceFlowToolSurface,
  registry: readonly TraceFlowToolEntry[] = TRACE_FLOW_TOOL_REGISTRY,
): ToolDefinition[] {
  const definitions = registry
    .filter((entry) => entry.surfaces.includes(surface))
    .map((entry) => entry.definition);

  if (surface === 'mcp') return definitions;
  return definitions.map(stripAnalystOnlyToolMetadata);
}

function stripAnalystOnlyToolMetadata(definition: ToolDefinition): ToolDefinition {
  const properties = definition.inputSchema.properties;
  if (!properties || !('api_key_ids' in properties)) return definition;

  // Analyst queries the active org's product data directly without exposing API key
  // inventory. MCP keeps api_key_ids so callers can explicitly filter to specific keys.
  const { api_key_ids: _apiKeyIds, ...nextProperties } = properties;
  return {
    ...definition,
    inputSchema: {
      ...definition.inputSchema,
      properties: nextProperties,
    },
  };
}
