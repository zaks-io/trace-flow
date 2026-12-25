import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authenticateCollectorCredential, collectorCredKvKey, sha256Hex } from '@trace-flow/utils';
import { internal } from '../_generated/api';
import { s256Challenge } from '../httpRoutes/mcpPkce';
import { signState } from '../mcp/oauth';
import { initConvexTest } from './convexTest.setup';

const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const LOOPBACK = 'http://127.0.0.1:49152/callback';
const QUOTA_COPY = 'how much of your coding subscriptions you have used';

/** Bodies the KV sync wrote, by key. */
const kv = new Map<string, string>();

beforeEach(() => {
  vi.useFakeTimers();
  kv.clear();
  for (const [name, value] of Object.entries({
    AXIOM_TOKEN: '',
    MCP_JWT_SECRET: 'collector-scope-test-key',
    AUTH0_DOMAIN: 'auth.example',
    AUTH0_CLIENT_ID: 'client',
    AUTH0_CLIENT_SECRET: 'client-secret',
    CLOUDFLARE_ACCOUNT_ID: 'account',
    CLOUDFLARE_API_TOKEN: 'cloudflare-token',
    CLOUDFLARE_COLLECTOR_CREDS_NAMESPACE_ID: 'collector-namespace',
    CLOUDFLARE_KV_NAMESPACE_ID: 'other-namespace',
  })) {
    vi.stubEnv(name, value);
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.href === 'https://auth.example/oauth/token') {
        return Response.json({ access_token: 'token', token_type: 'Bearer', expires_in: 60 });
      }
      if (url.href === 'https://auth.example/userinfo') {
        return Response.json({
          sub: 'auth0|quota',
          email: 'quota@example.com',
          email_verified: true,
        });
      }
      if (url.pathname.includes('/collector-namespace/values/') && init?.method === 'PUT') {
        kv.set(decodeURIComponent(url.pathname.split('/values/')[1]!), String(init.body));
      }
      if (url.host === 'api.cloudflare.com') return Response.json({ success: true });
      throw new Error(`unexpected fetch: ${url.href}`);
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function seedMember(t: ReturnType<typeof initConvexTest>) {
  await t.run(async (ctx) => {
    const userId = await ctx.db.insert('users', {
      tokenIdentifier: 'https://auth.example/|auth0|quota',
      email: 'quota@example.com',
      enabled: true,
    });
    const orgId = await ctx.db.insert('organizations', { name: 'Quota', ownerId: userId });
    await ctx.db.patch(userId, { orgId });
    await ctx.db.insert('organizationMembers', {
      orgId,
      userId,
      role: 'owner',
      status: 'active',
      joinedAt: 1,
    });
  });
}

async function authorizePath(params: Record<string, string>): Promise<string> {
  const query = new URLSearchParams({
    redirect_uri: LOOPBACK,
    state: 'collector-nonce',
    code_challenge: await s256Challenge(VERIFIER),
    code_challenge_method: 'S256',
    ...params,
  });
  return `/collector/authorize?${query.toString()}`;
}

function hidden(html: string, name: string): string | undefined {
  return new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1];
}

/** Signs in through every real route, as a browser and a Collector would. */
async function signIn(t: ReturnType<typeof initConvexTest>, params: Record<string, string>) {
  const page = await t.fetch(await authorizePath(params));
  const consentHtml = await page.text();
  const cookie = page.headers.get('Set-Cookie')!.split(';', 1)[0]!;

  const scope = hidden(consentHtml, 'scope');
  const approved = await t.fetch(
    await authorizePath({
      ...(scope === undefined ? {} : { scope }),
      consent_token: hidden(consentHtml, 'consent_token')!,
    }),
    { headers: { Cookie: cookie } },
  );
  const state = /[?&;]state=([\w.-]+)/.exec(await approved.text())![1]!;

  const callback = await t.fetch(`/mcp/callback?code=auth0-code&state=${state}`, {
    headers: { Cookie: cookie },
  });
  const code = new URL(callback.headers.get('Location')!).searchParams.get('code')!;
  const token = await t.fetch('/collector/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, code_verifier: VERIFIER }).toString(),
  });
  const { secret } = await token.json();
  return { consentHtml, secret };
}

/** Resolves a secret the way the ingest Worker does, from what Convex wrote to KV. */
async function authenticate(t: ReturnType<typeof initConvexTest>, secret: string) {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  return authenticateCollectorCredential({ get: async (key) => kv.get(key) ?? null }, secret, {
    warn: vi.fn(),
    error: vi.fn(),
  });
}

describe('Collector Credential scopes', () => {
  it('carry an approved scope from the consent page to the ingest Worker', async () => {
    const t = initConvexTest();
    await seedMember(t);

    const { consentHtml, secret } = await signIn(t, { scope: 'provider_quota' });

    expect(consentHtml).toContain(QUOTA_COPY);
    const credential = await t.run((ctx) => ctx.db.query('collectorCredentials').unique());
    expect(credential?.scopes).toEqual(['provider_quota']);
    expect(await authenticate(t, secret)).toMatchObject({
      ok: true,
      credential: { scopes: ['provider_quota'] },
    });
  });

  it('are absent unless the Collector asked, and the page says nothing about quota', async () => {
    const t = initConvexTest();
    await seedMember(t);

    const { consentHtml, secret } = await signIn(t, {});

    expect(consentHtml).not.toContain(QUOTA_COPY);
    const credential = await t.run((ctx) => ctx.db.query('collectorCredentials').unique());
    expect(credential).not.toHaveProperty('scopes');
    expect(await authenticate(t, secret)).toMatchObject({ ok: true, credential: { scopes: [] } });
    const record = kv.get(collectorCredKvKey(await sha256Hex(secret)));
    expect(JSON.parse(record!)).not.toHaveProperty('scopes');
  });

  it('cannot be added to a request after the user approved it', async () => {
    const t = initConvexTest();
    const page = await t.fetch(await authorizePath({}));
    const consent_token = hidden(await page.text(), 'consent_token')!;

    const res = await t.fetch(await authorizePath({ scope: 'provider_quota', consent_token }), {
      headers: { Cookie: page.headers.get('Set-Cookie')!.split(';', 1)[0]! },
    });

    // The page is shown again, now naming the scope, rather than continuing to sign-in.
    expect(await res.text()).toContain(QUOTA_COPY);
  });

  it('are refused when unknown, empty or sent without PKCE', async () => {
    const t = initConvexTest();
    for (const scope of ['admin', 'provider_quota admin', '']) {
      expect((await t.fetch(await authorizePath({ scope }))).status).toBe(400);
    }
    const legacy = new URLSearchParams({ redirect_uri: LOOPBACK, scope: 'provider_quota' });
    expect((await t.fetch(`/collector/authorize?${legacy.toString()}`)).status).toBe(400);
  });

  it('are refused at the callback when the signed state names an unknown one', async () => {
    const t = initConvexTest();
    await seedMember(t);
    const state = await signState({
      consentNonce: 'nonce',
      clientState: 'collector:collector-nonce',
      redirectUri: LOOPBACK,
      codeChallenge: await s256Challenge(VERIFIER),
      codeChallengeMethod: 'S256',
      collectorScope: 'admin',
    });

    const res = await t.fetch(`/mcp/callback?code=auth0-code&state=${state}`, {
      headers: { Cookie: '__Host-trace-flow-collector-consent=nonce' },
    });

    expect(res.status).toBe(400);
    expect(await t.run((ctx) => ctx.db.query('collectorLoginCodes').collect())).toEqual([]);
  });

  it('are never granted by the older sign-in that returns the credential itself', async () => {
    const t = initConvexTest();
    await seedMember(t);
    const userId = await t.run(async (ctx) => (await ctx.db.query('users').unique())!._id);

    await t.mutation(internal.collectorLogin.mintForUser, { userId, collectorId: 'cli-legacy' });

    const credential = await t.run((ctx) => ctx.db.query('collectorCredentials').unique());
    expect(credential).not.toHaveProperty('scopes');
  });
});
