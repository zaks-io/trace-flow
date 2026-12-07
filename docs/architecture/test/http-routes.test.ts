import { describe, expect, it } from 'vitest';
import { appRouterPath, honoRoutes, routeHandlerMethods } from './http-routes';

describe('honoRoutes', () => {
  it('reads routes registered on a Hono app the file creates', () => {
    const code = [
      'const app = new OpenAPIHono<{ Bindings: Env }>();',
      "app.doc('/openapi.json', {});",
      "app.get('/healthz', (c) => c.json({}));",
      'app.post(`/v1/traces`, handle);',
      "app.all('*', handle);",
      'app.get(SERVER_CARD_PATH, handle);',
    ].join('\n');

    expect(honoRoutes(code)).toEqual([
      { method: 'GET', path: '/openapi.json' },
      { method: 'GET', path: '/healthz' },
      { method: 'POST', path: '/v1/traces' },
      { method: 'ALL', path: '*' },
      { method: 'GET', path: 'SERVER_CARD_PATH' },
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

  it('ignores calls on anything that is not a Hono app', () => {
    const code = [
      'const app = new Hono();',
      "c.get('logger', 1);",
      "env.API_KEYS.get('sub:org', 'json');",
      "app.use('*', cors());",
      'app.get(`/items/${id}`, handle);',
    ].join('\n');

    expect(honoRoutes(code)).toEqual([]);
  });
});

describe('routeHandlerMethods', () => {
  it('reads exported functions, constants and re-exports named for HTTP methods', () => {
    const code = [
      'export async function GET() {}',
      'export const POST = handler;',
      "export { healthResponse as HEAD } from '../../health';",
      'export const dynamic = "force-dynamic";',
      'function DELETE() {}',
    ].join('\n');

    expect(routeHandlerMethods(code)).toEqual(['GET', 'POST', 'HEAD']);
  });
});

describe('appRouterPath', () => {
  it('maps App Router files to URL paths without route groups', () => {
    expect(appRouterPath('(public)/page.tsx')).toBe('/');
    expect(appRouterPath('(public)/invite/[token]/page.tsx')).toBe('/invite/[token]');
    expect(appRouterPath('.well-known/mcp/server-card.json/route.ts')).toBe(
      '/.well-known/mcp/server-card.json',
    );
  });
});
