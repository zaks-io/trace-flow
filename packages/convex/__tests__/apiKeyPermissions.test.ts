import { analyticsKeyId } from '@trace-flow/utils';
import { api, internal } from '../_generated/api';
import { apiKeyPermissions, hasApiKeyPermission } from '../apiKeyPermissions';
import { deriveApiKeyPrefix } from '../lib/apiKeyHelpers';
import { initConvexTest } from './convexTest.setup';
import { describe, expect, it } from 'vitest';

describe('API key permissions', () => {
  it('treats permissionless legacy keys as ingest-only and empty arrays as no grants', () => {
    expect(apiKeyPermissions({})).toEqual(['ingest']);
    expect(hasApiKeyPermission({}, 'ingest')).toBe(true);
    expect(hasApiKeyPermission({}, 'mcp:read')).toBe(false);
    expect(apiKeyPermissions({ permissions: [] })).toEqual([]);
  });

  it('stores default, explicit, deduplicated, and combined permissions', async () => {
    const t = initConvexTest();
    const tokenIdentifier = 'https://auth.example/|auth0|api-key-permissions';
    const userId = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        tokenIdentifier,
        email: 'permissions@example.com',
        enabled: true,
      });
      const orgId = await ctx.db.insert('organizations', { name: 'Permissions', ownerId: userId });
      await ctx.db.patch(userId, { orgId });
      await ctx.db.insert('organizationMembers', {
        orgId,
        userId,
        role: 'owner',
        status: 'active',
        joinedAt: 1,
      });
      return userId;
    });
    const asUser = t.withIdentity({ tokenIdentifier });
    const expiresAt = Date.now() + 60_000;

    const defaultCreated = await asUser.action(api.apiKeys.createKey, { expiresAt });
    const readCreated = await asUser.action(api.apiKeys.createKey, {
      expiresAt,
      permissions: ['mcp:read'],
    });
    const deduplicatedCreated = await asUser.action(api.apiKeys.createKey, {
      expiresAt,
      permissions: ['ingest', 'ingest'],
    });
    const combinedCreated = await asUser.action(api.apiKeys.createKey, {
      expiresAt,
      permissions: ['mcp:read', 'ingest'],
    });

    const defaultRow = await t.run((ctx) => ctx.db.get(defaultCreated.id));
    expect(defaultRow).toMatchObject({
      permissions: ['ingest'],
      keyPrefix: defaultCreated.keyPrefix,
    });
    expect(defaultRow).not.toHaveProperty('key');
    expect(defaultRow?.analyticsKeyId).toMatch(/^sha256:[0-9a-f]{64}$/);
    await expect(
      t.query(internal.integrations.cloudflare.getApiKeyAuthorizationData, {
        key: defaultCreated.key,
      }),
    ).resolves.toMatchObject({
      _id: defaultCreated.id,
      permissions: ['ingest'],
      keyPrefix: defaultCreated.keyPrefix,
    });

    await expect(t.run((ctx) => ctx.db.get(readCreated.id))).resolves.toMatchObject({
      permissions: ['mcp:read'],
    });
    await expect(t.run((ctx) => ctx.db.get(deduplicatedCreated.id))).resolves.toMatchObject({
      permissions: ['ingest'],
    });
    await expect(t.run((ctx) => ctx.db.get(combinedCreated.id))).resolves.toMatchObject({
      permissions: ['mcp:read', 'ingest'],
    });

    await expect(
      asUser.action(api.apiKeys.createKey, { expiresAt, permissions: [] }),
    ).rejects.toThrow('Choose at least one API key permission');
    await expect(
      asUser.action(api.apiKeys.createKey, {
        expiresAt,
        permissions: ['write'],
      } as never),
    ).rejects.toThrow();

    await expect(
      asUser.mutation(api.apiKeys.update, { id: readCreated.id, permissions: ['ingest'] } as never),
    ).rejects.toThrow();
    await expect(t.run((ctx) => ctx.db.get(readCreated.id))).resolves.toMatchObject({
      permissions: ['mcp:read'],
    });

    expect(userId).toBeDefined();
  });

  it('keeps missing legacy permissions readable through the persisted key validator', async () => {
    const t = initConvexTest();
    const tokenIdentifier = 'https://auth.example/|auth0|api-key-permissions-legacy';
    const legacyKeyId = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        tokenIdentifier,
        email: 'legacy@example.com',
        enabled: true,
      });
      const orgId = await ctx.db.insert('organizations', { name: 'Legacy', ownerId: userId });
      await ctx.db.patch(userId, { orgId });
      await ctx.db.insert('organizationMembers', {
        orgId,
        userId,
        role: 'owner',
        status: 'active',
        joinedAt: 1,
      });
      return ctx.db.insert('apiKeys', {
        analyticsKeyId: await analyticsKeyId('legacy-ingest-key'),
        keyPrefix: deriveApiKeyPrefix('legacy-ingest-key'),
        expiresAt: Date.now() + 60_000,
        userId,
        orgId,
      });
    });

    const authorized = await t.query(internal.integrations.cloudflare.getApiKeyAuthorizationData, {
      key: 'legacy-ingest-key',
    });
    expect(authorized).toMatchObject({ _id: legacyKeyId });
    expect(authorized).not.toHaveProperty('key');
  });
});
