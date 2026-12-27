import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SubscriptionTier } from '@trace-flow/types';
import { internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import { mockCleanupTransport } from './agentSnapshotCleanup.helpers';
import { initConvexTest } from './convexTest.setup';

beforeEach(() => {
  vi.stubEnv('TINYBIRD_ADMIN_TOKEN', 'admin');
  vi.stubEnv('TINYBIRD_API_URL', 'https://tinybird.test');
});
afterEach(() => {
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

it('deletes history older than a year for every live organization except Unlimited ones', async () => {
  const t = initConvexTest();
  const hobby = await seedOrg(t, 'hobby');
  const pro = await seedOrg(t, 'pro');
  const unsubscribed = await seedOrg(t, null);
  await seedOrg(t, 'unlimited');
  await seedOrg(t, 'pro', { deletionStartedAt: 1 });
  const { deletes } = mockCleanupTransport([]);

  await t.action(internal.agentHistoryExpiry.run, {});

  const orgs = `OrgId IN ('${hobby}', '${pro}', '${unsubscribed}')`;
  expect(deletes).toHaveLength(16);
  expect(new Set(deletes.map(({ datasource }) => datasource)).size).toBe(16);
  for (const { condition } of deletes) {
    expect(condition.startsWith(`${orgs} AND `)).toBe(true);
    expect(condition.endsWith(" < toDate('2025-09-13')")).toBe(true);
  }
  expect(deletes[deletes.length - 1]?.datasource).toBe('agent_snapshot_manifest');
});

it('stops deleting for an organization granted Unlimited during the run', async () => {
  const t = initConvexTest();
  await seedOrg(t, 'hobby');
  const granted = await seedOrg(t, 'pro');
  const { deletes } = mockCleanupTransport({
    onDeleteRequest: async (callIndex) => {
      if (callIndex === 0) {
        await t.mutation(internal.admin.admin.forceActivateSubscription, {
          orgId: granted,
          tier: 'unlimited',
        });
      }
      return undefined;
    },
  });

  await t.action(internal.agentHistoryExpiry.run, {});

  expect(deletes[0]?.condition).toContain(granted);
  for (const { condition } of deletes.slice(1)) expect(condition).not.toContain(granted);
});

it('sends no delete when every organization is Unlimited', async () => {
  const t = initConvexTest();
  await seedOrg(t, 'unlimited');
  const { deletes } = mockCleanupTransport([]);
  await t.action(internal.agentHistoryExpiry.run, {});
  expect(deletes).toEqual([]);
});
