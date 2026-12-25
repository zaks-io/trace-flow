import { describe, expect, it } from 'vitest';
import { api } from '../_generated/api';
import { initConvexTest } from './convexTest.setup';

describe('alerts compatibility read shims', () => {
  it('require authentication and return empty arrays without reading any table', async () => {
    const t = initConvexTest();
    await t.run(async (ctx) => {
      await ctx.db.insert('users', {
        email: 'owner@example.com',
        enabled: true,
        tokenIdentifier: 'auth0|alerts-shim-owner',
      });
    });

    await expect(t.query(api.alerts.list, {})).rejects.toThrow();
    await expect(t.query(api.alerts.listEnabled, {})).rejects.toThrow();

    const owner = t.withIdentity({ tokenIdentifier: 'auth0|alerts-shim-owner' });
    await expect(owner.query(api.alerts.list, {})).resolves.toEqual([]);
    await expect(owner.query(api.alerts.listEnabled, {})).resolves.toEqual([]);
  });
});
