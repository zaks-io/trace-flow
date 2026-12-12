import { analyticsKeyId } from '@trace-flow/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from '../_generated/api';
import { ensureOrgHasSubscription } from '../auth/organizations';
import { deriveApiKeyPrefix } from '../lib/apiKeyHelpers';
import { initConvexTest } from './convexTest.setup';
import { beginDeletionSweep } from './orgDeletion.setup';

describe('deleted organization authorization', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('allows a live member and rejects every mint boundary once deletion starts', async () => {
    vi.useFakeTimers();
    const t = initConvexTest();
    const tokenIdentifier = 'https://auth.example/|auth0|lifecycle-user';
    const { userId, orgId } = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        tokenIdentifier,
        email: 'lifecycle@example.com',
        enabled: true,
      });
      const orgId = await ctx.db.insert('organizations', {
        name: 'Lifecycle org',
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
    const asUser = t.withIdentity({ tokenIdentifier });

    await expect(
      asUser.action(api.apiKeys.createKey, {
        expiresAt: Date.now() + 60_000,
        name: 'live control',
      }),
    ).resolves.toBeDefined();
    await expect(
      t.query(internal.bodyAccess.authorizeSubject, {
        userId,
        orgId,
        sub: 'auth0|lifecycle-user',
      }),
    ).resolves.toBe(7);

    const subscriptionId = await t.run(async (ctx) => {
      await ensureOrgHasSubscription(ctx, orgId);
      const subscription = await ctx.db
        .query('subscriptions')
        .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
        .unique();
      await ctx.db.patch(subscription!._id, { tier: 'pro' });
      return subscription!._id;
    });
    const subject = { userId, orgId, sub: 'auth0|lifecycle-user' };
    await expect(t.query(internal.bodyAccess.authorizeSubject, subject)).resolves.toBe(30);
    await t.run((ctx) => ctx.db.patch(subscriptionId, { tier: 'hobby' }));
    await expect(t.query(internal.bodyAccess.authorizeSubject, subject)).resolves.toBe(7);

    await t.run((ctx) => ctx.db.patch(orgId, { deletionStartedAt: Date.now() }));

    await expect(
      asUser.action(api.apiKeys.createKey, {
        expiresAt: Date.now() + 60_000,
        name: 'stale org',
      }),
    ).rejects.toThrow('Active organization membership required');
    await expect(
      t.mutation(internal.collectorLogin.mintForUser, {
        userId,
        collectorId: 'collector',
      }),
    ).rejects.toThrow('Active organization membership required');
    await expect(
      t.query(internal.bodyAccess.authorizeSubject, {
        userId,
        orgId,
        sub: 'auth0|lifecycle-user',
      }),
    ).resolves.toBeNull();
    await expect(asUser.action(api.integrations.tinybird.generateWebReadToken, {})).rejects.toThrow(
      'Active organization membership required',
    );
  });

  it('does not recreate billing for an organization being deleted', async () => {
    const query = vi.fn();
    const ctx = {
      db: {
        get: vi.fn().mockResolvedValue({
          _id: 'deleted-org',
          name: 'Deleted',
          ownerId: 'owner',
          deletionStartedAt: 1,
        }),
        query,
      },
    };

    await expect(ensureOrgHasSubscription(ctx as never, 'deleted-org' as never)).rejects.toThrow(
      'Organization is not active',
    );
    expect(query).not.toHaveBeenCalled();
  });

  it('never exposes peer secrets and revokes only the removed member credentials', async () => {
    vi.useFakeTimers();
    const t = initConvexTest();
    const ownerToken = 'https://auth.example/|auth0|key-owner';
    const memberToken = 'https://auth.example/|auth0|key-member';
    const {
      orgId,
      memberId,
      memberMembershipId,
      ownerAnalyticsId,
      memberInviteId,
      ownerCollectorCredId,
      memberCollectorCredId,
    } = await t.run(async (ctx) => {
      const ownerId = await ctx.db.insert('users', {
        tokenIdentifier: ownerToken,
        email: 'key-owner@example.com',
        enabled: true,
      });
      const memberId = await ctx.db.insert('users', {
        tokenIdentifier: memberToken,
        email: 'key-member@example.com',
        enabled: true,
      });
      const orgId = await ctx.db.insert('organizations', {
        name: 'Key rotation org',
        ownerId,
      });
      const memberInviteId = await ctx.db.insert('invites', {
        email: 'key-member@example.com',
        orgId,
        invitedBy: ownerId,
        status: 'accepted',
        token: 'member-invite-token',
        expiresAt: Date.now() + 60_000,
      });
      await Promise.all([
        ctx.db.patch(ownerId, { orgId }),
        ctx.db.patch(memberId, { orgId, inviteId: memberInviteId }),
      ]);
      await ctx.db.insert('organizationMembers', {
        orgId,
        userId: ownerId,
        role: 'owner',
        status: 'active',
        joinedAt: 1,
      });
      const memberMembershipId = await ctx.db.insert('organizationMembers', {
        orgId,
        userId: memberId,
        role: 'member',
        status: 'active',
        joinedAt: 1,
      });
      const ownerAnalyticsId = await analyticsKeyId('owner-secret');
      await ctx.db.insert('apiKeys', {
        analyticsKeyId: ownerAnalyticsId,
        keyPrefix: deriveApiKeyPrefix('owner-secret'),
        expiresAt: Date.now() + 60_000,
        userId: ownerId,
        orgId,
        name: 'Owner key',
      });
      await ctx.db.insert('apiKeys', {
        analyticsKeyId: await analyticsKeyId('member-secret'),
        keyPrefix: deriveApiKeyPrefix('member-secret'),
        expiresAt: Date.now() + 60_000,
        userId: memberId,
        orgId,
        name: 'Member key',
      });
      const ownerCollectorCredId = await ctx.db.insert('collectorCredentials', {
        hashedSecret: 'owner-collector-hash',
        orgId,
        userId: ownerId,
        collectorId: 'owner-collector',
        status: 'active',
      });
      const memberCollectorCredId = await ctx.db.insert('collectorCredentials', {
        hashedSecret: 'member-collector-hash',
        orgId,
        userId: memberId,
        collectorId: 'member-collector',
        status: 'active',
      });
      return {
        orgId,
        memberId,
        memberMembershipId,
        ownerAnalyticsId,
        memberInviteId,
        ownerCollectorCredId,
        memberCollectorCredId,
      };
    });

    const owner = t.withIdentity({ tokenIdentifier: ownerToken });
    const member = t.withIdentity({ tokenIdentifier: memberToken });
    const ownerKeys = await owner.query(api.apiKeys.list, {});
    expect(ownerKeys).toMatchObject([{ name: 'Owner key', keyPrefix: 'owner-se' }]);
    expect(JSON.stringify(ownerKeys)).not.toContain('owner-secret');
    const memberKeys = await member.query(api.apiKeys.list, {});
    expect(memberKeys).toMatchObject([{ name: 'Member key', keyPrefix: 'member-s' }]);
    expect(JSON.stringify(memberKeys)).not.toContain('member-secret');
    await expect(member.query(api.apiKeys.listAnalytics, {})).resolves.toHaveLength(2);
    await expect(
      t.query(internal.bodyAccess.authorizeSubject, {
        userId: memberId,
        orgId,
        sub: 'auth0|key-member',
      }),
    ).resolves.toBe(7);
    const alertSettings = await member.query(api.costAlerts.listForCurrentOrg, {});
    expect(alertSettings.apiKeys).toHaveLength(2);
    expect(alertSettings.apiKeys).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'Owner key',
          identifier: expect.stringMatching(/^sha256:/),
        }),
        expect.objectContaining({
          name: 'Member key',
          identifier: expect.stringMatching(/^sha256:/),
        }),
      ]),
    );
    expect(JSON.stringify(alertSettings.apiKeys)).not.toContain('owner-secret');
    expect(JSON.stringify(alertSettings.apiKeys)).not.toContain('member-secret');
    await expect(
      t.action(internal.integrations.tinybird.authorizePipesQuery, {
        userId: memberId,
        orgId,
        pipe: 'traces_list',
      }),
    ).resolves.toMatchObject({ token: expect.any(String) });

    await owner.mutation(api.auth.users.removeMember, { memberId: memberMembershipId });

    await expect(owner.query(api.apiKeys.list, {})).resolves.toMatchObject([
      { name: 'Owner key', keyPrefix: 'owner-se' },
    ]);
    await expect(member.query(api.apiKeys.list, {})).resolves.toEqual([]);
    await expect(
      t.query(internal.bodyAccess.authorizeSubject, {
        userId: memberId,
        orgId,
        sub: 'auth0|key-member',
      }),
    ).resolves.toBeNull();
    await expect(
      t.action(internal.integrations.tinybird.authorizePipesQuery, {
        userId: memberId,
        orgId,
        pipe: 'traces_list',
      }),
    ).resolves.toBeNull();
    const ownerAuth = await t.query(internal.integrations.cloudflare.getApiKeyAuthorizationData, {
      key: 'owner-secret',
    });
    expect(ownerAuth).toMatchObject({ name: 'Owner key' });
    expect(ownerAuth).not.toHaveProperty('key');
    await expect(
      t.query(internal.integrations.cloudflare.getApiKeyAuthorizationData, {
        key: 'member-secret',
      }),
    ).resolves.toBeNull();
    const postRemoval = await t.run(async (ctx) => ({
      keys: await ctx.db
        .query('apiKeys')
        .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
        .collect(),
      memberUser: await ctx.db.get(memberId),
      memberInvite: await ctx.db.get(memberInviteId),
      ownerCollectorCred: await ctx.db.get(ownerCollectorCredId),
      memberCollectorCred: await ctx.db.get(memberCollectorCredId),
      kvDeletes: (await ctx.db.system.query('_scheduled_functions').collect())
        .filter((job) => job.name.includes('deleteCollectorCredFromKV'))
        .map((job) => job.args[0]),
    }));
    expect(postRemoval.keys).toMatchObject([
      { analyticsKeyId: ownerAnalyticsId, keyPrefix: 'owner-se' },
    ]);
    const pending = await t.run((ctx) => ctx.db.query('apiKeyErasures').unique());
    expect.assert(pending);
    const memberAnalyticsId = await analyticsKeyId('member-secret');
    expect(pending).toMatchObject({ orgId, analyticsKeyId: memberAnalyticsId });
    expect(pending.secondPassAt - pending.createdAt).toBe(60 * 60_000);
    const jobs = await t.run(async (ctx) =>
      (await ctx.db.system.query('_scheduled_functions').collect())
        .filter((job) => job.name.includes('deleteApiKeyTraces'))
        .map((job) => [job.scheduledTime, job.args[0]]),
    );
    const erasure = { erasureId: pending._id, analyticsKeyId: memberAnalyticsId };
    expect(jobs).toEqual([
      [pending.createdAt, { ...erasure, pass: 'initial' }],
      [pending.secondPassAt, { ...erasure, pass: 'final' }],
    ]);
    await expect(owner.query(api.apiKeys.listAnalytics, {})).resolves.toMatchObject([
      { identifier: ownerAnalyticsId },
    ]);
    expect(postRemoval.memberUser?.orgId).toBeUndefined();
    expect(postRemoval.memberUser?.inviteId).toBeUndefined();
    expect(postRemoval.memberInvite).toMatchObject({ status: 'expired' });
    expect(postRemoval.ownerCollectorCred).toMatchObject({ status: 'active' });
    expect(postRemoval.memberCollectorCred).toMatchObject({
      status: 'revoked',
      revokedAt: expect.any(Number),
    });
    expect(postRemoval.kvDeletes).toEqual([{ hashedSecret: 'member-collector-hash' }]);
  });

  it('detaches users and removes active memberships during retryable deletion batches', async () => {
    vi.useFakeTimers();
    const t = initConvexTest();
    const { userId, orgId, membershipId } = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        tokenIdentifier: 'https://auth.example/|auth0|deleted-member',
        email: 'deleted-member@example.com',
        enabled: true,
      });
      const orgId = await ctx.db.insert('organizations', {
        name: 'Deleting org',
        ownerId: userId,
      });
      const inviteId = await ctx.db.insert('invites', {
        email: 'deleted-member@example.com',
        orgId,
        invitedBy: userId,
        status: 'accepted',
        token: 'accepted-token',
        expiresAt: Date.now() + 60_000,
      });
      await ctx.db.patch(userId, { orgId, inviteId });
      const membershipId = await ctx.db.insert('organizationMembers', {
        orgId,
        userId,
        role: 'owner',
        status: 'active',
        joinedAt: 1,
      });
      return { userId, orgId, membershipId };
    });

    const run = await beginDeletionSweep(t, orgId);
    const result = await t.mutation(internal.admin.orgDeletionRecords.deleteOrgRecordsBatch, run);

    expect(result.counts.membersRemoved).toBe(1);
    const [user, membership] = await t.run((ctx) =>
      Promise.all([ctx.db.get(userId), ctx.db.get(membershipId)]),
    );
    expect(user).toMatchObject({ enabled: true });
    expect(user?.orgId).toBeUndefined();
    expect(user?.inviteId).toBeUndefined();
    expect(membership).toMatchObject({ status: 'removed' });
  });

  it('cancels and deletes every cost-alert record during organization deletion', async () => {
    vi.useFakeTimers();
    const t = initConvexTest();
    const { orgId, alertId, channelId, schedulerId } = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        tokenIdentifier: 'https://auth.example/|auth0|cost-alert-deletion',
        email: 'cost-alert-deletion@example.com',
        enabled: true,
      });
      const orgId = await ctx.db.insert('organizations', {
        name: 'Cost alert deletion org',
        ownerId: userId,
      });
      const channelId = await ctx.db.insert('costAlertChannels', {
        orgId,
        name: 'Secret webhook',
        enabled: true,
        config: {
          type: 'webhook',
          url: 'https://alerts.example.com/hook',
          secret: 'stored-webhook-secret',
        },
        createdByUserId: userId,
        createdAt: 1,
        updatedAt: 1,
      });
      const alertId = await ctx.db.insert('costAlerts', {
        orgId,
        name: 'Spend alert',
        enabled: true,
        severity: 'warning',
        channelIds: [channelId],
        cooldownMinutes: 60,
        notifyOnRecovery: true,
        condition: { type: 'absolute_spend_threshold', window: 'last_hour', thresholdUsd: 1 },
        createdByUserId: userId,
        updatedByUserId: userId,
        createdAt: 1,
        updatedAt: 1,
      });
      await ctx.db.insert('costAlertStates', {
        orgId,
        costAlertId: alertId,
        active: true,
        lastEvaluatedAt: 1,
      });
      await ctx.db.insert('costAlertDeliveries', {
        orgId,
        costAlertId: alertId,
        channelId,
        eventType: 'triggered',
        status: 'success',
        idempotencyKey: 'deletion-delivery',
        payloadSummary: 'Triggered',
        attemptedAt: 1,
      });
      const schedulerId = await ctx.scheduler.runAfter(
        60_000,
        internal.integrations.costAlerts.evaluateOrg,
        { orgId },
      );
      await ctx.db.insert('costAlertMonitors', {
        orgId,
        schedulerId,
        nextEvaluationAt: Date.now() + 60_000,
      });
      return { orgId, alertId, channelId, schedulerId };
    });

    const run = await beginDeletionSweep(t, orgId);
    let batch = await t.mutation(internal.admin.orgDeletionRecords.deleteOrgRecordsBatch, run);
    while (batch.hasMore) {
      batch = await t.mutation(internal.admin.orgDeletionRecords.deleteOrgRecordsBatch, run);
    }

    const deletedRows = await t.run(async (ctx) => ({
      channels: await ctx.db
        .query('costAlertChannels')
        .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
        .collect(),
      alerts: await ctx.db
        .query('costAlerts')
        .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
        .collect(),
      states: await ctx.db
        .query('costAlertStates')
        .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
        .collect(),
      deliveries: await ctx.db
        .query('costAlertDeliveries')
        .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
        .collect(),
      monitors: await ctx.db
        .query('costAlertMonitors')
        .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
        .collect(),
      scheduled: await ctx.db.system.get(schedulerId),
    }));
    expect(deletedRows).toMatchObject({
      channels: [],
      alerts: [],
      states: [],
      deliveries: [],
      monitors: [],
      scheduled: { state: { kind: 'canceled' } },
    });

    await expect(
      t.mutation(internal.costAlerts.recordState, {
        orgId,
        costAlertId: alertId,
        active: false,
        lastEvaluatedAt: 2,
      }),
    ).resolves.toBeNull();
    await expect(
      t.mutation(internal.costAlerts.recordDelivery, {
        orgId,
        costAlertId: alertId,
        channelId,
        eventType: 'triggered',
        status: 'failed',
        idempotencyKey: 'late-deletion-delivery',
        payloadSummary: 'Late delivery',
        attemptedAt: 2,
      }),
    ).resolves.toBeNull();
    await t.mutation(internal.costAlerts.syncMonitor, { orgId, delayMs: 1 });
    const lateRows = await t.run(async (ctx) =>
      Promise.all([
        ctx.db
          .query('costAlertStates')
          .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
          .collect(),
        ctx.db
          .query('costAlertDeliveries')
          .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
          .collect(),
        ctx.db
          .query('costAlertMonitors')
          .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
          .collect(),
      ]),
    );
    expect(lateRows).toEqual([[], [], []]);
  });

  it('turns stale KV sync retries into deletions after organization deletion starts', async () => {
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'test-account');
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'test-token');
    vi.stubEnv('CLOUDFLARE_KV_NAMESPACE_ID', 'api-namespace');
    vi.stubEnv('CLOUDFLARE_COLLECTOR_CREDS_NAMESPACE_ID', 'collector-namespace');
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const t = initConvexTest();
    const now = Date.now();
    const { userId, orgId } = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        tokenIdentifier: 'https://auth.example/|auth0|kv-retry',
        email: 'kv-retry@example.com',
        enabled: true,
      });
      const orgId = await ctx.db.insert('organizations', {
        name: 'Deleting KV org',
        ownerId: userId,
        deletionStartedAt: now,
      });
      await ctx.db.patch(userId, { orgId });
      await ctx.db.insert('organizationMembers', {
        orgId,
        userId,
        role: 'owner',
        status: 'active',
        joinedAt: now,
      });
      await ctx.db.insert('apiKeys', {
        analyticsKeyId: await analyticsKeyId('stale-api-key'),
        keyPrefix: deriveApiKeyPrefix('stale-api-key'),
        expiresAt: now + 60_000,
        userId,
        orgId,
      });
      await ctx.db.insert('collectorCredentials', {
        hashedSecret: 'stale-collector-hash',
        orgId,
        userId,
        collectorId: 'collector',
        status: 'active',
        expiresAt: now + 60_000,
      });
      await ctx.db.insert('subscriptions', {
        orgId,
        tier: 'hobby',
        status: 'active',
        monthlyUnits: 1_000,
        addonUnits: 0,
        currentPeriodStart: now,
        currentPeriodEnd: now + 60_000,
        currentPeriodOverageSpentCents: 0,
        addonPurchaseCount: 0,
      });
      return { userId, orgId };
    });

    await t.action(internal.integrations.cloudflare.syncCollectorCredToKV, {
      hashedSecret: 'stale-collector-hash',
      orgId,
      userId,
      collectorId: 'collector',
      expiresAt: now + 60_000,
      status: 'active',
      createdAt: now,
    });
    await t.action(internal.integrations.cloudflare.syncSubscriptionToKV, {
      orgId,
      tier: 'hobby',
      monthlyUnits: 1_000,
      addonUnits: 0,
      status: 'active',
      currentPeriodStart: now,
      currentPeriodEnd: now + 60_000,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every((call) => call[1]?.method === 'DELETE')).toBe(true);
  });
});
