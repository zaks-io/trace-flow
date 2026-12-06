const MCP_OAUTH_HOSTS = new Set([
  'connect.trace-flow.dev',
  'hardy-iguana-812.convex.site',
  'localhost',
  '127.0.0.1',
  '[::1]',
]);

export function isAllowedMcpOAuthHost(request: Request): boolean {
  const url = new URL(request.url);
  if (process.env.SENTRY_ENVIRONMENT === 'preview') {
    return url.protocol === 'https:' && url.origin === process.env.CONVEX_SITE_URL;
  }
  return MCP_OAUTH_HOSTS.has(url.hostname);
}
