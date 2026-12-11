import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type HttpDeps } from '../http';
import { createMockCtx, createMockDeps, type MockCtx } from './httpTest.setup';

describe('convex/http.ts MCP backend routes', () => {
  let ctx: MockCtx;
  let deps: HttpDeps;

  beforeEach(() => {
    vi.stubEnv('AXIOM_TOKEN', '');
    vi.stubEnv('AUTH0_DOMAIN', 'test.auth0.com');
    ctx = createMockCtx();
    deps = createMockDeps();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  describe('MCP backend shared-secret routes', () => {
    const SECRET = 'mcp-backend-secret';
    const USER_ID = 'user_1';

    // createMcpBackend issues several distinct queries; route them by the
    // function ref's path so each returns a believable shape.
    function stubBackendQueries(opts: {
      enabled?: boolean;
      orgId?: string;
      keys?: {
        _id: string;
        analyticsKeyId: string;
        keyPrefix?: string;
        name?: string;
        expiresAt: number;
      }[];
      tier?: string;
      userMissing?: boolean;
    }) {
      const { enabled = true, orgId = 'org_1', keys = [], tier, userMissing = false } = opts;
      // Convex fn refs aren't introspectable in tests, so discriminate on the
      // query args each backend query passes: listForUser → {userId},
      // getUserById → {id}, getByOrgId → {orgId}.
      ctx.runQuery.mockImplementation((_ref: unknown, args: Record<string, unknown>) => {
        if (args && 'userId' in args) return Promise.resolve(keys);
        if (args && 'id' in args)
          return Promise.resolve(userMissing ? null : { _id: USER_ID, enabled, orgId });
        if (args && 'orgId' in args) return Promise.resolve(tier ? { tier } : null);
        return Promise.resolve(null);
      });
    }

    beforeEach(() => {
      vi.stubEnv('MCP_BACKEND_SHARED_SECRET', SECRET);
    });

    async function authorizeKey(
      headers: Record<string, string> = {},
      body: unknown = { key: 'read-key' },
    ) {
      return createApp(deps).request(
        'http://localhost/mcp-backend/authorize-api-key',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${SECRET}`,
            ...headers,
          },
          body: JSON.stringify(body),
        },
        ctx,
      );
    }

    it('protects API key authorization with the backend secret', async () => {
      expect((await authorizeKey({ Authorization: 'Bearer wrong' })).status).toBe(401);
      expect(ctx.runQuery).not.toHaveBeenCalled();
    });

    it('requires JSON and a presented key before querying', async () => {
      expect((await authorizeKey({ 'Content-Type': 'text/plain' })).status).toBe(415);
      expect((await authorizeKey({}, {})).status).toBe(400);
      expect(ctx.runQuery).not.toHaveBeenCalled();
    });

    it('returns only the read key owner identity', async () => {
      ctx.runQuery.mockResolvedValue({
        userId: USER_ID,
        orgId: 'org_1',
        analyticsKeyId: `sha256:${'b'.repeat(64)}`,
        keyPrefix: 'read-key',
        permissions: ['mcp:read'],
        expiresAt: Number.MAX_SAFE_INTEGER,
      });
      const res = await authorizeKey();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ authorized: true, userId: USER_ID });
    });

    it.each([undefined, ['ingest'], []])(
      'denies a key without MCP read access %#',
      async (permissions) => {
        ctx.runQuery.mockResolvedValue({
          userId: USER_ID,
          permissions,
          expiresAt: Number.MAX_SAFE_INTEGER,
        });
        expect(await (await authorizeKey()).json()).toEqual({
          authorized: false,
          reason: 'forbidden',
        });
      },
    );

    it('denies missing and expired keys', async () => {
      ctx.runQuery.mockResolvedValue(null);
      expect(await (await authorizeKey()).json()).toEqual({ authorized: false, reason: 'invalid' });
      ctx.runQuery.mockResolvedValue({
        userId: USER_ID,
        permissions: ['mcp:read'],
        expiresAt: Date.now() - 1,
      });
      expect(await (await authorizeKey()).json()).toEqual({ authorized: false, reason: 'expired' });
    });

    it('rejects context without the shared secret', async () => {
      const app = createApp(deps);
      const res = await app.request(
        'http://localhost/mcp-backend/context',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong' },
          body: JSON.stringify({ userId: USER_ID }),
        },
        ctx,
      );
      expect(res.status).toBe(401);
    });

    it('rejects context without JSON content type', async () => {
      const app = createApp(deps);
      const res = await app.request(
        'http://localhost/mcp-backend/context',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${SECRET}` },
          body: JSON.stringify({ userId: USER_ID }),
        },
        ctx,
      );
      expect(res.status).toBe(415);
      expect(await res.json()).toEqual({ error: 'Content-Type must be application/json' });
    });

    it('rejects malformed backend JSON before querying', async () => {
      const app = createApp(deps);
      const res = await app.request(
        'http://localhost/mcp-backend/context',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` },
          body: 'not-json',
        },
        ctx,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid JSON' });
      expect(ctx.runQuery).not.toHaveBeenCalled();
    });

    it('returns public key metadata + context, never analytics hashes', async () => {
      const analyticsId = 'sha256:f42ffc628be4e7fd158fdea6f57970e4f201f537dcdd5b80e355105fd77648e7';
      stubBackendQueries({
        keys: [
          {
            _id: 'k1',
            analyticsKeyId: analyticsId,
            keyPrefix: 'raw-secr',
            name: 'prod',
            expiresAt: Number.MAX_SAFE_INTEGER,
          },
        ],
        tier: 'pro',
      });
      const app = createApp(deps);
      const res = await app.request(
        'http://localhost/mcp-backend/context',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` },
          body: JSON.stringify({ userId: USER_ID }),
        },
        ctx,
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.enabled).toBe(true);
      expect(json.retentionDays).toBe(30);
      expect(json.agentVisibilityDays).toBe(366);
      expect(json.apiKeys).toEqual([
        { id: 'k1', name: 'prod', expiresAt: Number.MAX_SAFE_INTEGER },
      ]);
      expect(JSON.stringify(json)).not.toContain(analyticsId);
    });

    it('returns 404 when context user lookup misses', async () => {
      stubBackendQueries({ userMissing: true });
      const app = createApp(deps);
      const res = await app.request(
        'http://localhost/mcp-backend/context',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` },
          body: JSON.stringify({ userId: USER_ID }),
        },
        ctx,
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'User not found' });
    });

    it('mints a scoped token for owned key ids', async () => {
      const analyticsId = 'sha256:f42ffc628be4e7fd158fdea6f57970e4f201f537dcdd5b80e355105fd77648e7';
      stubBackendQueries({
        keys: [
          {
            _id: 'k1',
            analyticsKeyId: analyticsId,
            keyPrefix: 'raw-secr',
            expiresAt: Number.MAX_SAFE_INTEGER,
          },
        ],
        tier: 'pro',
      });
      ctx.runAction.mockResolvedValue('minted-tinybird-jwt');
      const app = createApp(deps);
      const res = await app.request(
        'http://localhost/mcp-backend/mint',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` },
          body: JSON.stringify({
            userId: USER_ID,
            scopes: [{ type: 'PIPES:READ', resource: 'mcp_traces_list' }],
            apiKeyIds: ['k1'],
          }),
        },
        ctx,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ token: 'minted-tinybird-jwt' });
      expect(ctx.runAction.mock.calls[0]?.[1]).toMatchObject({
        analyticsKeyIds: [analyticsId],
        orgId: 'org_1',
        tier: 'pro',
      });
    });

    it('rejects mint for a disabled user with 403', async () => {
      stubBackendQueries({ enabled: false });
      const app = createApp(deps);
      const res = await app.request(
        'http://localhost/mcp-backend/mint',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` },
          body: JSON.stringify({ userId: USER_ID, scopes: [], apiKeyIds: [] }),
        },
        ctx,
      );
      expect(res.status).toBe(403);
      expect(ctx.runAction).not.toHaveBeenCalled();
    });

    it('returns 404 when mint user lookup misses', async () => {
      stubBackendQueries({ userMissing: true });
      const app = createApp(deps);
      const res = await app.request(
        'http://localhost/mcp-backend/mint',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` },
          body: JSON.stringify({ userId: USER_ID, scopes: [], apiKeyIds: [] }),
        },
        ctx,
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'User not found' });
      expect(ctx.runAction).not.toHaveBeenCalled();
    });

    it('returns 500 when minting fails', async () => {
      stubBackendQueries({
        keys: [
          {
            _id: 'k1',
            analyticsKeyId:
              'sha256:f42ffc628be4e7fd158fdea6f57970e4f201f537dcdd5b80e355105fd77648e7',
            expiresAt: Number.MAX_SAFE_INTEGER,
          },
        ],
      });
      ctx.runAction.mockRejectedValue(new Error('Tinybird down'));
      const app = createApp(deps);
      const res = await app.request(
        'http://localhost/mcp-backend/mint',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` },
          body: JSON.stringify({
            userId: USER_ID,
            scopes: [{ type: 'PIPES:READ', resource: 'mcp_traces_list' }],
            apiKeyIds: ['k1'],
          }),
        },
        ctx,
      );
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Failed to mint token' });
    });

    it('rejects mint for unowned key ids with 400', async () => {
      stubBackendQueries({
        keys: [
          {
            _id: 'k1',
            analyticsKeyId:
              'sha256:f42ffc628be4e7fd158fdea6f57970e4f201f537dcdd5b80e355105fd77648e7',
            expiresAt: Number.MAX_SAFE_INTEGER,
          },
        ],
      });
      const app = createApp(deps);
      const res = await app.request(
        'http://localhost/mcp-backend/mint',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` },
          body: JSON.stringify({ userId: USER_ID, scopes: [], apiKeyIds: ['k1', 'not-mine'] }),
        },
        ctx,
      );
      expect(res.status).toBe(400);
      expect(ctx.runAction).not.toHaveBeenCalled();
    });
  });
});
