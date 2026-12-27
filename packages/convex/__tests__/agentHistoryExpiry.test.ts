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

const TIER_LOCKED = 'Agent history is being deleted. Change the tier after it finishes.';

async function changeTier(
  t: ReturnType<typeof initConvexTest>,
  orgId: Id<'organizations'>,
  tier: SubscriptionTier,
) {
  return await t.mutation(internal.admin.admin.forceActivateSubscription, { orgId, tier });
}

// The mocked transport replaces `Date.now`, which would otherwise stand still.
const clock = () => new Date().getTime();

/** Waits for the scheduled retry to be due, then executes it. */
async function retry(t: ReturnType<typeof initConvexTest>): Promise<void> {
  vi.setSystemTime(clock() + 35 * 60 * 1000);
  await t.action(internal.agentHistoryExpiry.run, {});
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

it('refuses to move an organization onto or off Unlimited until the sweep has finished', async () => {
  const t = initConvexTest();
  const pro = await seedOrg(t, 'pro');
  const unlimited = await seedOrg(t, 'unlimited');
  const changeTiers = async () => [
    await changeTier(t, pro, 'unlimited').catch((error: Error) => error.message),
    await changeTier(t, unlimited, 'pro').catch((error: Error) => error.message),
  ];
  const refusals: unknown[] = [];
  mockCleanupTransport({
    onDeleteRequest: async () => {
      refusals.push(...(await changeTiers()));
      return undefined;
    },
  });

  await sweep(t);

  expect(refusals).toHaveLength(32);
  expect(new Set(refusals)).toEqual(new Set([TIER_LOCKED]));
  await changeTier(t, pro, 'unlimited');
  await changeTier(t, unlimited, 'pro');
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
  await expect(changeTier(t, orgId, 'unlimited')).rejects.toThrow(TIER_LOCKED);
});

it('continues from the failed table on the next run', async () => {
  const t = initConvexTest();
  await seedOrg(t, 'pro');
  const { deletes } = mockCleanupTransport({
    now: clock,
    failOnDeleteCall: (index) => index === 2,
  });

  await expect(sweep(t)).rejects.toThrow('Tinybird deletion job failed');
  expect(await readSweep(t)).toMatchObject({ tableIndex: 2, attempts: 1 });
  const { nextRunId } = (await readSweep(t))!;
  expect(await t.run((ctx) => ctx.db.system.get(nextRunId!))).toMatchObject({
    state: { kind: 'pending' },
  });

  // A manual run cannot overlap one that may still be working.
  await expect(t.action(internal.agentHistoryExpiry.run, {})).rejects.toThrow('still active');
  expect(deletes).toHaveLength(3);

  await retry(t);
  expect(deletes).toHaveLength(17);
  expect(deletes[3]).toEqual(deletes[2]);
  expect(await readSweep(t)).toBeNull();
});

it('skips a table that keeps failing and keeps tiers locked until a sweep completes', async () => {
  const t = initConvexTest();
  const orgId = await seedOrg(t, 'pro');
  const table = 'agent_file_event_fact_versions';
  let failing = true;
  const { deletes } = mockCleanupTransport({
    now: clock,
    failOnDeleteCall: (_index, datasource) => failing && datasource === table,
  });

  await expect(sweep(t)).rejects.toThrow('Tinybird deletion job failed');
  for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++) {
    await expect(retry(t)).rejects.toThrow('Tinybird deletion job failed');
  }
  await expect(retry(t)).rejects.toThrow(`Expired agent history was not deleted from ${table}`);

  expect(deletes.filter(({ datasource }) => datasource === table)).toHaveLength(MAX_ATTEMPTS);
  expect(new Set(deletes.map(({ datasource }) => datasource)).size).toBe(16);
  await expect(changeTier(t, orgId, 'unlimited')).rejects.toThrow(TIER_LOCKED);

  failing = false;
  deletes.length = 0;
  await sweep(t);
  expect(deletes).toHaveLength(16);
  expect(await readSweep(t)).toBeNull();
  await changeTier(t, orgId, 'unlimited');
});

it('schedules a retry together with the first run, in case that run is lost', async () => {
  const t = initConvexTest();
  await t.mutation(internal.agentHistoryExpiry.start, {});
  const jobs = await t.run((ctx) => ctx.db.system.query('_scheduled_functions').collect());
  expect(jobs.map(({ scheduledTime }) => scheduledTime - Date.now())).toEqual([0, 35 * 60 * 1000]);
  expect((await readSweep(t))?.nextRunId).toBe(jobs[1]?._id);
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
