import { describe, expect, it } from 'vitest';
import { internal } from '../_generated/api';
import { initConvexTest } from './convexTest.setup';

async function seedOrganization(state: { deletionStartedAt?: number; deletedAt?: number } = {}) {
  const t = initConvexTest();
  const ids = await t.run(async (ctx) => {
    const userId = await ctx.db.insert('users', {
      email: 'collector@example.com',
      enabled: true,
      tokenIdentifier: 'collector-user',
    });
    const orgId = await ctx.db.insert('organizations', {
      name: 'Org',
      ownerId: userId,
      ...state,
    });
    return { userId, orgId };
  });
  return { t, ...ids };
}

describe('agentSessionOwners.claimSessionsBatch', () => {
  it('claims sessions for a live organization', async () => {
    const { t, userId, orgId } = await seedOrganization();

    const results = await t.mutation(internal.agentSessionOwners.claimSessionsBatch, {
      orgId,
      userId,
      sessionPks: ['session-1'],
      collectorId: 'collector',
    });

    expect(results).toEqual([{ sessionPk: 'session-1', status: 'claimed', ownerUserId: userId }]);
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
