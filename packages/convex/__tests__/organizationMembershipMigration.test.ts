import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFunctionReference } from 'convex/server';
import { type ConvexTest } from './convexTest.setup';
import { seedOrganizationMembership } from './organizationMembership.setup';
import { api } from '../_generated/api';

type Table = 'users' | 'organizationMembers' | 'organizations';

const repair = makeFunctionReference<
  'mutation',
  { table: Table; dryRun?: boolean; paginationOpts: { cursor: string | null; numItems: number } },
  {
    ownerRolesToRepair: number;
    nonOwnerRolesToRepair: number;
    ownerMembershipsToCreate: number;
    continueCursor: string;
    isDone: boolean;
  }
>('migrations/repairOrganizationMemberships:repairOrganizationMemberships');

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function runAll(t: ConvexTest, dryRun?: boolean) {
  let ownerMembershipsToCreate = 0;
  for (const table of ['users', 'organizationMembers', 'organizations'] as const) {
    let cursor: string | null = null;
    for (let pages = 0; pages < 100; pages++) {
      const result: {
        ownerMembershipsToCreate: number;
        continueCursor: string;
        isDone: boolean;
      } = await t.mutation(repair, {
        table,
        ...(dryRun === undefined ? {} : { dryRun }),
        paginationOpts: { cursor, numItems: 10 },
      });
      ownerMembershipsToCreate += result.ownerMembershipsToCreate;
      if (result.isDone) break;
      cursor = result.continueCursor;
    }
  }
  return { ownerMembershipsToCreate };
}

describe('organization membership repair migration authorization guards', () => {
  it('defaults to dry-run without mutating or creating active owner memberships', async () => {
    const world = await seedOrganizationMembership();
    const missingOwnerId = await world.t.run(async (ctx) => {
      const ownerId = await ctx.db.insert('users', {
        tokenIdentifier: 'missing-owner',
        email: 'missing@example.com',
        enabled: true,
      });
      const orgId = await ctx.db.insert('organizations', {
        name: 'Missing membership',
        ownerId,
      });
      await ctx.db.patch(ownerId, { orgId });
      return ownerId;
    });
    const before = await world.t.run(async (ctx) => ({
      users: await ctx.db.query('users').collect(),
      members: await ctx.db.query('organizationMembers').collect(),
    }));

    const dryRun = await runAll(world.t);
    expect(dryRun.ownerMembershipsToCreate).toBeGreaterThan(0);

    await world.t.run(async (ctx) => {
      expect(await ctx.db.query('users').collect()).toEqual(before.users);
      expect(await ctx.db.query('organizationMembers').collect()).toEqual(before.members);
      const created = await ctx.db
        .query('organizationMembers')
        .withIndex('by_user_id', (q) => q.eq('userId', missingOwnerId))
        .first();
      expect(created).toBeNull();
    });
  });

  it('does not revive a removed owner when applying repairs', async () => {
    const world = await seedOrganizationMembership();
    await world.t.run((ctx) => ctx.db.patch(world.ownerMembershipId, { status: 'removed' }));

    await runAll(world.t, false);

    await expect(
      world.owner.mutation(api.auth.organizations.rename, { name: 'Denied' }),
    ).rejects.toThrow('Active organization membership required');
    expect((await world.t.run((ctx) => ctx.db.get(world.ownerMembershipId)))?.status).toBe(
      'removed',
    );
  });
});
