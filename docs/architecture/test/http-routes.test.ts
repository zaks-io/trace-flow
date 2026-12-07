import { describe, expect, it } from 'vitest';
import { appRouterPath, appRouterRoutes, routeHandlerMethods } from './app-router-routes';
import { honoRoutes } from './hono-routes';

describe('honoRoutes', () => {
  it('reads routes registered on a Hono app the file creates', () => {
    const code = [
      "import { SERVER_CARD_PATH } from '@trace-flow/mcp-core';",
      "const OAUTH_PATH = '/.well-known/oauth-authorization-server';",
      'const app = new OpenAPIHono<{ Bindings: Env }>();',
      "app.doc('/openapi.json', {});",
      "app.get('/healthz', (c) => c.json({}));",
      'app.post(`/v1/traces`, handle);',
      "app.all('*', handle);",
      'app.get(SERVER_CARD_PATH, handle);',
      'app.get(OAUTH_PATH, handle);',
    ].join('\n');

    expect(honoRoutes(code)).toEqual([
      { method: 'GET', path: '/openapi.json' },
      { method: 'GET', path: '/healthz' },
      { method: 'POST', path: '/v1/traces' },
      { method: 'ALL', path: '*' },
      { method: 'GET', path: { name: 'SERVER_CARD_PATH', from: '@trace-flow/mcp-core' } },
      { method: 'GET', path: '/.well-known/oauth-authorization-server' },
    ]);
  });

  it('reads chained, multi-method and base-path registrations', () => {
    const code = [
      "const api = new Hono().basePath('/v1');",
      "api.get('/a', handle).post('/b', handle);",
      "api.on(['PUT', 'DELETE'], '/c', handle);",
      "const sub = new Hono().get('/', handle);",
    ].join('\n');

    expect(honoRoutes(code)).toEqual([
      { method: 'POST', path: '/v1/b' },
      { method: 'GET', path: '/v1/a' },
      { method: 'PUT', path: '/v1/c' },
      { method: 'DELETE', path: '/v1/c' },
      { method: 'GET', path: '/' },
    ]);
  });

  it('reads routes registered on a Hono app passed as a parameter', () => {
    const code = [
      'export function register(app: HonoWithConvex<ActionCtx>): void {',
      "  app.post('/usage/record', handle);",
      '}',
    ].join('\n');

    expect(honoRoutes(code)).toEqual([{ method: 'POST', path: '/usage/record' }]);
  });

  it('ignores calls on anything that is not a Hono app, including a shadowing name', () => {
    const code = [
      'const app = new Hono();',
      "c.get('logger', 1);",
      "env.API_KEYS.get('sub:org', 'json');",
      "app.use('*', cors());",
      "function read(app: Map<string, string>) { return app.get('key'); }",
    ].join('\n');

    expect(honoRoutes(code)).toEqual([]);
  });

  it('fails on registrations it cannot read', () => {
    const app = 'const app = new Hono();\n';
    expect(() => honoRoutes(`${app}app.get(\`/items/\${id}\`, handle);`, 'a.ts')).toThrow(
      /a\.ts:2: the route path is computed/,
    );
    expect(() => honoRoutes(`${app}app.route('/v2', other);`)).toThrow(/app\.route\(\)/);
    expect(() => honoRoutes(`${app}let path = '/x';\napp.get(path, handle);`)).toThrow(
      /not a string constant/,
    );
  });
});

describe('routeHandlerMethods', () => {
  it('reads exported functions, constants and re-exports named for HTTP methods', () => {
    const code = [
      'export async function GET() {}',
      'export const POST = handler;',
      "export { healthResponse as HEAD } from '../../health';",
      "export type { PUT } from './types';",
      'export const dynamic = "force-dynamic";',
      'export default function PATCH() {}',
      'function DELETE() {}',
    ].join('\n');

    expect(routeHandlerMethods(code)).toEqual(['GET', 'POST', 'HEAD']);
    expect(() => routeHandlerMethods("export * from './handlers';")).toThrow(/export \*/);
  });
});

describe('appRouterPath', () => {
  it('maps App Router files to URL paths without route groups or slots', () => {
    expect(appRouterPath('(public)/page.tsx')).toBe('/');
    expect(appRouterPath('(public)/invite/[token]/page.tsx')).toBe('/invite/[token]');
    expect(appRouterPath('app/@modal/settings/page.tsx')).toBe('/app/settings');
    expect(() => appRouterPath('(.)photo/[id]/page.tsx')).toThrow(/intercepting route/);
    expect(appRouterPath('.well-known/mcp/server-card.json/route.ts')).toBe(
      '/.well-known/mcp/server-card.json',
    );
  });
});

describe('appRouterRoutes', () => {
  it('serves metadata files at their URLs', () => {
    const none = () => '';
    expect(appRouterRoutes('sitemap.ts', none)).toEqual([{ method: 'GET', path: '/sitemap.xml' }]);
    expect(appRouterRoutes('opengraph-image.png', none)).toEqual([
      { method: 'GET', path: '/opengraph-image.png' },
    ]);
    expect(appRouterRoutes('blog/opengraph-image.tsx', none)).toEqual([
      { method: 'GET', path: '/blog/opengraph-image' },
    ]);
    expect(appRouterRoutes('opengraph-image.alt.txt', none)).toEqual([]);
    expect(appRouterRoutes('layout.tsx', none)).toEqual([]);
  });
});
