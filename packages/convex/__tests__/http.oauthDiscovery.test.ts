import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type HttpDeps } from '../http';
import { createMockCtx, createMockDeps, type MockCtx } from './httpTest.setup';

describe('OAuth server discovery', () => {
  let ctx: MockCtx;
  let deps: HttpDeps;

  beforeEach(() => {
    vi.stubEnv('AUTH0_DOMAIN', 'test.auth0.com');
    ctx = createMockCtx();
    deps = createMockDeps();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  describe('GET /.well-known/oauth-authorization-server', () => {
    it('returns correct OAuth discovery metadata', async () => {
      const app = createApp(deps);
      const res = await app.request(
        'http://localhost/.well-known/oauth-authorization-server',
        {},
        ctx,
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe(
        'public, max-age=3600, stale-while-revalidate=86400',
      );
      const json = await res.json();
      expect(json).toEqual({
        issuer: 'http://localhost',
        authorization_endpoint: 'http://localhost/mcp/authorize',
        token_endpoint: 'http://localhost/mcp/token',
        registration_endpoint: 'http://localhost/mcp/register',
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'],
        code_challenge_methods_supported: ['S256'],
        authorization_response_iss_parameter_supported: true,
        scopes_supported: ['openid', 'profile', 'email'],
      });
    });

    it('uses request origin for endpoint URLs', async () => {
      const app = createApp(deps);
      const res = await app.request(
        'https://connect.trace-flow.dev/.well-known/oauth-authorization-server',
        {},
        ctx,
      );

      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.issuer).toBe('https://connect.trace-flow.dev');
      expect(json.authorization_endpoint).toBe('https://connect.trace-flow.dev/mcp/authorize');
    });

    it('does not advertise the production Convex site as an authorization server', async () => {
      const app = createApp(deps);
      const res = await app.request(
        'https://laudable-bison-427.convex.site/.well-known/oauth-authorization-server',
        {},
        ctx,
      );

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'forbidden_host' });
    });

    it('serves Preview OAuth discovery only at the deployment’s Convex site origin', async () => {
      vi.stubEnv('SENTRY_ENVIRONMENT', 'preview');
      const preview = 'https://test-preview-123.convex.site';
      vi.stubEnv('CONVEX_SITE_URL', preview);
      const app = createApp(deps);
      const discovery = '/.well-known/oauth-authorization-server';

      const response = await app.request(preview + discovery, {}, ctx);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ issuer: preview });

      for (const origin of [
        'https://connect.trace-flow.dev',
        'https://laudable-bison-427.convex.site',
        'https://hardy-iguana-812.convex.site',
        'https://another-preview-456.convex.site',
        'http://test-preview-123.convex.site',
        'https://test-preview-123.convex.site.evil.test',
      ]) {
        expect((await app.request(origin + discovery, {}, ctx)).status).toBe(403);
      }
    });
  });
});
