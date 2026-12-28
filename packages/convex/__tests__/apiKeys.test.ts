import { describe, it, expect, vi } from 'vitest';
import { getFunctionName } from 'convex/server';

const authMocks = vi.hoisted(() => ({
  requireAuthenticated: vi.fn(),
  getCurrentEnabledUser: vi.fn(),
  requireEnabledUser: vi.fn(),
  getActiveOrganizationMembership: vi.fn((_ctx, user) =>
    Promise.resolve(user?.orgId ? { user, orgId: user.orgId } : null),
  ),
  requireActiveOrganizationMembership: vi.fn(),
}));

vi.mock('../auth/auth', () => ({
  requireAuthenticated: authMocks.requireAuthenticated,
}));

vi.mock('../auth/userHelpers', () => ({
  getCurrentEnabledUser: authMocks.getCurrentEnabledUser,
  requireEnabledUser: authMocks.requireEnabledUser,
  getActiveOrganizationMembership: authMocks.getActiveOrganizationMembership,
  requireActiveOrganizationMembership: authMocks.requireActiveOrganizationMembership,
}));

import {
  API_KEY_ERASURE_SECOND_PASS_MS,
  canAccessApiKey,
  list,
  listAnalytics,
  remove,
  update,
} from '../apiKeys';

// ---------------------------------------------------------------------------
// apiKeys.ts handler logic tests
// ---------------------------------------------------------------------------

function makeUser(overrides: Record<string, unknown> = {}) {
  return {
    _id: 'user_id' as any,
    tokenIdentifier: 'token|123',
    email: 'test@example.com',
    enabled: true,
    orgId: 'org_id' as any,
    ...overrides,
  };
}

const SAMPLE_ANALYTICS_KEY_ID = `sha256:${'a'.repeat(64)}`;

function makeApiKey(overrides: Record<string, unknown> = {}) {
  return {
    _id: 'key_id' as any,
    analyticsKeyId: SAMPLE_ANALYTICS_KEY_ID,
    keyPrefix: 'uuid-key',
    expiresAt: Date.now() + 86400000,
    userId: 'user_id' as any,
    orgId: 'org_id' as any,
    name: 'My Key',
    ...overrides,
  };
}

function makeCtx() {
  const dbPatch = vi.fn().mockResolvedValue(undefined);
  const dbInsert = vi.fn().mockResolvedValue('new_key_id');
  const dbGet = vi.fn();
  const dbDelete = vi.fn().mockResolvedValue(undefined);
  const schedulerRunAfter = vi.fn().mockResolvedValue('sched_id');

  return {
    db: {
      get: dbGet,
      patch: dbPatch,
      insert: dbInsert,
      delete: dbDelete,
      query: vi.fn().mockReturnValue({
        withIndex: vi.fn().mockReturnThis(),
        filter: vi.fn().mockReturnThis(),
        first: vi.fn().mockResolvedValue(null),
        unique: vi.fn().mockResolvedValue(null),
        collect: vi.fn().mockResolvedValue([]),
      }),
    },
    scheduler: { runAfter: schedulerRunAfter },
    _dbPatch: dbPatch,
    _dbInsert: dbInsert,
    _dbGet: dbGet,
    _dbDelete: dbDelete,
    _schedulerRunAfter: schedulerRunAfter,
  };
}

// ---------------------------------------------------------------------------
// list handler logic
// ---------------------------------------------------------------------------

describe('apiKeys.list handler logic', () => {
  it("returns only the current user's keys without exposing plaintext key or hash", async () => {
    const user = makeUser();
    const ownKey = makeApiKey();
    const peerKey = makeApiKey({ _id: 'peer_key', userId: 'peer_user' });
    const ctx = makeCtx();
    authMocks.getCurrentEnabledUser.mockResolvedValue(user);
    ctx.db.query = vi.fn().mockReturnValue({
      withIndex: vi.fn().mockReturnThis(),
      collect: vi.fn().mockResolvedValue([ownKey, peerKey]),
    });

    const result = await (
      list as unknown as {
        _handler: (context: unknown, args: Record<string, never>) => Promise<unknown[]>;
      }
    )._handler(ctx, {});
    expect(result).toEqual([
      {
        _id: ownKey._id,
        expiresAt: ownKey.expiresAt,
        userId: ownKey.userId,
        orgId: ownKey.orgId,
        name: ownKey.name,
        keyPrefix: 'uuid-key',
      },
    ]);
    expect(result[0]).not.toHaveProperty('key');
    expect(result[0]).not.toHaveProperty('analyticsKeyId');
  });
});

describe('apiKeys.listAnalytics', () => {
  it('returns canonical identifiers and names without credentials', async () => {
    const firstKey = makeApiKey({
      _id: 'org_key_1',
      analyticsKeyId: 'sha256:2f627f99a5328b27cad5cfba45e374b198a82b8f7e9e94649db6e37322b398e1',
      name: 'Production',
    });
    const secondKey = makeApiKey({
      _id: 'org_key_2',
      analyticsKeyId: 'sha256:fa32968772a8ee3fbd6f842644e210e8d27d27ac97742fe7f1910778fc3fa21d',
      name: undefined,
    });
    authMocks.getCurrentEnabledUser.mockResolvedValue(makeUser());

    const ctx = {
      db: {
        query: vi.fn(() => ({
          withIndex: vi.fn(() => ({
            collect: vi.fn().mockResolvedValue([firstKey, secondKey]),
          })),
        })),
      },
    };

    const result = await (
      listAnalytics as unknown as {
        _handler: (context: unknown, args: Record<string, never>) => Promise<unknown[]>;
      }
    )._handler(ctx, {});

    expect(result).toEqual([
      {
        _id: 'org_key_1',
        name: 'Production',
        identifier: 'sha256:2f627f99a5328b27cad5cfba45e374b198a82b8f7e9e94649db6e37322b398e1',
      },
      {
        _id: 'org_key_2',
        name: undefined,
        identifier: 'sha256:fa32968772a8ee3fbd6f842644e210e8d27d27ac97742fe7f1910778fc3fa21d',
      },
    ]);
  });
});

describe('apiKeys resource authorization', () => {
  it('allows only the creator within the same organization to access a key', () => {
    const key = makeApiKey();
    expect(canAccessApiKey(makeUser(), key)).toBe(true);
    expect(canAccessApiKey(makeUser({ _id: 'org_member' }), key)).toBe(false);
    expect(canAccessApiKey(makeUser(), makeApiKey({ userId: undefined }))).toBe(false);
    expect(canAccessApiKey(makeUser({ orgId: 'new_org' }), makeApiKey({ orgId: 'old_org' }))).toBe(
      false,
    );
    expect(
      canAccessApiKey(
        makeUser({ _id: 'other_user', orgId: 'other_org' }),
        makeApiKey({ userId: undefined, orgId: 'org_id' }),
      ),
    ).toBe(false);
  });

  it('rejects cross-tenant update and removal in the public handlers', async () => {
    const user = makeUser({ orgId: 'attacker_org' });
    const foreignKey = makeApiKey({ orgId: 'victim_org' });
    authMocks.requireEnabledUser.mockResolvedValue(user);
    authMocks.requireActiveOrganizationMembership.mockResolvedValue({
      user,
      orgId: user.orgId,
    });
    const ctx = makeCtx();
    ctx.db.get = vi.fn().mockResolvedValue(foreignKey);

    await expect(
      (
        update as unknown as {
          _handler: (context: unknown, args: { id: string; name: string }) => Promise<unknown>;
        }
      )._handler(ctx, { id: foreignKey._id, name: 'stolen' }),
    ).rejects.toThrow('permission');
    await expect(
      (
        remove as unknown as {
          _handler: (context: unknown, args: { id: string }) => Promise<unknown>;
        }
      )._handler(ctx, { id: foreignKey._id }),
    ).rejects.toThrow('permission');
    expect(ctx._dbPatch).not.toHaveBeenCalled();
    expect(ctx._dbDelete).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// remove handler logic
// ---------------------------------------------------------------------------

describe('apiKeys.remove handler logic', () => {
  const removeHandler = (
    remove as unknown as {
      _handler: (context: unknown, args: { id: string }) => Promise<unknown>;
    }
  )._handler;

  it('neither deletes nor erases a key the caller does not own', async () => {
    const user = makeUser({ _id: 'other_user' });
    const apiKey = makeApiKey({ userId: 'user_id', orgId: undefined });
    authMocks.requireActiveOrganizationMembership.mockResolvedValue({ user, orgId: user.orgId });
    const ctx = makeCtx();
    ctx.db.get = vi.fn().mockResolvedValue(apiKey);

    await expect(removeHandler(ctx, { id: apiKey._id })).rejects.toThrow(
      'You do not have permission to delete this API key',
    );
    expect(ctx._dbDelete).not.toHaveBeenCalled();
    expect(ctx._dbInsert).not.toHaveBeenCalled();
    expect(ctx._schedulerRunAfter).not.toHaveBeenCalled();
  });

  it('deletes the owned key and erases its analytics now and after in-flight spans land', async () => {
    const user = makeUser();
    const apiKey = makeApiKey({ userId: user._id });
    authMocks.requireActiveOrganizationMembership.mockResolvedValue({ user, orgId: user.orgId });
    const ctx = makeCtx();
    ctx.db.get = vi.fn().mockResolvedValue(apiKey);

    await removeHandler(ctx, { id: apiKey._id });

    expect(ctx._dbDelete).toHaveBeenCalledWith('key_id');
    expect(ctx._dbInsert).toHaveBeenCalledWith('apiKeyErasures', {
      orgId: user.orgId,
      analyticsKeyId: apiKey.analyticsKeyId,
      createdAt: expect.any(Number),
      secondPassAt: expect.any(Number),
    });
    const erasure = { analyticsKeyId: apiKey.analyticsKeyId, erasureId: 'new_key_id' };
    expect(
      ctx._schedulerRunAfter.mock.calls.map(([delay, fn, args]) => [
        delay,
        getFunctionName(fn),
        args,
      ]),
    ).toEqual([
      [0, 'integrations/tinybird:deleteApiKeyTraces', { ...erasure, pass: 'initial' }],
      [
        API_KEY_ERASURE_SECOND_PASS_MS,
        'integrations/tinybird:deleteApiKeyTraces',
        { ...erasure, pass: 'final' },
      ],
    ]);
  });
});
