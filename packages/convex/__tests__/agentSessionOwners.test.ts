import { afterEach, describe, expect, it, vi } from 'vitest';
import { internal } from '../_generated/api';
import { SESSION_OWNER_RETENTION_MS } from '../agentSessionOwners';
import { initConvexTest } from './convexTest.setup';

const DAY_MS = 24 * 60 * 60 * 1000;

afterEach(() => {
  vi.useRealTimers();
});

async function seedOrganization(state: { deletionStartedAt?: number; deletedAt?: number } = {}) {
  const t = initConvexTest();
  const ids = await t.run(async (ctx) => {
    const userId = await ctx.db.insert('users', {
      email: 'collector@example.com',
      enabled: true,
      tokenIdentifier: 'collector-user',
    });
    const otherUserId = await ctx.db.insert('users', {
      email: 'other@example.com',
      enabled: true,
      tokenIdentifier: 'other-user',
    });
    const orgId = await ctx.db.insert('organizations', {
      name: 'Org',
      ownerId: userId,
      ...state,
    });
    return { userId, otherUserId, orgId };
  });
  return { t, ...ids };
}

describe('agentSessionOwners.claimSessionsBatch', () => {
  it('claims sessions for a live organization and stamps lastSeenAt', async () => {
    vi.useFakeTimers();
    const t0 = Date.UTC(2026, 5, 1, 12, 0, 0);
    vi.setSystemTime(t0);

    const { t, userId, orgId } = await seedOrganization();

    const results = await t.mutation(internal.agentSessionOwners.claimSessionsBatch, {
      orgId,
      userId,
      sessionPks: ['session-1'],
      collectorId: 'collector',
    });

    expect(results).toEqual([{ sessionPk: 'session-1', status: 'claimed', ownerUserId: userId }]);
    const row = await t.run((ctx) => ctx.db.query('agentSessionOwners').first());
    expect(row?.claimedAt).toBeGreaterThanOrEqual(t0);
    expect(row?.lastSeenAt).toBe(row?.claimedAt);
  });

  it('refreshes lastSeenAt for the owning user after 24h but not within 24h or on conflicts', async () => {
    vi.useFakeTimers();
    const t0 = Date.UTC(2026, 5, 1, 12, 0, 0);
    vi.setSystemTime(t0);

    const { t, userId, otherUserId, orgId } = await seedOrganization();
    await t.mutation(internal.agentSessionOwners.claimSessionsBatch, {
      orgId,
      userId,
      sessionPks: ['session-1'],
      collectorId: 'collector',
    });

    const initialRow = await t.run((ctx) => ctx.db.query('agentSessionOwners').first());
    expect(initialRow?.lastSeenAt).toBeDefined();
    const initialLastSeen = initialRow!.lastSeenAt!;

    // Within 24h: owned, lastSeenAt stays at initialLastSeen
    vi.setSystemTime(t0 + 12 * 60 * 60 * 1000);
    const sameDay = await t.mutation(internal.agentSessionOwners.claimSessionsBatch, {
      orgId,
      userId,
      sessionPks: ['session-1'],
      collectorId: 'collector',
    });
    expect(sameDay).toEqual([{ sessionPk: 'session-1', status: 'owned', ownerUserId: userId }]);
    let row = await t.run((ctx) => ctx.db.query('agentSessionOwners').first());
    expect(row?.lastSeenAt).toBe(initialLastSeen);

    // After 24h, conflict from another user must NOT refresh lastSeenAt
    const t2 = t0 + 2 * DAY_MS;
    vi.setSystemTime(t2);
    const conflict = await t.mutation(internal.agentSessionOwners.claimSessionsBatch, {
      orgId,
      userId: otherUserId,
      sessionPks: ['session-1'],
      collectorId: 'collector-2',
    });
    expect(conflict).toEqual([{ sessionPk: 'session-1', status: 'conflict', ownerUserId: userId }]);
    row = await t.run((ctx) => ctx.db.query('agentSessionOwners').first());
    expect(row?.lastSeenAt).toBe(initialLastSeen);

    // After 24h, owning user refreshes lastSeenAt
    const refreshed = await t.mutation(internal.agentSessionOwners.claimSessionsBatch, {
      orgId,
      userId,
      sessionPks: ['session-1'],
      collectorId: 'collector',
    });
    expect(refreshed).toEqual([{ sessionPk: 'session-1', status: 'owned', ownerUserId: userId }]);
    row = await t.run((ctx) => ctx.db.query('agentSessionOwners').first());
    expect(row?.lastSeenAt).toBeGreaterThanOrEqual(t2);
  });

  it.each([
    ['has started', { deletionStartedAt: 1 }],
    ['has finished', { deletedAt: 1 }],
  ])(
    'refuses claims once organization deletion %s, so none outlive its sweep',
    async (_, state) => {
      const { t, userId, orgId } = await seedOrganization(state);

      const results = await t.mutation(internal.agentSessionOwners.claimSessionsBatch, {
        orgId,
        userId,
        sessionPks: ['session-1'],
        collectorId: 'collector',
      });

      expect(results).toBeNull();
      expect(await t.run((ctx) => ctx.db.query('agentSessionOwners').collect())).toEqual([]);
    },
  );
});

describe('agentSessionOwners.cleanupStaleOwners', () => {
  it('stamps pre-rollout legacy rows instead of deleting by claimedAt, and prunes stale stamped rows', async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 11, 10, 4, 30, 0);
    vi.setSystemTime(now);

    const { t, userId, otherUserId, orgId } = await seedOrganization();
    const staleAt = now - SESSION_OWNER_RETENTION_MS - DAY_MS;
    const recentAt = now - 5 * DAY_MS;

    await t.run(async (ctx) => {
      // Stale stamped row -> delete
      await ctx.db.insert('agentSessionOwners', {
        orgId,
        sessionPk: 'stale-stamped',
        userId,
        collectorId: 'c1',
        claimedAt: staleAt,
        lastSeenAt: staleAt,
      });
      // Legacy row (no lastSeenAt) with old claimedAt -> stamp with `now`, do NOT delete early
      await ctx.db.insert('agentSessionOwners', {
        orgId,
        sessionPk: 'old-legacy',
        userId,
        collectorId: 'c1',
        claimedAt: staleAt,
      });
      // Old claim but recently refreshed lastSeenAt -> keep
      await ctx.db.insert('agentSessionOwners', {
        orgId,
        sessionPk: 'long-lived-active',
        userId,
        collectorId: 'c1',
        claimedAt: staleAt,
        lastSeenAt: recentAt,
      });
      // Recent legacy row (no lastSeenAt) -> stamp with `now`
      await ctx.db.insert('agentSessionOwners', {
        orgId,
        sessionPk: 'recent-legacy',
        userId,
        collectorId: 'c1',
        claimedAt: recentAt,
      });
      // Recent stamped row -> keep
      await ctx.db.insert('agentSessionOwners', {
        orgId,
        sessionPk: 'recent-stamped',
        userId,
        collectorId: 'c1',
        claimedAt: recentAt,
        lastSeenAt: recentAt,
      });
    });

    const result = await t.mutation(internal.agentSessionOwners.cleanupStaleOwners, {});
    expect(result).toEqual({ deleted: 1, backfilled: 2, kept: 0 });

    const remaining = await t.run((ctx) => ctx.db.query('agentSessionOwners').collect());
    expect(remaining.map((r) => r.sessionPk).sort()).toEqual([
      'long-lived-active',
      'old-legacy',
      'recent-legacy',
      'recent-stamped',
    ]);

    const stampedLegacy = remaining.find((r) => r.sessionPk === 'old-legacy');
    expect(stampedLegacy?.lastSeenAt).toBeGreaterThanOrEqual(now);

    // Pre-rollout legacy session still rejects cross-user claims until 400d after stamping
    const conflict = await t.mutation(internal.agentSessionOwners.claimSessionsBatch, {
      orgId,
      userId: otherUserId,
      sessionPks: ['old-legacy'],
      collectorId: 'c2',
    });
    expect(conflict).toEqual([
      { sessionPk: 'old-legacy', status: 'conflict', ownerUserId: userId },
    ]);

    // After 400+ days of inactivity past the stamp, cleanup deletes it and another user can claim
    vi.setSystemTime(now + SESSION_OWNER_RETENTION_MS + DAY_MS);
    const later = await t.mutation(internal.agentSessionOwners.cleanupStaleOwners, {});
    expect(later).toEqual({ deleted: 4, backfilled: 0, kept: 0 });
    expect(await t.run((ctx) => ctx.db.query('agentSessionOwners').collect())).toEqual([]);

    const reclaimed = await t.mutation(internal.agentSessionOwners.claimSessionsBatch, {
      orgId,
      userId: otherUserId,
      sessionPks: ['old-legacy'],
      collectorId: 'c2',
    });
    expect(reclaimed).toEqual([
      { sessionPk: 'old-legacy', status: 'claimed', ownerUserId: otherUserId },
    ]);
  });

  it('keeps the owners of an Unlimited organization without blocking other deletions', async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 11, 10, 4, 30, 0);
    vi.setSystemTime(now);
    const { t, userId, otherUserId, orgId } = await seedOrganization();
    const staleAt = now - SESSION_OWNER_RETENTION_MS - DAY_MS;
    await t.run(async (ctx) => {
      await ctx.db.insert('subscriptions', {
        orgId,
        tier: 'unlimited',
        status: 'active',
        monthlyUnits: 1,
        addonUnits: 0,
        addonPurchaseCount: 0,
        currentPeriodOverageSpentCents: 0,
        currentPeriodStart: 1,
        currentPeriodEnd: 2,
      });
      const hobbyOrg = await ctx.db.insert('organizations', { name: 'Hobby', ownerId: userId });
      const owner = { userId, collectorId: 'c1', claimedAt: staleAt };
      // The Unlimited rows are the oldest, so they fill the first batch.
      for (let i = 0; i < 500; i++) {
        await ctx.db.insert('agentSessionOwners', {
          ...owner,
          orgId,
          sessionPk: `kept-${i}`,
          lastSeenAt: staleAt - DAY_MS,
        });
      }
      await ctx.db.insert('agentSessionOwners', {
        ...owner,
        orgId: hobbyOrg,
        sessionPk: 'expired',
        lastSeenAt: staleAt,
      });
    });

    expect(await t.mutation(internal.agentSessionOwners.cleanupStaleOwners, {})).toEqual({
      deleted: 0,
      backfilled: 0,
      kept: 500,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const remaining = await t.run((ctx) => ctx.db.query('agentSessionOwners').collect());
    expect(remaining).toHaveLength(500);
    expect(remaining.every((row) => row.orgId === orgId)).toBe(true);
    const claim = await t.mutation(internal.agentSessionOwners.claimSessionsBatch, {
      orgId,
      userId: otherUserId,
      sessionPks: ['kept-0'],
      collectorId: 'c2',
    });
    expect(claim).toEqual([{ sessionPk: 'kept-0', status: 'conflict', ownerUserId: userId }]);
  });

  it('drains >500 backfills and deletions via scheduled continuation batches', async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 11, 10, 4, 30, 0);
    vi.setSystemTime(now);

    const { t, userId, orgId } = await seedOrganization();
    const staleAt = now - SESSION_OWNER_RETENTION_MS - DAY_MS;

    await t.run(async (ctx) => {
      for (let i = 0; i < 300; i++) {
        await ctx.db.insert('agentSessionOwners', {
          orgId,
          sessionPk: `legacy-${i}`,
          userId,
          collectorId: 'c1',
          claimedAt: staleAt,
        });
      }
      for (let i = 0; i < 250; i++) {
        await ctx.db.insert('agentSessionOwners', {
          orgId,
          sessionPk: `stale-stamped-${i}`,
          userId,
          collectorId: 'c1',
          claimedAt: staleAt,
          lastSeenAt: staleAt,
        });
      }
    });

    const first = await t.mutation(internal.agentSessionOwners.cleanupStaleOwners, {});
    expect(first).toEqual({ backfilled: 300, deleted: 200, kept: 0 });

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const remaining = await t.run((ctx) => ctx.db.query('agentSessionOwners').collect());
    expect(remaining).toHaveLength(300);
    expect(
      remaining.every((r) => r.sessionPk.startsWith('legacy-') && r.lastSeenAt !== undefined),
    ).toBe(true);
  });
});
