import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FunctionArgs } from 'convex/server';
import { internal } from '../_generated/api';
import { isNewSample, MAX_CURRENT_ACCOUNTS, PROVIDER_QUOTA_RETENTION_MS } from '../providerQuota';
import { initConvexTest } from './convexTest.setup';

const DAY_MS = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 11, 25, 12);
const RESET = 1_798_322_338;
const HASH = 'b'.repeat(64);

type Reading = FunctionArgs<typeof internal.providerQuota.report>['readings'][number];
type Window = Reading['windows'][number];

const window = (over: Partial<Window> = {}): Window => ({
  key: 'codex/primary',
  label: null,
  lengthMinutes: 10_080,
  usedPercent: 40,
  resetsAt: RESET,
  ...over,
});
const reading = (over: Partial<Reading> = {}): Reading => ({
  provider: 'codex',
  accountKey: 'a'.repeat(64),
  accountHint: 'u***@example.com',
  plan: 'pro',
  windows: [window()],
  ...over,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  vi.stubEnv('AXIOM_TOKEN', '');
  vi.stubEnv('AGENT_INGEST_SHARED_SECRET', 'agent-secret');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function seed(scopes?: 'provider_quota'[]) {
  const t = initConvexTest();
  const ids = await t.run(async (ctx) => {
    const member = async (name: string) =>
      ctx.db.insert('users', {
        tokenIdentifier: name,
        email: `${name}@example.com`,
        enabled: true,
      });
    const userId = await member('owner');
    const otherUserId = await member('other');
    const orgId = await ctx.db.insert('organizations', { name: 'Quota', ownerId: userId });
    for (const id of [userId, otherUserId]) {
      await ctx.db.patch(id, { orgId });
      await ctx.db.insert('organizationMembers', {
        orgId,
        userId: id,
        role: 'owner',
        status: 'active',
        joinedAt: 1,
      });
    }
    await ctx.db.insert('collectorCredentials', {
      hashedSecret: HASH,
      orgId,
      userId,
      collectorId: 'collector',
      status: 'active',
      scopes,
    });
    return { userId, otherUserId, orgId };
  });
  return { t, ...ids };
}

const samples = (t: ReturnType<typeof initConvexTest>) =>
  t.run((ctx) => ctx.db.query('providerQuotaSamples').collect());

describe('isNewSample', () => {
  it.each([
    ['the first reading', undefined, window(), true],
    ['the same reading', window(), window(), false],
    ['a change below one percent', window(), window({ usedPercent: 40.3 }), false],
    ['a new whole percentage', window(), window({ usedPercent: 41 }), true],
    ['a reset time that moved by seconds', window(), window({ resetsAt: RESET + 9 }), false],
    ['a new reset at the same percentage', window(), window({ resetsAt: RESET + 604_800 }), true],
    ['a reset the provider stopped reporting', window(), window({ resetsAt: null }), true],
    [
      'an untouched limit whose reset follows the clock',
      window({ usedPercent: 0 }),
      window({ usedPercent: 0, resetsAt: RESET + 300 }),
      false,
    ],
  ])('%s', (_label, previous, next, expected) => {
    expect(isNewSample(previous, next)).toBe(expected);
  });
});

describe('providerQuota.report', () => {
  it('keeps one current row per account and history only where a limit changed', async () => {
    const { t, orgId, userId } = await seed();
    const weekly = window({ key: 'codex/secondary', usedPercent: 10 });
    const report = (windows: Window[]) =>
      t.mutation(internal.providerQuota.report, {
        orgId,
        userId,
        readings: [reading({ windows })],
      });

    await report([window(), weekly]);
    vi.setSystemTime(START + 60_000);
    await report([window(), weekly]);
    vi.setSystemTime(START + 120_000);
    const accounts = await report([window({ usedPercent: 41 }), weekly]);

    expect(accounts).toEqual([
      {
        ...reading({ windows: [window({ usedPercent: 41 }), weekly] }),
        observedAt: START + 120_000,
      },
    ]);
    expect(await t.run((ctx) => ctx.db.query('providerQuotas').collect())).toHaveLength(1);
    expect(
      (await samples(t)).map(({ windowKey, usedPercent, observedAt }) => [
        windowKey,
        usedPercent,
        observedAt - START,
      ]),
    ).toEqual([
      ['codex/primary', 40, 0],
      ['codex/secondary', 10, 0],
      ['codex/primary', 41, 120_000],
    ]);
  });

  it('answers with the newest accounts when a user has reported too many', async () => {
    const { t, orgId, userId } = await seed();
    const key = (index: number) => index.toString(16).padStart(64, '0');
    let accounts;
    for (let index = 0; index <= MAX_CURRENT_ACCOUNTS; index += 1) {
      vi.setSystemTime(START + index);
      accounts = await t.mutation(internal.providerQuota.report, {
        orgId,
        userId,
        readings: [reading({ accountKey: key(index) })],
      });
    }
    expect(accounts?.map(({ accountKey }) => accountKey)).toEqual(
      Array.from({ length: MAX_CURRENT_ACCOUNTS }, (_, age) => key(MAX_CURRENT_ACCOUNTS - age)),
    );
  });

  it('returns only the caller’s accounts, and drops ones unseen for over a week', async () => {
    const { t, orgId, userId, otherUserId } = await seed();
    const report = (user: typeof userId, readings: Reading[]) =>
      t.mutation(internal.providerQuota.report, { orgId, userId: user, readings });

    await report(otherUserId, [reading({ accountHint: 'o***@example.com' })]);
    await report(userId, [reading()]);
    expect(await report(userId, [])).toEqual([{ ...reading(), observedAt: expect.any(Number) }]);

    vi.setSystemTime(START + 9 * DAY_MS);
    expect(await report(userId, [])).toEqual([]);
  });

  it('stores nothing for an organization being deleted', async () => {
    const { t, orgId, userId } = await seed();
    await t.run((ctx) => ctx.db.patch(orgId, { deletionStartedAt: START }));

    await expect(
      t.mutation(internal.providerQuota.report, { orgId, userId, readings: [reading()] }),
    ).resolves.toBeNull();
    expect(await samples(t)).toEqual([]);
  });
});

describe('POST /agent-ingest/provider-quota', () => {
  const post = (
    t: ReturnType<typeof initConvexTest>,
    body: Record<string, unknown>,
    secret = 'agent-secret',
  ) =>
    t.fetch('/agent-ingest/provider-quota', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ collectorId: 'collector', hashedSecret: HASH, ...body }),
    });

  it('stores readings for a credential that has the scope', async () => {
    const { t, orgId, userId } = await seed(['provider_quota']);

    const res = await post(t, { orgId, userId, readings: [reading()] });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      accounts: [{ ...reading(), observedAt: START }],
    });
  });

  it('refuses a wrong secret, a missing scope, a revoked credential and another user', async () => {
    const { t, orgId, userId, otherUserId } = await seed();
    const body = { orgId, userId, readings: [reading()] };

    expect((await post(t, body, 'wrong')).status).toBe(401);
    const unscoped = await post(t, body);
    expect(unscoped.status).toBe(403);
    await expect(unscoped.json()).resolves.toEqual({ error: 'scope_required' });

    await t.run(async (ctx) => {
      const credential = await ctx.db.query('collectorCredentials').unique();
      await ctx.db.patch(credential!._id, { scopes: ['provider_quota'] });
    });
    expect((await post(t, { ...body, userId: otherUserId })).status).toBe(404);

    await t.run(async (ctx) => {
      const credential = await ctx.db.query('collectorCredentials').unique();
      await ctx.db.patch(credential!._id, { status: 'revoked' });
    });
    expect((await post(t, body)).status).toBe(404);
    expect(await samples(t)).toEqual([]);
  });
});

describe('providerQuota.cleanupOldReadings', () => {
  it('deletes readings past retention and keeps the rest', async () => {
    const { t, orgId, userId } = await seed();
    const report = (accountKey: string) =>
      t.mutation(internal.providerQuota.report, {
        orgId,
        userId,
        readings: [reading({ accountKey })],
      });
    await report('a'.repeat(64));
    vi.setSystemTime(START + PROVIDER_QUOTA_RETENTION_MS + 1);
    await report('c'.repeat(64));

    await expect(t.mutation(internal.providerQuota.cleanupOldReadings, {})).resolves.toEqual({
      deleted: 2,
    });
    expect((await samples(t)).map((sample) => sample.accountKey)).toEqual(['c'.repeat(64)]);
  });
});
