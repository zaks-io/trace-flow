import type { HonoWithConvex } from 'convex-helpers/server/hono';
import type { ActionCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
import { BodySizeLimitError } from '@trace-flow/utils';
import { createMcpBackend } from '../mcp/backend';
import { internal } from '../_generated/api';
import { hasApiKeyPermission } from '../apiKeyPermissions';
import { getRequestLogger, hasValidBearerSecret, isJsonContentType } from './shared';
import { readBoundedJson } from './requestBody';
import { getRequestSentryScope } from '../convexTracing';

const BACKEND_REQUEST_MAX_BYTES = 64 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readBackendJson(c: { req: { raw: Request } }): Promise<unknown> {
  try {
    return await readBoundedJson(c.req.raw, BACKEND_REQUEST_MAX_BYTES);
  } catch (error) {
    if (error instanceof BodySizeLimitError) {
      return new Response(JSON.stringify({ error: 'Request body is too large' }), {
        status: 413,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

export function registerMcpBackendRoutes(app: HonoWithConvex<ActionCtx>): void {
  app.post('/mcp-backend/authorize-api-key', async (c) => {
    if (
      !hasValidBearerSecret(c.req.header('Authorization'), process.env.MCP_BACKEND_SHARED_SECRET)
    ) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    if (!isJsonContentType(c.req.header('Content-Type'))) {
      return c.json({ error: 'Content-Type must be application/json' }, 415);
    }
    const body = await readBackendJson(c);
    if (body instanceof Response) return body;
    if (!isRecord(body) || typeof body.key !== 'string' || body.key.length === 0) {
      return c.json({ error: 'key is required' }, 400);
    }
    const key = await c.env.runQuery(internal.integrations.cloudflare.getApiKeyAuthorizationData, {
      key: body.key,
    });
    const reason = !key
      ? 'invalid'
      : key.expiresAt <= Date.now()
        ? 'expired'
        : !hasApiKeyPermission(key, 'mcp:read')
          ? 'forbidden'
          : null;
    if (reason) {
      const logger = getRequestLogger(c.req.raw, { operation: 'mcp_api_key_authorization' });
      logger.warn('convex.mcp_api_key_auth_rejected', { reason });
      await logger.flush();
      return c.json({ authorized: false, reason });
    }
    return c.json({ authorized: true, userId: key.userId });
  });

  // Read-side routes return metadata and scoped JWTs, never stored API keys or
  // the Tinybird admin token. API-key authentication forwards only the presented credential.

  app.post('/mcp-backend/context', async (c) => {
    const ctx = c.env;
    const authHeader = c.req.header('Authorization');
    const secret = process.env.MCP_BACKEND_SHARED_SECRET;
    if (!hasValidBearerSecret(authHeader, secret)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    if (!isJsonContentType(c.req.header('Content-Type'))) {
      return c.json({ error: 'Content-Type must be application/json' }, 415);
    }

    const body = await readBackendJson(c);
    if (body instanceof Response) return body;
    if (!isRecord(body) || typeof body.userId !== 'string' || body.userId === '') {
      return c.json({ error: 'userId is required' }, 400);
    }
    const backend = createMcpBackend(
      ctx,
      body.userId as Id<'users'>,
      getRequestSentryScope(c.req.raw),
    );
    const userContext = await backend.getUserContext();
    if (!userContext) {
      const logger = getRequestLogger(c.req.raw, { operation: 'mcp_backend_context' });
      logger.warn('convex.mcp_backend_user_not_found');
      await logger.flush();
      return c.json({ error: 'User not found' }, 404);
    }

    const apiKeys = await backend.listApiKeys();
    return c.json({
      enabled: userContext.enabled,
      retentionDays: userContext.retentionDays,
      agentVisibilityDays: userContext.agentVisibilityDays,
      apiKeys,
    });
  });

  app.post('/mcp-backend/mint', async (c) => {
    const ctx = c.env;
    const authHeader = c.req.header('Authorization');
    const secret = process.env.MCP_BACKEND_SHARED_SECRET;
    if (!hasValidBearerSecret(authHeader, secret)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    if (!isJsonContentType(c.req.header('Content-Type'))) {
      return c.json({ error: 'Content-Type must be application/json' }, 415);
    }

    const body = await readBackendJson(c);
    if (body instanceof Response) return body;
    if (
      !isRecord(body) ||
      typeof body.userId !== 'string' ||
      body.userId === '' ||
      !Array.isArray(body.scopes) ||
      !body.scopes.every(
        (scope) =>
          isRecord(scope) && typeof scope.type === 'string' && typeof scope.resource === 'string',
      ) ||
      !Array.isArray(body.apiKeyIds) ||
      !body.apiKeyIds.every((id) => typeof id === 'string')
    ) {
      return c.json({ error: 'Invalid request body' }, 400);
    }
    const logger = getRequestLogger(c.req.raw, { operation: 'mcp_backend_mint' });

    const userId = body.userId as Id<'users'>;
    const backend = createMcpBackend(ctx, userId, getRequestSentryScope(c.req.raw));

    const userContext = await backend.getUserContext();
    if (!userContext) {
      logger.warn('convex.mcp_backend_user_not_found');
      await logger.flush();
      return c.json({ error: 'User not found' }, 404);
    }
    if (!userContext.enabled) {
      logger.warn('convex.mcp_backend_user_disabled');
      await logger.flush();
      return c.json({ error: 'User account is not enabled' }, 403);
    }

    // Re-validate ownership server-side — never trust the worker's id list. The
    // worker already surfaced a clean InvalidParams to the client, so a bad id
    // here is a contract violation, hence 400.
    const resolved = await backend.resolveKeyIds(body.apiKeyIds);
    if (!resolved.ok) {
      logger.warn('convex.mcp_backend_unowned_key_ids', { invalidIds: resolved.invalidIds });
      await logger.flush();
      return c.json({ error: 'Unknown or unauthorized API key IDs' }, 400);
    }

    // The token's visibility windows come from the org's tier inside mintToken; the
    // worker never supplies them.
    let token: string;
    try {
      token = await backend.mintToken(
        body.scopes as { type: string; resource: string }[],
        resolved.keyIds,
      );
    } catch (error) {
      logger.error('convex.mcp_backend_mint_failed', error);
      await logger.flush();
      return c.json({ error: 'Failed to mint token' }, 500);
    }
    await logger.flush();
    return c.json({ token });
  });
}
