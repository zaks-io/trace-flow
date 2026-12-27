import { afterEach, describe, expect, it, vi } from 'vitest';
import { UNITS_PER_ADDON } from '@trace-flow/types';
import { internal } from '../_generated/api';
import { initConvexTest } from './convexTest.setup';

// Organization deletion sweeps billing rows and then waits for Analyst erasure, so billing writers
// that run late must neither record rows the sweep has passed nor charge the organization.

interface OrganizationState {
  deletionStartedAt?: number;
  deletedAt?: number;
}

const retiring: [string, OrganizationState][] = [
  ['being deleted', { deletionStartedAt: 1 }],
  ['deleted', { deletedAt: 1 }],
];

async function seedProOrganization(t: ReturnType<typeof initConvexTest>, state: OrganizationState) {
  return t.run(async (ctx) => {
    const ownerId = await ctx.db.insert('users', {
      email: 'billing@example.com',
      enabled: true,
      tokenIdentifier: 'billing',
    });
    const orgId = await ctx.db.insert('organizations', { name: 'Org', ownerId, ...state });
    await ctx.db.insert('subscriptions', {
      orgId,
      tier: 'pro',
      status: 'active',
      autoOverage: true,
      monthlyUnits: 1_000,
      addonUnits: 0,
      currentPeriodStart: 1,
      currentPeriodEnd: 2,
      currentPeriodOverageSpentCents: 0,
      addonPurchaseCount: 0,
    });
    return orgId;
  });
}

function billingState(t: ReturnType<typeof initConvexTest>) {
  return t.run(async (ctx) => ({
    usage: await ctx.db.query('usage').collect(),
    purchases: await ctx.db.query('addonPurchases').collect(),
    subscription: await ctx.db.query('subscriptions').first(),
    topups: (await ctx.db.system.query('_scheduled_functions').collect()).filter((job) =>
      job.name.includes('triggerAutoTopup'),
    ),
  }));
}

const fullUsage = { subscriptionUnitsUsed: 1_000, addonUnitsUsed: 0 };

describe('billing while an organization is deleted', () => {
  afterEach(() => vi.restoreAllMocks());

  it('records usage and starts an auto top-up for a live organization', async () => {
    const t = initConvexTest();
    const orgId = await seedProOrganization(t, {});

    await t.mutation(internal.billing.usage.recordUsage, {
      orgId,
      periodStart: 1,
      periodEnd: 2,
      ...fullUsage,
    });
    await t.mutation(internal.billing.usage.checkAutoTopup, {
      orgId,
      periodStart: Date.now(),
      ...fullUsage,
    });
    const reservation = await t.mutation(internal.billing.subscriptions.reserveAutoTopup, {
      orgId,
      amountCents: 1_000,
    });

    const state = await billingState(t);
    expect(state.usage).toHaveLength(1);
    expect(state.topups).toHaveLength(1);
    expect(reservation).toMatchObject({ ok: true });
  });

  it.each(retiring)(
    'records no usage and charges no top-up for an organization that is %s',
    async (_, organizationState) => {
      const t = initConvexTest();
      const orgId = await seedProOrganization(t, organizationState);

      await t.mutation(internal.billing.usage.recordUsage, {
        orgId,
        periodStart: 1,
        periodEnd: 2,
        ...fullUsage,
      });
      await t.mutation(internal.billing.usage.checkAutoTopup, {
        orgId,
        periodStart: Date.now(),
        ...fullUsage,
      });
      // A top-up queued before deletion began reaches the reservation, the last step before Stripe.
      const reservation = await t.mutation(internal.billing.subscriptions.reserveAutoTopup, {
        orgId,
        amountCents: 1_000,
      });

      const state = await billingState(t);
      expect(state.usage).toEqual([]);
      expect(state.topups).toEqual([]);
      expect(reservation).toEqual({ ok: false, reason: 'organization_deleting' });
      expect(state.subscription).toMatchObject({ currentPeriodOverageSpentCents: 0 });
    },
  );

  it.each(retiring)(
    'records no add-on purchase paid for an organization that is %s',
    async (_, organizationState) => {
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const t = initConvexTest();
      const orgId = await seedProOrganization(t, organizationState);

      await t.mutation(internal.billing.subscriptions.creditAddonPurchase, {
        orgId,
        units: UNITS_PER_ADDON,
        amountCents: 1_000,
        stripePaymentIntentId: 'pi_late',
        mode: 'manual',
      });

      const state = await billingState(t);
      expect(state.purchases).toEqual([]);
      expect(state.subscription).toMatchObject({ addonUnits: 0, addonPurchaseCount: 0 });
      // The charged payment is named so it can be refunded.
      expect(warned).toHaveBeenCalledWith(
        expect.stringContaining('Skipped an add-on purchase'),
        expect.objectContaining({ orgId, stripePaymentIntentId: 'pi_late' }),
      );
    },
  );

  it('fails a paid add-on for an organization that does not exist, so the webhook retries', async () => {
    const t = initConvexTest();
    const orgId = await seedProOrganization(t, {});
    await t.run((ctx) => ctx.db.delete(orgId));

    await expect(
      t.mutation(internal.billing.subscriptions.creditAddonPurchase, {
        orgId,
        units: UNITS_PER_ADDON,
        amountCents: 1_000,
        stripePaymentIntentId: 'pi_missing',
        mode: 'manual',
      }),
    ).rejects.toThrow('Organization not found');
  });
});
