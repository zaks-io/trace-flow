import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { internal } from '../_generated/api';
import { seedOrganizationMembership } from './organizationMembership.setup';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function seedUnlimited() {
  const world = await seedOrganizationMembership();
  await world.t.mutation(internal.admin.admin.forceActivateSubscription, {
    orgId: world.orgId,
    tier: 'unlimited',
  });
  const subscription = () => world.t.run((ctx) => ctx.db.get(world.subscriptionId));
  return { ...world, subscription };
}

it('grants the unlimited quota through admin activation', async () => {
  const { subscription } = await seedUnlimited();
  expect(await subscription()).toMatchObject({
    tier: 'unlimited',
    status: 'active',
    monthlyUnits: 999_999_999,
  });
});

it('ignores Stripe tier changes and payment lapses', async () => {
  const { t, orgId, subscription } = await seedUnlimited();
  const granted = await subscription();
  for (const tier of ['pro', 'hobby'] as const) {
    await t.mutation(internal.billing.subscriptions.setTier, { orgId, tier });
  }
  await t.mutation(internal.billing.subscriptions.upsertStripeSubscriptionState, {
    orgId,
    status: 'grace',
    stripeSubscriptionId: 'sub_leftover',
    currentPeriodStart: 1,
    currentPeriodEnd: 2,
    cancelAtPeriodEnd: true,
  });
  await t.mutation(internal.billing.subscriptions.scheduleGraceSuspension, { orgId });

  const current = await subscription();
  expect(current).toMatchObject({
    tier: 'unlimited',
    status: 'active',
    monthlyUnits: 999_999_999,
    stripeSubscriptionId: 'sub_leftover',
    currentPeriodStart: granted?.currentPeriodStart,
    currentPeriodEnd: granted?.currentPeriodEnd,
  });
  expect(current?.cancelAtPeriodEnd).toBeUndefined();
  expect(current?.gracePeriodSchedulerId).toBeUndefined();
});

it('detaches a deleted Stripe subscription without scheduling data deletion', async () => {
  const { t, orgId, subscriptionId, subscription } = await seedUnlimited();
  await t.run((ctx) => ctx.db.patch(subscriptionId, { stripeSubscriptionId: 'sub_old' }));

  await t.mutation(internal.billing.subscriptions.revertToHobby, { orgId });

  const current = await subscription();
  expect(current).toMatchObject({ tier: 'unlimited', status: 'active' });
  expect(current?.stripeSubscriptionId).toBeUndefined();
  expect(current?.deletionSchedulerId).toBeUndefined();
});

it('returns to a Stripe-managed tier only through admin activation', async () => {
  const { t, orgId, subscription } = await seedUnlimited();
  await t.mutation(internal.admin.admin.forceActivateSubscription, { orgId, tier: 'pro' });
  await t.mutation(internal.billing.subscriptions.setTier, { orgId, tier: 'hobby' });
  expect(await subscription()).toMatchObject({ tier: 'hobby' });
});

it('ignores a cancellation deletion that was already running when the tier was granted', async () => {
  const { t, orgId } = await seedUnlimited();
  const claim = (args: { adminRetry?: boolean }) =>
    t.mutation(internal.admin.orgDeletion.claimOrgDeletion, { orgId, runId: 'run', ...args });

  expect(await claim({})).toBe(false);
  expect((await t.run((ctx) => ctx.db.get(orgId)))?.deletionStartedAt).toBeUndefined();
  expect(await claim({ adminRetry: true })).toBe(true);
  await expect(
    t.mutation(internal.admin.admin.forceActivateSubscription, { orgId, tier: 'unlimited' }),
  ).rejects.toThrow('being deleted');
});

it('turns off automatic top-ups, so late Unlimited usage cannot charge after a downgrade', async () => {
  const { t, orgId, subscriptionId, subscription } = await seedUnlimited();
  await t.run((ctx) => ctx.db.patch(subscriptionId, { tier: 'pro', autoOverage: true }));
  await t.mutation(internal.admin.admin.forceActivateSubscription, { orgId, tier: 'unlimited' });
  await t.mutation(internal.admin.admin.forceActivateSubscription, { orgId, tier: 'pro' });

  await t.mutation(internal.billing.usage.checkAutoTopup, {
    orgId,
    subscriptionUnitsUsed: 5_000_000,
    addonUnitsUsed: 0,
  });

  const current = await subscription();
  expect(current?.autoOverage).toBe(false);
  expect(current?.autoTopupPendingSince).toBeUndefined();
});
