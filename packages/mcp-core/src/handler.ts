import type {
  JsonRpcRequest,
  JsonRpcResponse,
  JsonRpcNotification,
  JsonRpcMessage,
  ListToolsResult,
  ToolCallParams,
} from './protocol';
import { JsonRpcErrorCode } from './protocol';
import type { McpBackend } from './backend';
import type { ToolCtx } from './tinybird';
import { executeTraceFlowTool, type TraceFlowToolErrorCode } from './executor';
import { getTraceFlowToolDefinitions, type TraceFlowToolSurface } from './tools/registry';

const TOOL_ERROR_TO_JSON_RPC_CODE: Record<TraceFlowToolErrorCode, number> = {
  missing_tool_name: JsonRpcErrorCode.InvalidParams,
  unknown_tool: JsonRpcErrorCode.InvalidParams,
  user_disabled: JsonRpcErrorCode.InvalidRequest,
  invalid_api_key_ids: JsonRpcErrorCode.InvalidParams,
  unauthorized_api_key_ids: JsonRpcErrorCode.InvalidParams,
  internal_error: JsonRpcErrorCode.InternalError,
};

export function isRequest(message: JsonRpcMessage): message is JsonRpcRequest {
  return 'id' in message && message.id !== undefined;
}

export function isNotification(message: JsonRpcMessage): message is JsonRpcNotification {
  return !('id' in message) || message.id === undefined;
}

export function createErrorResponse(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message, data },
  };
}

export function createSuccessResponse(id: string | number, result: unknown): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

export function handleToolsList(
  id: string | number,
  surface: TraceFlowToolSurface = 'mcp',
): JsonRpcResponse {
  const result: ListToolsResult = {
    tools: getTraceFlowToolDefinitions(surface),
  };

  return createSuccessResponse(id, result);
}

/**
 * MCP JSON-RPC wire adapter for `tools/call`. Delegates tool validation and
 * execution to {@link executeTraceFlowTool} and wraps the typed outcome in a
 * JSON-RPC 2.0 response envelope.
 */
export async function dispatchToolCall(
  backend: McpBackend,
  tinybirdBaseUrl: string,
  id: string | number,
  params: ToolCallParams,
  protocolVersion?: string,
  surface: TraceFlowToolSurface = 'mcp',
  sentryScope?: ToolCtx['sentryScope'],
): Promise<JsonRpcResponse> {
  const outcome = await executeTraceFlowTool({
    backend,
    tinybirdBaseUrl,
    surface,
    tool: params,
    protocolVersion,
    sentryScope,
  });

  if (!outcome.ok) {
    return createErrorResponse(id, TOOL_ERROR_TO_JSON_RPC_CODE[outcome.code], outcome.message);
  }

  return createSuccessResponse(id, outcome.result);
}
