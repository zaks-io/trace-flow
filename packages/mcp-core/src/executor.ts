import { captureException } from '@sentry/core';
import type { McpBackend } from './backend';
import type { ToolCallParams, ToolCallResult } from './protocol';
import type { ToolCtx } from './tinybird';
import {
  getTraceFlowToolEntry,
  type TraceFlowToolEntry,
  type TraceFlowToolSurface,
} from './tools/registry';

export type TraceFlowToolErrorCode =
  | 'missing_tool_name'
  | 'unknown_tool'
  | 'user_disabled'
  | 'invalid_api_key_ids'
  | 'unauthorized_api_key_ids'
  | 'internal_error';

export interface TraceFlowToolSuccess {
  ok: true;
  result: ToolCallResult;
}

export interface TraceFlowToolFailure {
  ok: false;
  code: TraceFlowToolErrorCode;
  message: string;
}

export type TraceFlowToolExecutionResult = TraceFlowToolSuccess | TraceFlowToolFailure;

export interface ExecuteTraceFlowToolInput {
  backend: McpBackend;
  tinybirdBaseUrl: string;
  surface: TraceFlowToolSurface;
  tool: ToolCallParams;
  protocolVersion?: string;
  sentryScope?: ToolCtx['sentryScope'];
  registry?: readonly TraceFlowToolEntry[];
}

/**
 * Shared, transport-agnostic Trace Flow tool executor used by both the MCP
 * wire handler and the Convex Analyst adapter. Validates explicit surface
 * exposure, enforces user enablement and API key boundaries, executes the
 * co-located handler, and returns a typed outcome without JSON-RPC framing.
 */
export async function executeTraceFlowTool({
  backend,
  tinybirdBaseUrl,
  surface,
  tool,
  protocolVersion,
  sentryScope,
  registry,
}: ExecuteTraceFlowToolInput): Promise<TraceFlowToolExecutionResult> {
  if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name) {
    return {
      ok: false,
      code: 'missing_tool_name',
      message: 'Missing tool name',
    };
  }

  const entry = getTraceFlowToolEntry(tool.name, surface, registry);
  if (!entry) {
    return {
      ok: false,
      code: 'unknown_tool',
      message: `Unknown tool: ${tool.name}`,
    };
  }

  try {
    const userContext = await backend.getUserContext();
    if (!userContext?.enabled) {
      return {
        ok: false,
        code: 'user_disabled',
        message: 'User not found or not enabled',
      };
    }

    if (entry.kind === 'api_keys') {
      return {
        ok: true,
        result: await entry.handler(backend),
      };
    }

    const args = tool.arguments ?? {};
    const rawIds = args.api_key_ids;
    if (surface === 'analyst' && rawIds !== undefined) {
      return {
        ok: false,
        code: 'invalid_api_key_ids',
        message: 'api_key_ids is not supported on the analyst surface',
      };
    }
    if (
      rawIds !== undefined &&
      (!Array.isArray(rawIds) || !rawIds.every((v) => typeof v === 'string'))
    ) {
      return {
        ok: false,
        code: 'invalid_api_key_ids',
        message: 'api_key_ids must be an array of strings',
      };
    }

    const resolved = await backend.resolveKeyIds(rawIds);
    if (!resolved.ok) {
      return {
        ok: false,
        code: 'unauthorized_api_key_ids',
        message: `Invalid or unauthorized API key IDs: ${resolved.invalidIds.join(', ')}`,
      };
    }

    const visibility = {
      retentionDays: userContext.retentionDays,
      agentVisibilityDays: userContext.agentVisibilityDays,
    };

    const ctx: ToolCtx = {
      mintToken: backend.mintToken,
      tinybirdBaseUrl,
      protocolVersion,
      sentryScope,
    };
    const result = await entry.handler(ctx, resolved.keyIds, args, visibility);
    return { ok: true, result };
  } catch {
    // Upstream failures may contain private query data in their messages or causes.
    const error = new Error('MCP tool execution failed');
    if (sentryScope) {
      sentryScope.captureException(error);
    } else {
      captureException(error);
    }
    console.error('mcp.dispatch_tool_call_failed', { tool: tool.name, error });
    return {
      ok: false,
      code: 'internal_error',
      message: 'Internal tool error',
    };
  }
}
