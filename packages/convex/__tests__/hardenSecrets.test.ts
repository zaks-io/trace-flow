import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from '../_generated/api';
import { analyticsKeyId, sha256Hex } from '@trace-flow/utils';
import { WEBHOOK_SECRET_PLACEHOLDER } from '../costAlerts';
import {
  decryptField,
  FIELD_ENCRYPTION_PURPOSES,
  FIELD_ENCRYPTION_VERSION,
  isEncryptedField,
} from '../lib/fieldEncryption';
import { initConvexTest } from './convexTest.setup';

afterEach(() => {
  vi.unstubAllEnvs();
});

async function seedOrgAndOwner() {
  const t = initConvexTest();
  const tokenIdentifier = 'https://auth.example/|auth0|secrets-owner';
  const ids = await t.run(async (ctx) => {
    const userId = await ctx.db.insert('users', {
      tokenIdentifier,
      email: 'owner@example.com',
      enabled: true,
    });
    const orgId = await ctx.db.insert('organizations', {
      name: 'Secrets Org',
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

describe('contracted Convex secret runtime behavior', () => {
  it('stores mcpAuthCodes hashed and encrypts auth0RefreshToken through code exchange and rotation', async () => {
    const { t, userId } = await seedOrgAndOwner();
    const verifier = 'verifier-for-harden-secrets-test';
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const codeChallenge = Buffer.from(digest).toString('base64url');

    const code = await t.mutation(internal.mcp.tokens.createAuthCode, {
      userId,
      clientId: 'client-1',
      redirectUri: 'https://client.example/callback',
      resource: 'https://mcp.trace-flow.dev/mcp',
      codeChallenge,
      codeChallengeMethod: 'S256',
      auth0RefreshToken: 'auth0-refresh-secret-value',
    });

    const authCodeRows = await t.run((ctx) => ctx.db.query('mcpAuthCodes').collect());
    expect(authCodeRows).toHaveLength(1);
    expect(authCodeRows[0]).not.toHaveProperty('code');
    expect(authCodeRows[0]?.codeHash).toBe(await sha256Hex(code));
    expect(authCodeRows[0]?.encryptionVersion).toBe(FIELD_ENCRYPTION_VERSION);
    expect(isEncryptedField(authCodeRows[0]!.auth0RefreshToken)).toBe(true);
    expect(authCodeRows[0]!.auth0RefreshToken).not.toContain('auth0-refresh-secret-value');
    await expect(
      decryptField(
        authCodeRows[0]!.auth0RefreshToken,
        {
          purpose: FIELD_ENCRYPTION_PURPOSES.mcpAuth0RefreshToken,
          binding: String(userId),
        },
        authCodeRows[0]!.encryptionVersion,
      ),
    ).resolves.toBe('auth0-refresh-secret-value');

    const grant = await t.mutation(internal.mcp.tokens.exchangeAuthCode, {
      code,
      clientId: 'client-1',
      redirectUri: 'https://client.example/callback',
      resource: 'https://mcp.trace-flow.dev/mcp',
      codeVerifier: verifier,
    });
    if ('error' in grant) throw new Error(grant.error_description);

    const refreshRows = await t.run((ctx) => ctx.db.query('mcpRefreshTokens').collect());
    expect(refreshRows).toHaveLength(1);
    expect(refreshRows[0]).not.toHaveProperty('tokenId');
    expect(refreshRows[0]?.encryptionVersion).toBe(FIELD_ENCRYPTION_VERSION);
    expect(isEncryptedField(refreshRows[0]!.auth0RefreshToken)).toBe(true);
    await expect(
      decryptField(
        refreshRows[0]!.auth0RefreshToken,
        {
          purpose: FIELD_ENCRYPTION_PURPOSES.mcpAuth0RefreshToken,
          binding: String(userId),
        },
        refreshRows[0]!.encryptionVersion,
      ),
    ).resolves.toBe('auth0-refresh-secret-value');

    const tokenMeta = await t.query(internal.mcp.tokens.getRefreshToken, {
      tokenId: grant.tokenId,
    });
    expect(tokenMeta).not.toBeNull();
    expect(tokenMeta).not.toHaveProperty('auth0RefreshToken');

    // Cleanup removes the auth code by its SHA-256 hash
    await t.mutation(internal.mcp.tokens.cleanupAuthCode, { codeHash: await sha256Hex(code) });
    expect(await t.run((ctx) => ctx.db.query('mcpAuthCodes').collect())).toEqual([]);
  });

  it('fails closed when exchanging or rotating MCP rows with invalid encryption envelopes', async () => {
    const { t, userId } = await seedOrgAndOwner();
    const verifier = 'verifier-for-corrupt-row-test';
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const codeChallenge = Buffer.from(digest).toString('base64url');
    const badCode = 'bad-code-plaintext-envelope';
    const badRefreshToken = 'bad-refresh-plaintext-envelope';
    const malformedCode = 'bad-code-malformed-envelope';
    const malformedRefreshToken = 'bad-refresh-malformed-envelope';

    const ids = await t.run(async (ctx) => {
      await ctx.db.insert('mcpAuthCodes', {
        codeHash: await sha256Hex(badCode),
        userId,
        clientId: 'client-1',
        redirectUri: 'https://client.example/callback',
        resource: 'https://mcp.trace-flow.dev/mcp',
        codeChallenge,
        codeChallengeMethod: 'S256',
        auth0RefreshToken: 'unencrypted-refresh-token',
        encryptionVersion: FIELD_ENCRYPTION_VERSION,
        expiresAt: Date.now() + 60_000,
        used: false,
      });
      const malformedCodeId = await ctx.db.insert('mcpAuthCodes', {
        codeHash: await sha256Hex(malformedCode),
        userId,
        clientId: 'client-1',
        redirectUri: 'https://client.example/callback',
        resource: 'https://mcp.trace-flow.dev/mcp',
        codeChallenge,
        codeChallengeMethod: 'S256',
        auth0RefreshToken: 'enc:v1:A.B',
        encryptionVersion: FIELD_ENCRYPTION_VERSION,
        expiresAt: Date.now() + 60_000,
        used: false,
      });
      await ctx.db.insert('mcpRefreshTokens', {
        hashedTokenId: await sha256Hex(badRefreshToken),
        userId,
        clientId: 'client-1',
        resource: 'https://mcp.trace-flow.dev/mcp',
        auth0RefreshToken: 'unencrypted-refresh-token',
        encryptionVersion: FIELD_ENCRYPTION_VERSION,
        expiresAt: Date.now() + 60_000,
      });
      const malformedRefreshId = await ctx.db.insert('mcpRefreshTokens', {
        hashedTokenId: await sha256Hex(malformedRefreshToken),
        userId,
        clientId: 'client-1',
        resource: 'https://mcp.trace-flow.dev/mcp',
        auth0RefreshToken: 'enc:v1:A.B',
        encryptionVersion: FIELD_ENCRYPTION_VERSION,
        expiresAt: Date.now() + 60_000,
      });
      return { malformedCodeId, malformedRefreshId };
    });

    await expect(
      t.mutation(internal.mcp.tokens.exchangeAuthCode, {
        code: badCode,
        clientId: 'client-1',
        redirectUri: 'https://client.example/callback',
        resource: 'https://mcp.trace-flow.dev/mcp',
        codeVerifier: verifier,
      }),
    ).rejects.toThrow('Encrypted field is missing valid ciphertext envelope');

    await expect(
      t.mutation(internal.mcp.tokens.exchangeAuthCode, {
        code: malformedCode,
        clientId: 'client-1',
        redirectUri: 'https://client.example/callback',
        resource: 'https://mcp.trace-flow.dev/mcp',
        codeVerifier: verifier,
      }),
    ).rejects.toThrow('Encrypted field is missing valid ciphertext envelope');

    await expect(
      t.mutation(internal.mcp.tokens.rotateRefreshToken, {
        tokenId: badRefreshToken,
        clientId: 'client-1',
        resource: 'https://mcp.trace-flow.dev/mcp',
      }),
    ).rejects.toThrow('Encrypted field is missing valid ciphertext envelope');

    await expect(
      t.mutation(internal.mcp.tokens.rotateRefreshToken, {
        tokenId: malformedRefreshToken,
        clientId: 'client-1',
        resource: 'https://mcp.trace-flow.dev/mcp',
      }),
    ).rejects.toThrow('Encrypted field is missing valid ciphertext envelope');

    const afterState = await t.run(async (ctx) => ({
      malformedAuthCode: await ctx.db.get(ids.malformedCodeId),
      malformedRefresh: await ctx.db.get(ids.malformedRefreshId),
      refreshCount: (await ctx.db.query('mcpRefreshTokens').collect()).length,
    }));
    expect(afterState.malformedAuthCode?.used).toBe(false);
    expect(afterState.malformedRefresh?.rotatedAt).toBeUndefined();
    expect(afterState.refreshCount).toBe(2);
  });

  it('stores newly created API keys hashed only and rejects presenting analyticsKeyId as a raw key', async () => {
    const { t, tokenIdentifier } = await seedOrgAndOwner();
    const owner = t.withIdentity({ tokenIdentifier });

    const created = await owner.action(api.apiKeys.createKey, {
      expiresAt: Date.now() + 86_400_000,
      name: 'Hashed Key',
    });
    const stored = await t.run((ctx) => ctx.db.get(created.id));
    expect(stored).not.toHaveProperty('key');
    expect(stored?.analyticsKeyId).toBe(await analyticsKeyId(created.key));

    await expect(
      t.query(internal.integrations.cloudflare.getApiKeyAuthorizationData, {
        key: created.key,
      }),
    ).resolves.toMatchObject({ _id: created.id });

    await expect(
      t.query(internal.integrations.cloudflare.getApiKeyAuthorizationData, {
        key: stored!.analyticsKeyId,
      }),
    ).resolves.toBeNull();
  });

  it('encrypts webhook secrets and headers at rest, redacts both on read, and preserves placeholders on edit', async () => {
    const { t, tokenIdentifier, orgId } = await seedOrgAndOwner();
    const owner = t.withIdentity({ tokenIdentifier });

    const channelId = await owner.mutation(api.costAlerts.createChannel, {
      name: 'Ops Webhook',
      config: {
        type: 'webhook',
        url: 'https://hooks.example.com/alerts',
        secret: 'whsec_initial_secret',
        headers: [
          { key: 'X-Api-Token', value: 'token-123' },
          { key: 'X-Routing-Key', value: 'routing-456' },
        ],
      },
    });

    const stored = await t.run((ctx) => ctx.db.get(channelId));
    expect(stored?.config.type).toBe('webhook');
    if (stored?.config.type !== 'webhook') throw new Error('Expected webhook config');
    expect(isEncryptedField(stored.config.secret!)).toBe(true);
    expect(stored.config.secret).not.toContain('whsec_initial_secret');
    expect(stored.config.headers).toHaveLength(2);
    for (const header of stored.config.headers!) {
      expect(isEncryptedField(header.value)).toBe(true);
      expect(header.value).not.toContain('token-123');
      expect(header.value).not.toContain('routing-456');
    }

    const settings = await owner.query(api.costAlerts.listForCurrentOrg, {});
    const listed = settings.channels.find((channel) => channel._id === channelId);
    expect(listed?.config).toEqual({
      type: 'webhook',
      url: 'https://hooks.example.com/alerts',
      secret: WEBHOOK_SECRET_PLACEHOLDER,
      headers: [
        { key: 'X-Api-Token', value: WEBHOOK_SECRET_PLACEHOLDER },
        { key: 'X-Routing-Key', value: WEBHOOK_SECRET_PLACEHOLDER },
      ],
    });

    await owner.mutation(api.costAlerts.updateChannel, {
      id: channelId,
      name: 'Ops Webhook Updated',
      config: {
        type: 'webhook',
        url: 'https://hooks.example.com/alerts-v2',
        secret: WEBHOOK_SECRET_PLACEHOLDER,
        headers: [
          { key: 'X-Api-Token', value: WEBHOOK_SECRET_PLACEHOLDER },
          { key: 'X-Routing-Key', value: 'routing-789' },
        ],
      },
    });

    const updated = await t.run((ctx) => ctx.db.get(channelId));
    if (updated?.config.type !== 'webhook') throw new Error('Expected webhook config');
    expect(updated.encryptionVersion).toBe(FIELD_ENCRYPTION_VERSION);
    await expect(
      decryptField(
        updated.config.secret!,
        {
          purpose: FIELD_ENCRYPTION_PURPOSES.webhookSecret,
          binding: String(orgId),
        },
        updated.encryptionVersion,
      ),
    ).resolves.toBe('whsec_initial_secret');
    await expect(
      decryptField(
        updated.config.headers![0]!.value,
        {
          purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader,
          binding: `${orgId}:x-api-token`,
        },
        updated.encryptionVersion,
      ),
    ).resolves.toBe('token-123');
    await expect(
      decryptField(
        updated.config.headers![1]!.value,
        {
          purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader,
          binding: `${orgId}:x-routing-key`,
        },
        updated.encryptionVersion,
      ),
    ).resolves.toBe('routing-789');

    await expect(
      owner.mutation(api.costAlerts.updateChannel, {
        id: channelId,
        config: {
          type: 'webhook',
          url: 'https://hooks.example.com/alerts-v2',
          secret: WEBHOOK_SECRET_PLACEHOLDER,
          headers: [{ key: 'X-Renamed-Header', value: WEBHOOK_SECRET_PLACEHOLDER }],
        },
      }),
    ).rejects.toThrow('Enter a value for webhook header "X-Renamed-Header"');
  });

  it('fails closed when preserving placeholders on an unversioned webhook channel', async () => {
    const { t, tokenIdentifier, orgId, userId } = await seedOrgAndOwner();
    const owner = t.withIdentity({ tokenIdentifier });

    const legacyChannelId = await t.run((ctx) =>
      ctx.db.insert('costAlertChannels', {
        orgId,
        name: 'Legacy Unversioned Webhook',
        enabled: true,
        config: {
          type: 'webhook',
          url: 'https://hooks.example.com/legacy',
          secret: 'plaintext-secret',
        },
        createdByUserId: userId,
        createdAt: 1,
        updatedAt: 1,
      }),
    );

    await expect(
      owner.mutation(api.costAlerts.updateChannel, {
        id: legacyChannelId,
        config: {
          type: 'webhook',
          url: 'https://hooks.example.com/legacy-v2',
          secret: WEBHOOK_SECRET_PLACEHOLDER,
        },
      }),
    ).rejects.toThrow('Encrypted field is missing required encryptionVersion');
  });

  it('preserves distinct duplicate webhook header values on edit and rejects ambiguous placeholder edits', async () => {
    const { t, tokenIdentifier, orgId } = await seedOrgAndOwner();
    const owner = t.withIdentity({ tokenIdentifier });

    const channelId = await owner.mutation(api.costAlerts.createChannel, {
      name: 'Duplicate Header Webhook',
      config: {
        type: 'webhook',
        url: 'https://hooks.example.com/dups',
        headers: [
          { key: 'X-Custom', value: 'first-secret' },
          { key: 'x-custom', value: 'second-secret' },
        ],
      },
    });

    await owner.mutation(api.costAlerts.updateChannel, {
      id: channelId,
      config: {
        type: 'webhook',
        url: 'https://hooks.example.com/dups-v2',
        headers: [
          { key: 'X-Custom', value: WEBHOOK_SECRET_PLACEHOLDER },
          { key: 'x-custom', value: WEBHOOK_SECRET_PLACEHOLDER },
        ],
      },
    });

    const updated = await t.run((ctx) => ctx.db.get(channelId));
    if (updated?.config.type !== 'webhook') throw new Error('Expected webhook config');
    await expect(
      decryptField(
        updated.config.headers![0]!.value,
        { purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader, binding: `${orgId}:x-custom` },
        updated.encryptionVersion,
      ),
    ).resolves.toBe('first-secret');
    await expect(
      decryptField(
        updated.config.headers![1]!.value,
        { purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader, binding: `${orgId}:x-custom` },
        updated.encryptionVersion,
      ),
    ).resolves.toBe('second-secret');

    await expect(
      owner.mutation(api.costAlerts.updateChannel, {
        id: channelId,
        config: {
          type: 'webhook',
          url: 'https://hooks.example.com/dups-v3',
          headers: [{ key: 'x-custom', value: WEBHOOK_SECRET_PLACEHOLDER }],
        },
      }),
    ).rejects.toThrow('Re-enter all values for duplicate webhook header "x-custom"');

    await expect(
      owner.mutation(api.costAlerts.updateChannel, {
        id: channelId,
        config: {
          type: 'webhook',
          url: 'https://hooks.example.com/dups-v3',
          headers: [
            { key: 'x-custom', value: WEBHOOK_SECRET_PLACEHOLDER },
            { key: 'x-custom', value: 'third-secret' },
          ],
        },
      }),
    ).rejects.toThrow('Re-enter all values for duplicate webhook header "x-custom"');

    await owner.mutation(api.costAlerts.updateChannel, {
      id: channelId,
      config: {
        type: 'webhook',
        url: 'https://hooks.example.com/dups-v3',
        headers: [
          { key: 'x-custom', value: 'second-secret-updated' },
          { key: 'x-custom', value: 'third-secret' },
        ],
      },
    });
    const replaced = await t.run((ctx) => ctx.db.get(channelId));
    if (replaced?.config.type !== 'webhook') throw new Error('Expected webhook config');
    await expect(
      decryptField(
        replaced.config.headers![0]!.value,
        { purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader, binding: `${orgId}:x-custom` },
        replaced.encryptionVersion,
      ),
    ).resolves.toBe('second-secret-updated');
    await expect(
      decryptField(
        replaced.config.headers![1]!.value,
        { purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader, binding: `${orgId}:x-custom` },
        replaced.encryptionVersion,
      ),
    ).resolves.toBe('third-secret');
  });

  it('sanitizes historical webhook delivery and alert state errors before returning them to org members', async () => {
    const { t, tokenIdentifier, orgId, userId } = await seedOrgAndOwner();
    const memberToken = 'https://auth.example/|auth0|secrets-member';

    await t.run(async (ctx) => {
      const memberId = await ctx.db.insert('users', {
        tokenIdentifier: memberToken,
        email: 'member@example.com',
        orgId,
        enabled: true,
      });
      await ctx.db.insert('organizationMembers', {
        orgId,
        userId: memberId,
        role: 'member',
        status: 'active',
        joinedAt: 2,
      });

      const channelId = await ctx.db.insert('costAlertChannels', {
        orgId,
        name: 'Ops Webhook',
        enabled: true,
        config: {
          type: 'webhook',
          url: 'https://hooks.example.com/alerts',
        },
        createdByUserId: userId,
        createdAt: 1,
        updatedAt: 1,
      });
      const alertId = await ctx.db.insert('costAlerts', {
        orgId,
        name: 'Spend Alert',
        enabled: true,
        severity: 'warning',
        channelIds: [channelId],
        cooldownMinutes: 60,
        notifyOnRecovery: false,
        condition: {
          type: 'absolute_spend_threshold',
          window: 'last_24_hours',
          thresholdUsd: 50,
        },
        createdByUserId: userId,
        updatedByUserId: userId,
        createdAt: 1,
        updatedAt: 1,
      });

      await ctx.db.insert('costAlertDeliveries', {
        orgId,
        costAlertId: alertId,
        channelId,
        eventType: 'triggered',
        status: 'failed',
        idempotencyKey: 'legacy-http-echo',
        payloadSummary: 'Spend exceeded threshold',
        attemptedAt: 100,
        error: 'Webhook delivery failed: 401 Rejected X-Api-Token: super-secret-body-token',
      });
      await ctx.db.insert('costAlertDeliveries', {
        orgId,
        costAlertId: alertId,
        channelId,
        eventType: 'triggered',
        status: 'failed',
        idempotencyKey: 'legacy-headers-set',
        payloadSummary: 'Spend exceeded threshold',
        attemptedAt: 200,
        error: 'TypeError: Headers.set: "super-secret-nul\\u0000token" is an invalid header value.',
      });
      await ctx.db.insert('costAlertStates', {
        orgId,
        costAlertId: alertId,
        active: true,
        lastEvaluatedAt: 200,
        lastDeliveryError:
          'Ops Webhook: Webhook delivery failed: 401 bad; X-Api-Token: super-secret-state-token',
      });
    });

    const member = t.withIdentity({ tokenIdentifier: memberToken });
    const deliveries = await member.query(api.costAlerts.listDeliveries, {
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(deliveries.page.map((entry: { error?: string }) => entry.error)).toEqual([
      'Webhook delivery failed: invalid webhook header value',
      'Webhook delivery failed with HTTP 401',
    ]);
    expect(JSON.stringify(deliveries.page)).not.toContain('super-secret');

    const settings = await member.query(api.costAlerts.listForCurrentOrg, {});
    expect(settings.states[0]?.lastDeliveryError).toBe('Webhook delivery failed with HTTP 401');
    expect(JSON.stringify(settings.states)).not.toContain('super-secret');
    expect(tokenIdentifier).toBeTruthy();
  });
});

describe('migrations/contractCleanup:clearSubscriptionStripeCustomerIds', () => {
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
    const dryRunPaged = await drainAllPages(true, 1);
    const expectedDryRun = {
      scanned: 9,
      wouldPatch: 2,
      wouldBackfillOrgs: 1,
      patched: 0,
      backfilledOrgs: 0,
      skipped: 0,
      conflicts: 7,
    };
    expect(dryRunSingle).toEqual(expectedDryRun);
    expect(dryRunPaged).toEqual(expectedDryRun);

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
