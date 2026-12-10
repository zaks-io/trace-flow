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

describe('TRA-516 secret hardening runtime behavior', () => {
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
    expect(authCodeRows[0]?.code).toBeUndefined();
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

    // Legacy pre-deploy auth code with plaintext `code` still redeems and upgrades token encryption
    const legacyCode = 'legacy-plaintext-code';
    await t.run((ctx) =>
      ctx.db.insert('mcpAuthCodes', {
        code: legacyCode,
        userId,
        clientId: 'client-1',
        redirectUri: 'https://client.example/callback',
        resource: 'https://mcp.trace-flow.dev/mcp',
        codeChallenge,
        codeChallengeMethod: 'S256',
        auth0RefreshToken: 'legacy-plaintext-refresh',
        expiresAt: Date.now() + 60_000,
        used: false,
      }),
    );

    const legacyGrant = await t.mutation(internal.mcp.tokens.exchangeAuthCode, {
      code: legacyCode,
      clientId: 'client-1',
      redirectUri: 'https://client.example/callback',
      resource: 'https://mcp.trace-flow.dev/mcp',
      codeVerifier: verifier,
    });
    if ('error' in legacyGrant) throw new Error(legacyGrant.error_description);

    const allRefreshRows = await t.run((ctx) => ctx.db.query('mcpRefreshTokens').collect());
    const legacyHash = await sha256Hex(legacyGrant.tokenId);
    const upgradedRow = allRefreshRows.find((row) => row.hashedTokenId === legacyHash);
    expect(allRefreshRows.every((row) => isEncryptedField(row.auth0RefreshToken))).toBe(true);
    expect(upgradedRow?.encryptionVersion).toBe(FIELD_ENCRYPTION_VERSION);
    await expect(
      decryptField(
        upgradedRow!.auth0RefreshToken,
        {
          purpose: FIELD_ENCRYPTION_PURPOSES.mcpAuth0RefreshToken,
          binding: String(userId),
        },
        upgradedRow!.encryptionVersion,
      ),
    ).resolves.toBe('legacy-plaintext-refresh');

    // Cleanup supports both codeHash and legacy code arguments
    await t.mutation(internal.mcp.tokens.cleanupAuthCode, { codeHash: await sha256Hex(code) });
    await t.mutation(internal.mcp.tokens.cleanupAuthCode, { code: legacyCode });
    expect(await t.run((ctx) => ctx.db.query('mcpAuthCodes').collect())).toEqual([]);
  });

  it('rejects presenting an analyticsKeyId hash as a raw API key and retires the legacy create mutation', async () => {
    const { t, tokenIdentifier } = await seedOrgAndOwner();
    const owner = t.withIdentity({ tokenIdentifier });

    // Stale browser tabs calling legacy `apiKeys.create` receive a reload prompt without minting a row
    await expect(
      owner.mutation(api.apiKeys.create, {
        expiresAt: Date.now() + 86_400_000,
        name: 'Stale Tab Key',
      }),
    ).rejects.toThrow('Reload the page to create an API key');
    expect(await t.run((ctx) => ctx.db.query('apiKeys').collect())).toEqual([]);

    const created = await owner.action(api.apiKeys.createKey, {
      expiresAt: Date.now() + 86_400_000,
      name: 'Hashed Key',
    });
    const stored = await t.run((ctx) => ctx.db.get(created.id));
    expect(stored?.key).toBeUndefined();
    expect(stored?.analyticsKeyId).toBe(await analyticsKeyId(created.key));

    await expect(
      t.query(internal.integrations.cloudflare.getApiKeyAuthorizationData, {
        key: created.key,
      }),
    ).resolves.toMatchObject({ _id: created.id });

    await expect(
      t.query(internal.integrations.cloudflare.getApiKeyAuthorizationData, {
        key: stored!.analyticsKeyId!,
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

    // Raw DB row stores ciphertext, never plaintext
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

    // Public settings query redacts both secret and header values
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

    // Editing with placeholders preserves existing secret and header values while rotating updated header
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

    // Placeholder on a brand-new or renamed header fails loudly instead of encrypting bullets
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

    // Removing one duplicate while leaving a placeholder is ambiguous and must fail loudly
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

    // Removing the first row, keeping the second masked, and appending a replacement keeps
    // count=2 but would misalign indices — must also reject rather than restoring row 0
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

    // Re-entering all duplicate values succeeds cleanly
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

      // Seed pre-upgrade failures containing echoed response bodies and Headers.set values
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

describe('migrations/hardenSecrets:hardenSecretsBatch', () => {
  it('supports dry-run, paginates, backfills all five targets, and is idempotent on rerun', async () => {
    const { t, userId, orgId } = await seedOrgAndOwner();
    const rawKey = '550e8400-e29b-41d4-a716-446655440000';
    const expectedKeyId = await analyticsKeyId(rawKey);

    const seeded = await t.run(async (ctx) => {
      const legacyKeyId = await ctx.db.insert('apiKeys', {
        key: rawKey,
        expiresAt: Date.now() + 86_400_000,
        userId,
        name: 'Legacy Key',
      });
      const corruptKeyId = await ctx.db.insert('apiKeys', {
        expiresAt: Date.now() + 86_400_000,
        userId,
        orgId,
        name: 'Corrupt Key',
      });
      const expiredCodeId = await ctx.db.insert('mcpAuthCodes', {
        code: 'expired-code',
        userId,
        redirectUri: 'https://client.example/cb',
        auth0RefreshToken: 'expired-refresh',
        expiresAt: Date.now() - 1_000,
        used: false,
      });
      const liveCodeId = await ctx.db.insert('mcpAuthCodes', {
        code: 'live-code',
        userId,
        redirectUri: 'https://client.example/cb',
        auth0RefreshToken: 'live-refresh-token',
        expiresAt: Date.now() + 60_000,
        used: false,
      });
      const refreshId = await ctx.db.insert('mcpRefreshTokens', {
        tokenId: 'legacy-raw-token',
        hashedTokenId: await sha256Hex('legacy-raw-token'),
        userId,
        auth0RefreshToken: 'legacy-refresh-secret',
        expiresAt: Date.now() + 60_000,
      });
      const webhookChannelId = await ctx.db.insert('costAlertChannels', {
        orgId,
        name: 'Legacy Webhook',
        enabled: true,
        config: {
          type: 'webhook',
          url: 'https://hooks.example.com/legacy',
          secret: 'legacy-webhook-secret',
          headers: [{ key: 'X-Legacy-Secret', value: 'legacy-header-secret' }],
        },
        createdByUserId: userId,
        createdAt: 1,
        updatedAt: 1,
      });
      const emailChannelId = await ctx.db.insert('costAlertChannels', {
        orgId,
        name: 'Email Channel',
        enabled: true,
        config: { type: 'email', recipients: ['ops@example.com'] },
        createdByUserId: userId,
        createdAt: 1,
        updatedAt: 1,
      });
      await ctx.db.insert('subscriptions', {
        orgId,
        tier: 'pro',
        status: 'active',
        monthlyUnits: 100_000,
        addonUnits: 0,
        currentPeriodStart: 1,
        currentPeriodEnd: 2,
        currentPeriodOverageSpentCents: 0,
        addonPurchaseCount: 0,
        stripeCustomerId: 'cus_from_sub_123',
      });
      return {
        legacyKeyId,
        corruptKeyId,
        expiredCodeId,
        liveCodeId,
        refreshId,
        webhookChannelId,
        emailChannelId,
      };
    });

    // Dry-run defaults to true and leaves DB untouched
    const dryApiKeys = await t.mutation(internal.migrations.hardenSecrets.hardenSecretsBatch, {
      table: 'apiKeys',
    });
    expect(dryApiKeys).toMatchObject({
      dryRun: true,
      scanned: 2,
      wouldPatch: 1,
      patched: 0,
      conflicts: 1,
      isDone: true,
    });
    expect((await t.run((ctx) => ctx.db.get(seeded.legacyKeyId)))?.key).toBe(rawKey);

    // Apply apiKeys with batchSize=1 to exercise pagination
    const page1 = await t.mutation(internal.migrations.hardenSecrets.hardenSecretsBatch, {
      table: 'apiKeys',
      batchSize: 1,
      dryRun: false,
    });
    expect(page1.isDone).toBe(false);
    const page2 = await t.mutation(internal.migrations.hardenSecrets.hardenSecretsBatch, {
      table: 'apiKeys',
      cursor: page1.continueCursor,
      batchSize: 1,
      dryRun: false,
    });
    expect(page2.isDone).toBe(true);
    expect(page1.patched + page2.patched).toBe(1);
    expect(page1.conflicts + page2.conflicts).toBe(1);

    const migratedKey = await t.run((ctx) => ctx.db.get(seeded.legacyKeyId));
    expect(migratedKey).toMatchObject({
      analyticsKeyId: expectedKeyId,
      keyPrefix: '550e8400',
      orgId,
      userId,
    });
    expect(migratedKey?.key).toBeUndefined();

    // Apply mcpAuthCodes
    const authCodesResult = await t.mutation(internal.migrations.hardenSecrets.hardenSecretsBatch, {
      table: 'mcpAuthCodes',
      dryRun: false,
    });
    expect(authCodesResult).toMatchObject({
      scanned: 2,
      wouldDelete: 1,
      deleted: 1,
      wouldPatch: 1,
      patched: 1,
      isDone: true,
    });
    expect(await t.run((ctx) => ctx.db.get(seeded.expiredCodeId))).toBeNull();
    const migratedCode = await t.run((ctx) => ctx.db.get(seeded.liveCodeId));
    expect(migratedCode?.code).toBeUndefined();
    expect(migratedCode?.codeHash).toBe(await sha256Hex('live-code'));
    expect(migratedCode?.encryptionVersion).toBe(FIELD_ENCRYPTION_VERSION);
    expect(isEncryptedField(migratedCode!.auth0RefreshToken)).toBe(true);

    // Pre-deploy scheduled cleanup passing raw `{ code }` still deletes the backfilled row
    await t.mutation(internal.mcp.tokens.cleanupAuthCode, { code: 'live-code' });
    expect(await t.run((ctx) => ctx.db.get(seeded.liveCodeId))).toBeNull();

    // Apply mcpRefreshTokens
    const refreshResult = await t.mutation(internal.migrations.hardenSecrets.hardenSecretsBatch, {
      table: 'mcpRefreshTokens',
      dryRun: false,
    });
    expect(refreshResult).toMatchObject({ scanned: 1, patched: 1, isDone: true });
    const migratedRefresh = await t.run((ctx) => ctx.db.get(seeded.refreshId));
    expect(migratedRefresh?.tokenId).toBeUndefined();
    expect(migratedRefresh?.encryptionVersion).toBe(FIELD_ENCRYPTION_VERSION);
    expect(isEncryptedField(migratedRefresh!.auth0RefreshToken)).toBe(true);

    // Apply costAlertChannels
    const channelsResult = await t.mutation(internal.migrations.hardenSecrets.hardenSecretsBatch, {
      table: 'costAlertChannels',
      dryRun: false,
    });
    expect(channelsResult).toMatchObject({ scanned: 2, patched: 1, skipped: 1, isDone: true });
    const migratedChannel = await t.run((ctx) => ctx.db.get(seeded.webhookChannelId));
    if (migratedChannel?.config.type !== 'webhook') throw new Error('Expected webhook');
    expect(migratedChannel.encryptionVersion).toBe(FIELD_ENCRYPTION_VERSION);
    expect(isEncryptedField(migratedChannel.config.secret!)).toBe(true);
    expect(isEncryptedField(migratedChannel.config.headers![0]!.value)).toBe(true);
    await expect(
      decryptField(
        migratedChannel.config.secret!,
        {
          purpose: FIELD_ENCRYPTION_PURPOSES.webhookSecret,
          binding: String(orgId),
        },
        migratedChannel.encryptionVersion,
      ),
    ).resolves.toBe('legacy-webhook-secret');
    await expect(
      decryptField(
        migratedChannel.config.headers![0]!.value,
        {
          purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader,
          binding: `${orgId}:x-legacy-secret`,
        },
        migratedChannel.encryptionVersion,
      ),
    ).resolves.toBe('legacy-header-secret');

    // Apply organizationStripeCustomers
    const stripeResult = await t.mutation(internal.migrations.hardenSecrets.hardenSecretsBatch, {
      table: 'organizationStripeCustomers',
      dryRun: false,
    });
    expect(stripeResult).toMatchObject({ scanned: 1, patched: 1, conflicts: 0, isDone: true });
    expect((await t.run((ctx) => ctx.db.get(orgId)))?.stripeCustomerId).toBe('cus_from_sub_123');

    // Idempotency: second run patches/deletes 0 rows across all 5 tables
    for (const table of [
      'apiKeys',
      'mcpAuthCodes',
      'mcpRefreshTokens',
      'costAlertChannels',
      'organizationStripeCustomers',
    ] as const) {
      const rerun = await t.mutation(internal.migrations.hardenSecrets.hardenSecretsBatch, {
        table,
        dryRun: false,
      });
      expect(rerun.patched).toBe(0);
      expect(rerun.deleted).toBe(0);
    }
  });

  it('records conflict instead of guessing orgId for a legacy key when the user joined another org', async () => {
    const { t, userId, orgId: personalOrgId } = await seedOrgAndOwner();
    const rawKey = '770e8400-e29b-41d4-a716-446655440000';

    const { legacyKeyId } = await t.run(async (ctx) => {
      const teamOwnerId = await ctx.db.insert('users', {
        tokenIdentifier: 'https://auth.example/|auth0|team-owner',
        email: 'team-owner@example.com',
        enabled: true,
      });
      const teamOrgId = await ctx.db.insert('organizations', {
        name: 'Team Org',
        ownerId: teamOwnerId,
      });
      // User accepted an invite to Team Org; users.orgId now points to Team Org
      await ctx.db.patch(userId, { orgId: teamOrgId });
      await ctx.db.insert('organizationMembers', {
        orgId: teamOrgId,
        userId,
        role: 'member',
        status: 'active',
        joinedAt: 2,
      });

      const legacyKeyId = await ctx.db.insert('apiKeys', {
        key: rawKey,
        expiresAt: Date.now() + 86_400_000,
        userId,
        name: 'Pre-Invite Personal Key',
      });
      return { legacyKeyId };
    });

    const result = await t.mutation(internal.migrations.hardenSecrets.hardenSecretsBatch, {
      table: 'apiKeys',
      dryRun: false,
    });
    expect(result).toMatchObject({ scanned: 1, patched: 0, conflicts: 1, isDone: true });

    const untouched = await t.run((ctx) => ctx.db.get(legacyKeyId));
    expect(untouched?.orgId).toBeUndefined();
    expect(untouched?.key).toBe(rawKey);
    expect(personalOrgId).toBeTruthy();
  });

  it('records conflict for a legacy key when the creator was removed from Org A and later owns Org B', async () => {
    const { t, userId, orgId: orgBId } = await seedOrgAndOwner();
    const rawKey = '880e8400-e29b-41d4-a716-446655440000';

    const legacyKeyId = await t.run(async (ctx) => {
      const orgAOwnerId = await ctx.db.insert('users', {
        tokenIdentifier: 'https://auth.example/|auth0|org-a-owner',
        email: 'org-a-owner@example.com',
        enabled: true,
      });
      const orgAId = await ctx.db.insert('organizations', {
        name: 'Prior Org A',
        ownerId: orgAOwnerId,
      });
      await ctx.db.insert('organizationMembers', {
        orgId: orgAId,
        userId,
        role: 'member',
        status: 'removed',
        joinedAt: 1,
        removedAt: 2,
      });

      return ctx.db.insert('apiKeys', {
        key: rawKey,
        expiresAt: Date.now() + 86_400_000,
        userId,
        name: 'Pre-Removal Key',
      });
    });

    const result = await t.mutation(internal.migrations.hardenSecrets.hardenSecretsBatch, {
      table: 'apiKeys',
      dryRun: false,
    });
    expect(result).toMatchObject({ scanned: 1, patched: 0, conflicts: 1, isDone: true });
    const untouched = await t.run((ctx) => ctx.db.get(legacyKeyId));
    expect(untouched?.orgId).toBeUndefined();
    expect(untouched?.key).toBe(rawKey);
    expect(orgBId).toBeTruthy();
  });

  it('rejects non-finite batchSize before pagination and rejects stale webhook channel updates', async () => {
    const { t, tokenIdentifier } = await seedOrgAndOwner();
    await expect(
      t.mutation(internal.migrations.hardenSecrets.hardenSecretsBatch, {
        table: 'apiKeys',
        batchSize: Number.NaN,
      }),
    ).rejects.toThrow('batchSize must be a finite number');

    const owner = t.withIdentity({ tokenIdentifier });
    const channelId = await owner.mutation(api.costAlerts.createChannel, {
      name: 'Concurrent Webhook',
      config: {
        type: 'webhook',
        url: 'https://hooks.example.com/v1',
        secret: 'secret-v1',
      },
    });
    const initial = await t.run((ctx) => ctx.db.get(channelId));
    await owner.mutation(api.costAlerts.updateChannel, {
      id: channelId,
      config: {
        type: 'webhook',
        url: 'https://hooks.example.com/v2',
        secret: 'secret-v2',
      },
      expectedUpdatedAt: initial!.updatedAt,
    });

    // Stale tab with the actual initial.updatedAt must fail even if both writes ran in the same ms
    await expect(
      owner.mutation(api.costAlerts.updateChannel, {
        id: channelId,
        config: {
          type: 'webhook',
          url: 'https://hooks.example.com/v1',
          secret: WEBHOOK_SECRET_PLACEHOLDER,
        },
        expectedUpdatedAt: initial!.updatedAt,
      }),
    ).rejects.toThrow('This channel was updated elsewhere. Reload and try again.');
  });

  it('ignores pending invites during legacy apiKey org inference but conflicts on accepted or post-removal invites', async () => {
    const { t, userId, orgId } = await seedOrgAndOwner();
    const rawKey = '990e8400-e29b-41d4-a716-446655440000';

    const { legacyKeyId, otherOrgId, otherOwnerId } = await t.run(async (ctx) => {
      const otherOwnerId = await ctx.db.insert('users', {
        tokenIdentifier: 'https://auth.example/|auth0|pending-inviter',
        email: 'inviter@example.com',
        enabled: true,
      });
      const otherOrgId = await ctx.db.insert('organizations', {
        name: 'Inviting Org',
        ownerId: otherOwnerId,
      });
      // Unaccepted pending invite must NOT block migration of the owner's own legacy key
      await ctx.db.insert('invites', {
        email: 'owner@example.com',
        invitedBy: otherOwnerId,
        orgId: otherOrgId,
        status: 'pending',
        token: 'pending-invite-token',
        expiresAt: Date.now() + 86_400_000,
      });
      const legacyKeyId = await ctx.db.insert('apiKeys', {
        key: rawKey,
        expiresAt: Date.now() + 86_400_000,
        userId,
        name: 'Sole Owner Legacy Key',
      });
      return { legacyKeyId, otherOrgId, otherOwnerId };
    });

    const migrated = await t.mutation(internal.migrations.hardenSecrets.hardenSecretsBatch, {
      table: 'apiKeys',
      dryRun: false,
    });
    expect(migrated).toMatchObject({ scanned: 1, patched: 1, conflicts: 0, isDone: true });
    expect((await t.run((ctx) => ctx.db.get(legacyKeyId)))?.orgId).toBe(orgId);

    // An expired invite that retains acceptedAt (post-removal) MUST conflict
    const rawKey2 = 'aa0e8400-e29b-41d4-a716-446655440000';
    const key2Id = await t.run(async (ctx) => {
      await ctx.db.insert('invites', {
        email: 'owner@example.com',
        invitedBy: otherOwnerId,
        orgId: otherOrgId,
        status: 'expired',
        token: 'removed-member-invite-token',
        acceptedAt: 100,
        expiresAt: 200,
      });
      return ctx.db.insert('apiKeys', {
        key: rawKey2,
        expiresAt: Date.now() + 86_400_000,
        userId,
        name: 'Ambiguous Post-Invite Key',
      });
    });

    const conflicted = await t.mutation(internal.migrations.hardenSecrets.hardenSecretsBatch, {
      table: 'apiKeys',
      dryRun: false,
    });
    expect(conflicted).toMatchObject({ scanned: 2, patched: 0, skipped: 1, conflicts: 1 });
    expect((await t.run((ctx) => ctx.db.get(key2Id)))?.orgId).toBeUndefined();
    expect((await t.run((ctx) => ctx.db.get(key2Id)))?.key).toBe(rawKey2);
  });

  it('reports oversize legacy webhook documents as conflicts without rolling back sibling rows', async () => {
    const { t, userId, orgId } = await seedOrgAndOwner();

    const { oversizeId, normalId } = await t.run(async (ctx) => {
      // ~650 KB secret expands to ~867 KB encrypted, plus ~200 KB name pushes the full
      // document past Convex's 1 MiB limit even though `config` alone is under 900 KB.
      const oversizeId = await ctx.db.insert('costAlertChannels', {
        orgId,
        name: 'x'.repeat(200_000),
        enabled: true,
        config: {
          type: 'webhook',
          url: 'https://hooks.example.com/oversize',
          secret: 's'.repeat(650_000),
        },
        createdByUserId: userId,
        createdAt: 1,
        updatedAt: 1,
      });
      const normalId = await ctx.db.insert('costAlertChannels', {
        orgId,
        name: 'Normal Legacy Webhook',
        enabled: true,
        config: {
          type: 'webhook',
          url: 'https://hooks.example.com/normal',
          secret: 'normal-secret',
        },
        createdByUserId: userId,
        createdAt: 1,
        updatedAt: 1,
      });
      return { oversizeId, normalId };
    });

    const result = await t.mutation(internal.migrations.hardenSecrets.hardenSecretsBatch, {
      table: 'costAlertChannels',
      dryRun: false,
    });
    expect(result).toMatchObject({ scanned: 2, patched: 1, conflicts: 1, isDone: true });
    expect((await t.run((ctx) => ctx.db.get(oversizeId)))?.encryptionVersion).toBeUndefined();
    expect((await t.run((ctx) => ctx.db.get(normalId)))?.encryptionVersion).toBe(
      FIELD_ENCRYPTION_VERSION,
    );
  });

  it('encrypts legacy webhook values that literally resemble enc:v1: ciphertext during backfill', async () => {
    const { t, userId, orgId } = await seedOrgAndOwner();
    const lookalikeSecret = 'enc:v1:AAAA.BBBB';
    const lookalikeHeader = 'enc:v1:not-base64-at-all';

    const channelId = await t.run((ctx) =>
      ctx.db.insert('costAlertChannels', {
        orgId,
        name: 'Lookalike Legacy Webhook',
        enabled: true,
        config: {
          type: 'webhook',
          url: 'https://hooks.example.com/lookalike',
          secret: lookalikeSecret,
          headers: [{ key: 'X-Lookalike', value: lookalikeHeader }],
        },
        createdByUserId: userId,
        createdAt: 1,
        updatedAt: 1,
      }),
    );

    const result = await t.mutation(internal.migrations.hardenSecrets.hardenSecretsBatch, {
      table: 'costAlertChannels',
      dryRun: false,
    });
    expect(result).toMatchObject({ scanned: 1, patched: 1, skipped: 0, conflicts: 0 });

    const migrated = await t.run((ctx) => ctx.db.get(channelId));
    if (migrated?.config.type !== 'webhook') throw new Error('Expected webhook');
    expect(migrated.encryptionVersion).toBe(FIELD_ENCRYPTION_VERSION);
    expect(migrated.config.secret).not.toBe(lookalikeSecret);
    expect(migrated.config.headers![0]!.value).not.toBe(lookalikeHeader);
    await expect(
      decryptField(
        migrated.config.secret!,
        { purpose: FIELD_ENCRYPTION_PURPOSES.webhookSecret, binding: String(orgId) },
        migrated.encryptionVersion,
      ),
    ).resolves.toBe(lookalikeSecret);
    await expect(
      decryptField(
        migrated.config.headers![0]!.value,
        { purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader, binding: `${orgId}:x-lookalike` },
        migrated.encryptionVersion,
      ),
    ).resolves.toBe(lookalikeHeader);
  });

  it('fails closed on encrypted backfill tables when CONVEX_FIELD_ENCRYPTION_KEY is missing', async () => {
    const { t } = await seedOrgAndOwner();
    vi.stubEnv('CONVEX_FIELD_ENCRYPTION_KEY', '');

    await expect(
      t.mutation(internal.migrations.hardenSecrets.hardenSecretsBatch, {
        table: 'costAlertChannels',
        dryRun: true,
      }),
    ).rejects.toThrow('CONVEX_FIELD_ENCRYPTION_KEY environment variable is required');
  });
});
