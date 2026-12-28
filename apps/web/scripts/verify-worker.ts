import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const baseUrl = process.argv[2];
const expectedGatewayUrl = process.argv[3];
if (!baseUrl) {
  throw new Error(
    'Usage: bun run scripts/verify-worker.ts <local-worker-url> [expected-gateway-url]',
  );
}

const publicPaths = ['/', '/terms', '/privacy', '/security', '/docs', '/docs/quick-start'];
const fetchWorker = (pathname: string, init: RequestInit = {}) =>
  fetch(new URL(pathname, baseUrl), {
    ...init,
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
  });

for (const pathname of [...publicPaths, '/docs/%71uick-start']) {
  const response = await fetchWorker(pathname);
  assert.equal(response.status, 200, pathname);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const csp = response.headers.get('content-security-policy-report-only');
  assert(csp, `${pathname}: missing CSP`);
  assert(csp.includes("'strict-dynamic'"), `${pathname}: missing strict CSP`);
  const nonce = csp.match(/'nonce-([^']+)'/)?.[1];
  assert(nonce, `${pathname}: missing nonce`);
  assert(
    !csp
      .split(';')
      .find((part) => part.trim().startsWith('script-src'))
      ?.includes("'unsafe-inline'"),
  );
  const html = await response.text();
  let scriptCount = 0;
  for (const [, attributes, content] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    scriptCount++;
    const src = attributes.match(/\bsrc="([^"]+)"/i)?.[1];
    if (src) {
      assert(attributes.includes(`nonce="${nonce}"`), `${pathname}: unprotected external script`);
      const integrity = attributes.match(/\bintegrity="([^"]+)"/i)?.[1];
      const script = await fetchWorker(src);
      assert.equal(script.status, 200, src);
      const digest = createHash('sha384')
        .update(Buffer.from(await script.arrayBuffer()))
        .digest('base64');
      assert.equal(integrity, `sha384-${digest}`, `${pathname}: wrong external integrity`);
    } else {
      const digest = createHash('sha384').update(content).digest('base64');
      assert(csp.includes(`'sha384-${digest}'`), `${pathname}: unprotected inline script`);
    }
  }
  assert(scriptCount > 0, `${pathname}: missing framework scripts`);
  const second = await fetchWorker(pathname);
  assert(!second.headers.get('content-security-policy-report-only')?.includes(`'nonce-${nonce}'`));
  await second.body?.cancel();
  console.log(`${pathname}: 200, fresh strict CSP, ${scriptCount} protected scripts`);
}

const homepage = await fetchWorker('/');
assert(homepage.headers.get('link')?.includes('rel="api-catalog"'));
assert(homepage.headers.get('vary')?.toLowerCase().includes('accept'));
await homepage.body?.cancel();

for (const pathname of [
  '/llms.txt',
  '/.well-known/api-catalog',
  '/.well-known/ai-catalog.json',
  '/.well-known/mcp/server-card.json',
  '/.well-known/agent-skills/index.json',
  '/docs/collector.md',
  '/docs/mcp.md',
]) {
  const response = await fetchWorker(pathname);
  assert.equal(response.status, 200, pathname);
  await response.body?.cancel();
}

async function assertRewrittenGatewayMarkdown(
  pathname: string,
  method: 'GET' | 'HEAD',
  expectedCanonical?: string,
) {
  let response = await fetchWorker(pathname, { method, headers: { host: 'evil.example' } });
  if (expectedCanonical && response.status === 307) {
    const location = response.headers.get('location');
    assert(location, `${method} ${pathname}: missing 307 Location`);
    assert.equal(
      new URL(location, baseUrl).pathname,
      expectedCanonical,
      `${method} ${pathname}: unexpected redirect target ${location}`,
    );
    await response.body?.cancel();
    response = await fetchWorker(expectedCanonical, { method, headers: { host: 'evil.example' } });
  }
  assert.equal(response.status, 200, `${method} ${pathname}`);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert(
    response.headers.get('content-type')?.includes('text/markdown'),
    `${method} ${pathname}: expected text/markdown`,
  );
  assert.equal(response.headers.get('cache-control'), 'no-store', `${method} ${pathname}`);
  const body = await response.text();
  if (method === 'HEAD') {
    assert.equal(body, '', `HEAD ${pathname}: expected empty body`);
    return;
  }
  assert(!body.includes('gateway.trace-flow.dev'), `${pathname}: leaked prod gateway`);
  assert(!body.includes('https://trace-flow.dev'), `${pathname}: leaked prod site`);
  assert(!body.includes('evil.example'), `${pathname}: reflected untrusted Host`);
  if (expectedGatewayUrl) {
    assert(body.includes(expectedGatewayUrl), `${pathname}: missing configured gateway`);
  }
  if ((expectedCanonical ?? pathname) === '/agents.md') {
    assert(body.includes(`${baseUrl}/app?view=api`), `${pathname}: missing configured site`);
  }
}

const gatewayMarkdownPaths = [
  '/agents.md',
  '/docs/quick-start.md',
  '/docs/sdk-reference.md',
  '/docs/opentelemetry.md',
];
for (const pathname of gatewayMarkdownPaths) {
  for (const method of ['GET', 'HEAD'] as const) {
    await assertRewrittenGatewayMarkdown(pathname, method);
  }
}

for (const [encoded, canonical] of [
  ['/%61gents.md', '/agents.md'],
  ['/docs/%71uick-start.md', '/docs/quick-start.md'],
]) {
  for (const method of ['GET', 'HEAD'] as const) {
    await assertRewrittenGatewayMarkdown(encoded, method, canonical);
  }
}

const llmsRes = await fetchWorker('/llms.txt', { headers: { host: 'evil.example' } });
assert.equal(llmsRes.status, 200, '/llms.txt');
assert.equal(llmsRes.headers.get('cache-control'), 'no-store');
const llmsBody = await llmsRes.text();
assert(llmsBody.includes(`${baseUrl}/agents.md`), '/llms.txt should use configured APP_BASE_URL');
if (expectedGatewayUrl) {
  assert(llmsBody.includes(expectedGatewayUrl), '/llms.txt should use configured gateway');
}
assert(!llmsBody.includes('evil.example'), '/llms.txt must ignore untrusted inbound Host');

const resourceMetadata = await fetchWorker('/.well-known/oauth-protected-resource');
assert.equal(resourceMetadata.status, 307);
assert.equal(
  new URL(resourceMetadata.headers.get('location')!).pathname,
  '/.well-known/oauth-protected-resource',
);
await resourceMetadata.body?.cancel();

for (const pathname of [
  '/_next/static/missing.js',
  '/favicon.svg/missing',
  '/robots.txt/missing',
  '/docs/missing',
]) {
  const response = await fetchWorker(pathname);
  assert.equal(response.status, 404, pathname);
  await response.body?.cancel();
}

for (const method of ['GET', 'HEAD']) {
  const response = await fetchWorker('/healthz', { method });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(await response.text(), method === 'HEAD' ? '' : '{"status":"ok"}');
}

const app = await fetchWorker('/app');
assert.equal(app.status, 307);
assert.equal(new URL(app.headers.get('location')!, baseUrl).pathname, '/auth/login');
await app.body?.cancel();
console.log('Discovery, machine paths, 404s, health probes and signed-out /app passed');
