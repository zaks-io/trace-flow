import { describe, expect, it } from 'vitest';
import { api, internal } from '../_generated/api';
import { initConvexTest } from './convexTest.setup';

async function seedOrgAndOwner(transactionLimits?: Parameters<typeof initConvexTest>[0]) {
  const t = initConvexTest(transactionLimits);
  const tokenIdentifier = 'https://auth.example/|auth0|cleanup-owner';
  const ids = await t.run(async (ctx) => {
    const userId = await ctx.db.insert('users', {
      tokenIdentifier,
      email: 'owner@example.com',
      enabled: true,
    });
    const orgId = await ctx.db.insert('organizations', {
      name: 'Cleanup Org',
      ownerId: userId,
    });
    await ctx.db.patch(userId, { orgId });
    await ctx.db.insert('organizationMembers', {
      orgId,
      userId,
      role: 'owner',
      status: 'active',
      joinedAt: 1,
    });
    return { userId, orgId };
  });
  return { t, tokenIdentifier, ...ids };
}

describe('migrations/contractCleanup', () => {
  it('supports dry-run, paginates, backfills missing org IDs, clears matched subscription copies, and preserves conflicts', async () => {
    const { t, userId, orgId: matchedOrgId } = await seedOrgAndOwner();

    const seeded = await t.run(async (ctx) => {
      await ctx.db.patch(matchedOrgId, { stripeCustomerId: 'cus_matched' });
      const matchedSubId = await ctx.db.insert('subscriptions', {
        orgId: matchedOrgId,
        tier: 'pro',
        status: 'active',
        monthlyUnits: 100_000,
        addonUnits: 0,
        currentPeriodStart: 1,
        currentPeriodEnd: 2,
        currentPeriodOverageSpentCents: 0,
        addonPurchaseCount: 0,
        stripeCustomerId: 'cus_matched',
      });

      const needsBackfillOrgId = await ctx.db.insert('organizations', {
        name: 'Missing Org Customer',
        ownerId: userId,
      });
      const needsBackfillSubId = await ctx.db.insert('subscriptions', {
        orgId: needsBackfillOrgId,
        tier: 'pro',
        status: 'active',
        monthlyUnits: 100_000,
        addonUnits: 0,
        currentPeriodStart: 1,
        currentPeriodEnd: 2,
        currentPeriodOverageSpentCents: 0,
        addonPurchaseCount: 0,
        stripeCustomerId: 'cus_backfill',
      });

      const conflictOrgId = await ctx.db.insert('organizations', {
        name: 'Conflict Org',
        ownerId: userId,
        stripeCustomerId: 'cus_org_actual',
      });
      const conflictSubId = await ctx.db.insert('subscriptions', {
        orgId: conflictOrgId,
        tier: 'pro',
        status: 'active',
        monthlyUnits: 100_000,
        addonUnits: 0,
        currentPeriodStart: 1,
        currentPeriodEnd: 2,
        currentPeriodOverageSpentCents: 0,
        addonPurchaseCount: 0,
        stripeCustomerId: 'cus_sub_divergent',
      });

      const cleanOrgId = await ctx.db.insert('organizations', {
        name: 'Already Clean Org',
        ownerId: userId,
        stripeCustomerId: 'cus_clean',
      });
      const cleanSubId = await ctx.db.insert('subscriptions', {
        orgId: cleanOrgId,
        tier: 'hobby',
        status: 'active',
        monthlyUnits: 25_000,
        addonUnits: 0,
        currentPeriodStart: 1,
        currentPeriodEnd: 2,
        currentPeriodOverageSpentCents: 0,
        addonPurchaseCount: 0,
      });

      return {
        matchedSubId,
        needsBackfillOrgId,
        needsBackfillSubId,
        conflictOrgId,
        conflictSubId,
        cleanSubId,
      };
    });

    // Dry run defaults to true and leaves every row untouched
    const dryRun = await t.mutation(
      internal.migrations.contractCleanup.clearSubscriptionStripeCustomerIds,
      {},
    );
    expect(dryRun).toMatchObject({
      dryRun: true,
      scanned: 4,
      wouldPatch: 2,
      wouldBackfillOrgs: 1,
      patched: 0,
      backfilledOrgs: 0,
      skipped: 1,
      conflicts: 1,
      isDone: true,
    });
    expect((await t.run((ctx) => ctx.db.get(seeded.matchedSubId)))?.stripeCustomerId).toBe(
      'cus_matched',
    );

    // Execute across multiple pages (batchSize: 2)
    const page1 = await t.mutation(
      internal.migrations.contractCleanup.clearSubscriptionStripeCustomerIds,
      { dryRun: false, batchSize: 2 },
    );
    expect(page1.isDone).toBe(false);
    const page2 = await t.mutation(
      internal.migrations.contractCleanup.clearSubscriptionStripeCustomerIds,
      { dryRun: false, batchSize: 2, cursor: page1.continueCursor },
    );
    expect(page2.isDone).toBe(true);
    expect(page1.patched + page2.patched).toBe(2);
    expect(page1.backfilledOrgs + page2.backfilledOrgs).toBe(1);
    expect(page1.skipped + page2.skipped).toBe(1);
    expect(page1.conflicts + page2.conflicts).toBe(1);

    const after = await t.run(async (ctx) => ({
      matchedSub: await ctx.db.get(seeded.matchedSubId),
      backfillOrg: await ctx.db.get(seeded.needsBackfillOrgId),
      backfillSub: await ctx.db.get(seeded.needsBackfillSubId),
      conflictOrg: await ctx.db.get(seeded.conflictOrgId),
      conflictSub: await ctx.db.get(seeded.conflictSubId),
    }));
    expect(after.matchedSub?.stripeCustomerId).toBeUndefined();
    expect(after.backfillOrg?.stripeCustomerId).toBe('cus_backfill');
    expect(after.backfillSub?.stripeCustomerId).toBeUndefined();
    expect(after.conflictOrg?.stripeCustomerId).toBe('cus_org_actual');
    expect(after.conflictSub?.stripeCustomerId).toBe('cus_sub_divergent');

    // Idempotent rerun skips already-cleared rows and continues reporting unresolved conflicts
    const rerun = await t.mutation(
      internal.migrations.contractCleanup.clearSubscriptionStripeCustomerIds,
      { dryRun: false },
    );
    expect(rerun).toMatchObject({
      scanned: 4,
      wouldPatch: 0,
      patched: 0,
      skipped: 3,
      conflicts: 1,
      isDone: true,
    });

    await expect(
      t.mutation(internal.migrations.contractCleanup.clearSubscriptionStripeCustomerIds, {
        batchSize: Number.NaN,
      }),
    ).rejects.toThrow('batchSize must be a finite number');
  });

  it('flags cross-org, multi-sub, and blank-org Stripe conflicts consistently across page boundaries', async () => {
    const { t, userId, orgId: ownerOrgId } = await seedOrgAndOwner();

    const seeded = await t.run(async (ctx) => {
      const baseSub = {
        tier: 'pro' as const,
        status: 'active' as const,
        monthlyUnits: 100_000,
        addonUnits: 0,
        currentPeriodStart: 1,
        currentPeriodEnd: 2,
        currentPeriodOverageSpentCents: 0,
        addonPurchaseCount: 0,
      };
      await ctx.db.patch(ownerOrgId, { stripeCustomerId: 'cus_owned_by_org_a' });

      const otherOrgId = await ctx.db.insert('organizations', {
        name: 'Other Org Without Customer',
        ownerId: userId,
      });
      const collidingSubId = await ctx.db.insert('subscriptions', {
        ...baseSub,
        orgId: otherOrgId,
        stripeCustomerId: 'cus_owned_by_org_a',
      });

      const splitOrg1Id = await ctx.db.insert('organizations', {
        name: 'Split Page Org 1',
        ownerId: userId,
      });
      const splitSub1Id = await ctx.db.insert('subscriptions', {
        ...baseSub,
        orgId: splitOrg1Id,
        stripeCustomerId: 'cus_shared_across_pages',
      });
      const splitOrg2Id = await ctx.db.insert('organizations', {
        name: 'Split Page Org 2',
        ownerId: userId,
      });
      const splitSub2Id = await ctx.db.insert('subscriptions', {
        ...baseSub,
        orgId: splitOrg2Id,
        stripeCustomerId: 'cus_shared_across_pages',
      });

      const divergentMultiSubOrgId = await ctx.db.insert('organizations', {
        name: 'Multi-Sub Divergent Org',
        ownerId: userId,
      });
      const divergentSub1Id = await ctx.db.insert('subscriptions', {
        ...baseSub,
        orgId: divergentMultiSubOrgId,
        stripeCustomerId: 'cus_org_multi_a',
      });
      const divergentSub2Id = await ctx.db.insert('subscriptions', {
        ...baseSub,
        orgId: divergentMultiSubOrgId,
        stripeCustomerId: 'cus_org_multi_b',
      });

      const blankOrgId = await ctx.db.insert('organizations', {
        name: 'Blank Customer Org',
        ownerId: userId,
        stripeCustomerId: '',
      });
      const blankOrgSub1Id = await ctx.db.insert('subscriptions', {
        ...baseSub,
        orgId: blankOrgId,
        stripeCustomerId: 'cus_blank_a',
      });
      const blankOrgSub2Id = await ctx.db.insert('subscriptions', {
        ...baseSub,
        orgId: blankOrgId,
        stripeCustomerId: 'cus_blank_b',
      });

      const consistentMultiSubOrgId = await ctx.db.insert('organizations', {
        name: 'Multi-Sub Consistent Org',
        ownerId: userId,
      });
      const consistentSub1Id = await ctx.db.insert('subscriptions', {
        ...baseSub,
        orgId: consistentMultiSubOrgId,
        stripeCustomerId: 'cus_consistent_multi',
      });
      const consistentSub2Id = await ctx.db.insert('subscriptions', {
        ...baseSub,
        orgId: consistentMultiSubOrgId,
        stripeCustomerId: 'cus_consistent_multi',
      });

      return {
        otherOrgId,
        collidingSubId,
        splitOrg1Id,
        splitSub1Id,
        splitOrg2Id,
        splitSub2Id,
        divergentMultiSubOrgId,
        divergentSub1Id,
        divergentSub2Id,
        blankOrgId,
        blankOrgSub1Id,
        blankOrgSub2Id,
        consistentMultiSubOrgId,
        consistentSub1Id,
        consistentSub2Id,
      };
    });

    async function drainAllPages(dryRun: boolean, batchSize: number) {
      let cursor: string | null = null;
      let scanned = 0;
      let wouldPatch = 0;
      let wouldBackfillOrgs = 0;
      let patched = 0;
      let backfilledOrgs = 0;
      let skipped = 0;
      let conflicts = 0;
      for (;;) {
        const res: {
          scanned: number;
          wouldPatch: number;
          wouldBackfillOrgs: number;
          patched: number;
          backfilledOrgs: number;
          skipped: number;
          conflicts: number;
          isDone: boolean;
          continueCursor: string;
        } = await t.mutation(
          internal.migrations.contractCleanup.clearSubscriptionStripeCustomerIds,
          { dryRun, batchSize, cursor },
        );
        scanned += res.scanned;
        wouldPatch += res.wouldPatch;
        wouldBackfillOrgs += res.wouldBackfillOrgs;
        patched += res.patched;
        backfilledOrgs += res.backfilledOrgs;
        skipped += res.skipped;
        conflicts += res.conflicts;
        if (res.isDone) break;
        cursor = res.continueCursor;
      }
      return {
        scanned,
        wouldPatch,
        wouldBackfillOrgs,
        patched,
        backfilledOrgs,
        skipped,
        conflicts,
      };
    }

    const dryRunSingle = await drainAllPages(true, 100);
    expect(dryRunSingle).toEqual({
      scanned: 9,
      wouldPatch: 2,
      wouldBackfillOrgs: 1,
      patched: 0,
      backfilledOrgs: 0,
      skipped: 0,
      conflicts: 7,
    });

    // At batchSize: 1 without applying prior pages, both consistent subscriptions independently
    // see the org as still unbackfilled — matching what apply would do if invoked at that cursor.
    const dryRunPaged = await drainAllPages(true, 1);
    expect(dryRunPaged).toEqual({
      scanned: 9,
      wouldPatch: 2,
      wouldBackfillOrgs: 2,
      patched: 0,
      backfilledOrgs: 0,
      skipped: 0,
      conflicts: 7,
    });

    const appliedPaged = await drainAllPages(false, 1);
    expect(appliedPaged).toEqual({
      scanned: 9,
      wouldPatch: 2,
      wouldBackfillOrgs: 1,
      patched: 2,
      backfilledOrgs: 1,
      skipped: 0,
      conflicts: 7,
    });

    const after = await t.run(async (ctx) => ({
      otherOrg: await ctx.db.get(seeded.otherOrgId),
      collidingSub: await ctx.db.get(seeded.collidingSubId),
      splitOrg1: await ctx.db.get(seeded.splitOrg1Id),
      splitSub1: await ctx.db.get(seeded.splitSub1Id),
      splitOrg2: await ctx.db.get(seeded.splitOrg2Id),
      splitSub2: await ctx.db.get(seeded.splitSub2Id),
      divergentOrg: await ctx.db.get(seeded.divergentMultiSubOrgId),
      divergentSub1: await ctx.db.get(seeded.divergentSub1Id),
      divergentSub2: await ctx.db.get(seeded.divergentSub2Id),
      blankOrg: await ctx.db.get(seeded.blankOrgId),
      blankSub1: await ctx.db.get(seeded.blankOrgSub1Id),
      blankSub2: await ctx.db.get(seeded.blankOrgSub2Id),
      consistentOrg: await ctx.db.get(seeded.consistentMultiSubOrgId),
      consistentSub1: await ctx.db.get(seeded.consistentSub1Id),
      consistentSub2: await ctx.db.get(seeded.consistentSub2Id),
    }));
    expect(after.otherOrg?.stripeCustomerId).toBeUndefined();
    expect(after.collidingSub?.stripeCustomerId).toBe('cus_owned_by_org_a');
    expect(after.splitOrg1?.stripeCustomerId).toBeUndefined();
    expect(after.splitSub1?.stripeCustomerId).toBe('cus_shared_across_pages');
    expect(after.splitOrg2?.stripeCustomerId).toBeUndefined();
    expect(after.splitSub2?.stripeCustomerId).toBe('cus_shared_across_pages');
    expect(after.divergentOrg?.stripeCustomerId).toBeUndefined();
    expect(after.divergentSub1?.stripeCustomerId).toBe('cus_org_multi_a');
    expect(after.divergentSub2?.stripeCustomerId).toBe('cus_org_multi_b');
    expect(after.blankOrg?.stripeCustomerId).toBe('');
    expect(after.blankSub1?.stripeCustomerId).toBe('cus_blank_a');
    expect(after.blankSub2?.stripeCustomerId).toBe('cus_blank_b');
    expect(after.consistentOrg?.stripeCustomerId).toBe('cus_consistent_multi');
    expect(after.consistentSub1?.stripeCustomerId).toBeUndefined();
    expect(after.consistentSub2?.stripeCustomerId).toBeUndefined();
  });

  it('preserves exact dry-run/apply parity on resumed cursors and respects Convex transaction limits on high-fanout orgs', async () => {
    const { t, orgId } = await seedOrgAndOwner(true);

    // 1) Resumed cursor parity: dry-run page 1 to obtain cursor, then compare dry-run vs apply at page 2
    await t.run(async (ctx) => {
      const baseSub = {
        orgId,
        tier: 'pro' as const,
        status: 'active' as const,
        monthlyUnits: 100_000,
        addonUnits: 0,
        currentPeriodStart: 1,
        currentPeriodEnd: 2,
        currentPeriodOverageSpentCents: 0,
        addonPurchaseCount: 0,
        stripeCustomerId: 'cus_resumed_parity',
      };
      await ctx.db.insert('subscriptions', baseSub);
      await ctx.db.insert('subscriptions', baseSub);
    });

    const page1Dry = await t.mutation(
      internal.migrations.contractCleanup.clearSubscriptionStripeCustomerIds,
      { dryRun: true, batchSize: 1 },
    );
    expect(page1Dry).toMatchObject({
      wouldPatch: 1,
      wouldBackfillOrgs: 1,
      isDone: false,
    });

    const page2Dry = await t.mutation(
      internal.migrations.contractCleanup.clearSubscriptionStripeCustomerIds,
      { dryRun: true, batchSize: 1, cursor: page1Dry.continueCursor },
    );
    const page2Apply = await t.mutation(
      internal.migrations.contractCleanup.clearSubscriptionStripeCustomerIds,
      { dryRun: false, batchSize: 1, cursor: page1Dry.continueCursor },
    );
    expect(page2Dry.wouldBackfillOrgs).toBe(1);
    expect(page2Dry.wouldPatch).toBe(1);
    expect(page2Apply.backfilledOrgs).toBe(1);
    expect(page2Apply.patched).toBe(1);

    // 2) High-fanout org (165 matching subscriptions on one org) with Convex transaction limits enabled
    const { t: tFanout, orgId: fanoutOrgId } = await seedOrgAndOwner(true);
    await tFanout.run(async (ctx) => {
      const baseSub = {
        orgId: fanoutOrgId,
        tier: 'pro' as const,
        status: 'active' as const,
        monthlyUnits: 100_000,
        addonUnits: 0,
        currentPeriodStart: 1,
        currentPeriodEnd: 2,
        currentPeriodOverageSpentCents: 0,
        addonPurchaseCount: 0,
        stripeCustomerId: 'cus_high_fanout',
      };
      for (let i = 0; i < 165; i++) {
        await ctx.db.insert('subscriptions', baseSub);
      }
    });

    const fanoutDry = await tFanout.mutation(
      internal.migrations.contractCleanup.clearSubscriptionStripeCustomerIds,
      {},
    );
    expect(fanoutDry).toMatchObject({
      dryRun: true,
      scanned: 100,
      wouldPatch: 100,
      wouldBackfillOrgs: 1,
      patched: 0,
      backfilledOrgs: 0,
      conflicts: 0,
      isDone: false,
    });

    const fanoutApply = await tFanout.mutation(
      internal.migrations.contractCleanup.clearSubscriptionStripeCustomerIds,
      { dryRun: false },
    );
    expect(fanoutApply).toMatchObject({
      dryRun: false,
      scanned: 100,
      wouldPatch: 100,
      wouldBackfillOrgs: 1,
      patched: 100,
      backfilledOrgs: 1,
      conflicts: 0,
      isDone: false,
    });
  });

  it('keeps legacy alerts queries returning empty arrays for rollout compatibility and rejects all writes', async () => {
    const { t, tokenIdentifier, userId } = await seedOrgAndOwner();
    const owner = t.withIdentity({ tokenIdentifier });
    const legacyAlertId = await t.run((ctx) =>
      ctx.db.insert('alerts', {
        name: 'Legacy High Latency',
        field: 'duration_ms',
        operator: 'gt',
        value: 5000,
        severity: 'warning',
        enabled: true,
        userId,
        createdAt: 1,
        updatedAt: 1,
      }),
    );

    await expect(t.query(api.alerts.list, {})).rejects.toThrow();
    await expect(t.query(api.alerts.listEnabled, {})).rejects.toThrow();
    await expect(owner.query(api.alerts.list, {})).resolves.toEqual([]);
    await expect(owner.query(api.alerts.listEnabled, {})).resolves.toEqual([]);

    await expect(
      owner.mutation(api.alerts.create, {
        name: 'New Alert',
        field: 'duration_ms',
        operator: 'gt',
        value: 1000,
        severity: 'info',
      }),
    ).rejects.toThrow('Legacy trace alerts have been retired');
    await expect(
      owner.mutation(api.alerts.update, { id: legacyAlertId, name: 'Renamed' }),
    ).rejects.toThrow('Legacy trace alerts have been retired');
    await expect(owner.mutation(api.alerts.toggle, { id: legacyAlertId })).rejects.toThrow(
      'Legacy trace alerts have been retired',
    );
    await expect(owner.mutation(api.alerts.remove, { id: legacyAlertId })).rejects.toThrow(
      'Legacy trace alerts have been retired',
    );

    // Dry-run and paginated cleanup remove retired rows idempotently
    await t.run(async (ctx) => {
      for (let i = 0; i < 2; i++) {
        await ctx.db.insert('alerts', {
          name: `Legacy Extra ${i}`,
          field: 'cost_total',
          operator: 'gt',
          value: 1,
          severity: 'error',
          enabled: false,
          userId,
          createdAt: 2 + i,
          updatedAt: 2 + i,
        });
      }
    });

    const dryRun = await t.mutation(internal.migrations.contractCleanup.clearLegacyAlerts, {});
    expect(dryRun).toMatchObject({
      dryRun: true,
      scanned: 3,
      wouldDelete: 3,
      deleted: 0,
      isDone: true,
    });
    expect(await t.run((ctx) => ctx.db.query('alerts').collect())).toHaveLength(3);

    const page1 = await t.mutation(internal.migrations.contractCleanup.clearLegacyAlerts, {
      dryRun: false,
      batchSize: 2,
    });
    expect(page1).toMatchObject({
      dryRun: false,
      scanned: 2,
      wouldDelete: 2,
      deleted: 2,
      isDone: false,
    });
    const page2 = await t.mutation(internal.migrations.contractCleanup.clearLegacyAlerts, {
      dryRun: false,
      batchSize: 2,
      cursor: page1.continueCursor,
    });
    expect(page2).toMatchObject({
      dryRun: false,
      scanned: 1,
      wouldDelete: 1,
      deleted: 1,
      isDone: true,
    });
    expect(await t.run((ctx) => ctx.db.query('alerts').collect())).toEqual([]);

    const rerun = await t.mutation(internal.migrations.contractCleanup.clearLegacyAlerts, {
      dryRun: false,
    });
    expect(rerun).toMatchObject({
      scanned: 0,
      wouldDelete: 0,
      deleted: 0,
      isDone: true,
    });

    await expect(
      t.mutation(internal.migrations.contractCleanup.clearLegacyAlerts, {
        batchSize: Number.POSITIVE_INFINITY,
      }),
    ).rejects.toThrow('batchSize must be a finite number');
  });
});
