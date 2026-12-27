import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SubscriptionTier } from '@trace-flow/types';
import { internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import { mockCleanupTransport } from './agentSnapshotCleanup.helpers';
import { initConvexTest } from './convexTest.setup';
import { MAX_ATTEMPTS } from '../agentHistoryExpiry';

beforeEach(() => {
  // Scheduled runs never fire on their own; each test calls them.
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime('2026-09-13T01:00:00Z');
  vi.stubEnv('TINYBIRD_ADMIN_TOKEN', 'admin');
  vi.stubEnv('TINYBIRD_API_URL', 'https://tinybird.test');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function seedOrg(
  t: ReturnType<typeof initConvexTest>,
  tier: SubscriptionTier | null,
  organization: { deletionStartedAt?: number } = {},
): Promise<Id<'organizations'>> {
  return await t.run(async (ctx) => {
    const ownerId = await ctx.db.insert('users', {
      tokenIdentifier: `https://auth.example/|auth0|${crypto.randomUUID()}`,
      email: 'expiry@example.com',
      enabled: true,
    });
    const orgId = await ctx.db.insert('organizations', { name: 'Org', ownerId, ...organization });
    if (tier) {
      await ctx.db.insert('subscriptions', {
        orgId,
        tier,
        status: 'active',
        monthlyUnits: 1,
        addonUnits: 0,
        addonPurchaseCount: 0,
        currentPeriodOverageSpentCents: 0,
        currentPeriodStart: 1,
        currentPeriodEnd: 2,
      });
    }
    return orgId;
  });
}

/** Starts a sweep and executes its first run. */
async function sweep(t: ReturnType<typeof initConvexTest>): Promise<void> {
  await t.mutation(internal.agentHistoryExpiry.start, {});
  await t.action(internal.agentHistoryExpiry.run, {});
}

async function readSweep(t: ReturnType<typeof initConvexTest>) {
  return await t.run((ctx) => ctx.db.query('agentHistoryExpiryState').unique());
}

it('deletes history older than a year for every live organization except Unlimited ones', async () => {
  const t = initConvexTest();
  const hobby = await seedOrg(t, 'hobby');
  const pro = await seedOrg(t, 'pro');
  const unsubscribed = await seedOrg(t, null);
  await seedOrg(t, 'unlimited');
  await seedOrg(t, 'pro', { deletionStartedAt: 1 });
  const { deletes } = mockCleanupTransport([]);

  await sweep(t);

  const orgs = `OrgId IN ('${hobby}', '${pro}', '${unsubscribed}')`;
  expect(deletes).toHaveLength(16);
  expect(new Set(deletes.map(({ datasource }) => datasource)).size).toBe(16);
  for (const { condition } of deletes) {
    expect(condition.startsWith(`${orgs} AND `)).toBe(true);
    expect(condition.endsWith(" < toDate('2025-09-13')")).toBe(true);
  }
  expect(deletes[deletes.length - 1]?.datasource).toBe('agent_snapshot_manifest');
});

it('refuses an Unlimited grant until the sweep has finished', async () => {
  const t = initConvexTest();
  const orgId = await seedOrg(t, 'pro');
  const grant = () =>
    t.mutation(internal.admin.admin.forceActivateSubscription, { orgId, tier: 'unlimited' });
  const refusals: unknown[] = [];
  mockCleanupTransport({
    onDeleteRequest: async () => {
      refusals.push(await grant().catch((error: Error) => error.message));
      return undefined;
    },
  });

  await sweep(t);

  expect(refusals).toHaveLength(16);
  expect(new Set(refusals)).toEqual(
    new Set(['Agent history is being deleted. Grant Unlimited after it finishes.']),
  );
  await grant();
});

it('refuses an Unlimited grant while a delete is unconfirmed', async () => {
  const t = initConvexTest();
  const orgId = await seedOrg(t, 'pro');
  await t.run(async (ctx) => {
    await ctx.db.insert('agentSnapshotCleanupState', {
      key: 'singleton',
      pendingDeleteJobId: 'job',
      pendingDeleteStatus: 'running',
      updatedAt: 1,
    });
  });
  await expect(
    t.mutation(internal.admin.admin.forceActivateSubscription, { orgId, tier: 'unlimited' }),
  ).rejects.toThrow('Agent history is being deleted');
});

it('continues from the failed table on the next run', async () => {
  const t = initConvexTest();
  await seedOrg(t, 'pro');
  const { deletes } = mockCleanupTransport({ failOnDeleteCall: (index) => index === 2 });

  await expect(sweep(t)).rejects.toThrow('Tinybird deletion job failed');
  expect(await readSweep(t)).toMatchObject({ tableIndex: 2, attempts: 1 });
  const { nextRunId } = (await readSweep(t))!;
  expect(await t.run((ctx) => ctx.db.system.get(nextRunId!))).toMatchObject({
    state: { kind: 'pending' },
  });

  await t.action(internal.agentHistoryExpiry.run, {});
  expect(deletes).toHaveLength(17);
  expect(deletes[3]).toEqual(deletes[2]);
  expect(await readSweep(t)).toBeNull();
});

it('skips a table that keeps failing, finishes the others and then reports it', async () => {
  const t = initConvexTest();
  await seedOrg(t, 'pro');
  const failing = 'agent_file_event_fact_versions';
  const { deletes } = mockCleanupTransport({
    failOnDeleteCall: (_index, datasource) => datasource === failing,
  });

  await expect(sweep(t)).rejects.toThrow('Tinybird deletion job failed');
  for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++) {
    await expect(t.action(internal.agentHistoryExpiry.run, {})).rejects.toThrow(
      'Tinybird deletion job failed',
    );
  }
  await expect(t.action(internal.agentHistoryExpiry.run, {})).rejects.toThrow(
    `Expired agent history was not deleted from ${failing}`,
  );

  expect(deletes.filter(({ datasource }) => datasource === failing)).toHaveLength(MAX_ATTEMPTS);
  expect(new Set(deletes.map(({ datasource }) => datasource)).size).toBe(16);
  expect(await readSweep(t)).toBeNull();
});

it('hands over to a new run before its time runs out', async () => {
  const t = initConvexTest();
  await seedOrg(t, 'pro');
  let now = Date.parse('2026-09-13T01:00:00Z');
  const { deletes } = mockCleanupTransport({
    now: () => now,
    onDeleteRequest: async () => {
      now += 2 * 60 * 1000;
      return undefined;
    },
  });

  await sweep(t);
  expect(deletes).toHaveLength(3);
  expect(await readSweep(t)).toMatchObject({ tableIndex: 3, attempts: 0, oldestDay: '2025-09-13' });

  for (let runs = 0; runs < 5; runs++) await t.action(internal.agentHistoryExpiry.run, {});
  expect(new Set(deletes.map(({ datasource }) => datasource)).size).toBe(16);
  expect(deletes).toHaveLength(16);
  expect(await readSweep(t)).toBeNull();
});

it('leaves a sweep that still has a run scheduled alone', async () => {
  const t = initConvexTest();
  await t.mutation(internal.agentHistoryExpiry.start, {});
  const first = await readSweep(t);
  await t.mutation(internal.agentHistoryExpiry.start, {});
  expect(await readSweep(t)).toEqual(first);
});

it('sends no delete when every organization is Unlimited', async () => {
  const t = initConvexTest();
  await seedOrg(t, 'unlimited');
  const { deletes } = mockCleanupTransport([]);
  await sweep(t);
  expect(deletes).toEqual([]);
});
