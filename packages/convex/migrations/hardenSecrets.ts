import { internalMutation } from '../_generated/server';
import { getDocumentSize, v } from 'convex/values';
import type { Id } from '../_generated/dataModel';
import { analyticsKeyId, sha256Hex } from '@trace-flow/utils';
import { isLiveOrganization } from '../auth/userHelpers';
import { deriveApiKeyPrefix } from '../lib/apiKeyHelpers';
import {
  assertFieldEncryptionKey,
  encryptField,
  ensureEncryptedField,
  FIELD_ENCRYPTION_PURPOSES,
  FIELD_ENCRYPTION_VERSION,
} from '../lib/fieldEncryption';

const DEFAULT_BATCH_SIZE = 100;
const MAX_BATCH_SIZE = 250;
// Convex rejects documents larger than 1 MiB. Measuring the full patched document with
// `getDocumentSize` prevents an oversize legacy webhook row from rolling back a page.
const MAX_CONVEX_DOCUMENT_BYTES = 1_048_576;

const hardenSecretsTableValidator = v.union(
  v.literal('apiKeys'),
  v.literal('mcpAuthCodes'),
  v.literal('mcpRefreshTokens'),
  v.literal('costAlertChannels'),
  v.literal('organizationStripeCustomers'),
);

/**
 * Paginated, idempotent backfill for TRA-516 secret hardening and schema prep:
 * - `apiKeys`: hash `key` -> `analyticsKeyId`, populate `keyPrefix`/`orgId`/`userId`, clear `key`
 * - `mcpAuthCodes`: prune expired codes, hash `code` -> `codeHash`, clear `code`, encrypt `auth0RefreshToken`
 * - `mcpRefreshTokens`: clear legacy plaintext `tokenId`, encrypt `auth0RefreshToken`
 * - `costAlertChannels`: encrypt webhook `secret` and `headers[].value`
 * - `organizationStripeCustomers`: copy `subscriptions.stripeCustomerId` to `organizations.stripeCustomerId`
 *
 * Defaults to `dryRun: true` so operators can inspect counts before mutating.
 */
export const hardenSecretsBatch = internalMutation({
  args: {
    table: hardenSecretsTableValidator,
    cursor: v.optional(v.union(v.string(), v.null())),
    batchSize: v.optional(v.number()),
    dryRun: v.optional(v.boolean()),
  },
  returns: v.object({
    table: hardenSecretsTableValidator,
    dryRun: v.boolean(),
    scanned: v.number(),
    wouldPatch: v.number(),
    wouldDelete: v.number(),
    patched: v.number(),
    deleted: v.number(),
    skipped: v.number(),
    conflicts: v.number(),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    if (args.batchSize !== undefined && !Number.isFinite(args.batchSize)) {
      throw new Error('batchSize must be a finite number');
    }
    const numItems = Math.max(
      1,
      Math.min(MAX_BATCH_SIZE, Math.floor(args.batchSize ?? DEFAULT_BATCH_SIZE)),
    );
    const cursor = args.cursor ?? null;

    let scanned = 0;
    let wouldPatch = 0;
    let wouldDelete = 0;
    let patched = 0;
    let deleted = 0;
    let skipped = 0;
    let conflicts = 0;

    if (args.table === 'apiKeys') {
      const page = await ctx.db.query('apiKeys').paginate({ cursor, numItems });
      scanned = page.page.length;

      for (const doc of page.page) {
        const patch: {
          analyticsKeyId?: string;
          keyPrefix?: string;
          orgId?: Id<'organizations'>;
          userId?: Id<'users'>;
          key?: undefined;
        } = {};

        let effectiveAnalyticsKeyId = doc.analyticsKeyId;
        let effectiveKeyPrefix = doc.keyPrefix;
        let effectiveOrgId = doc.orgId;
        let effectiveUserId = doc.userId;

        if (!effectiveAnalyticsKeyId && doc.key) {
          effectiveAnalyticsKeyId = await analyticsKeyId(doc.key);
          patch.analyticsKeyId = effectiveAnalyticsKeyId;
        }
        if (!effectiveKeyPrefix && doc.key) {
          effectiveKeyPrefix = deriveApiKeyPrefix(doc.key);
          patch.keyPrefix = effectiveKeyPrefix;
        }
        if (!effectiveOrgId && doc.userId) {
          const [user, ownedOrgs, memberships] = await Promise.all([
            ctx.db.get(doc.userId),
            ctx.db
              .query('organizations')
              .withIndex('by_owner_id', (q) => q.eq('ownerId', doc.userId!))
              .collect(),
            ctx.db
              .query('organizationMembers')
              .withIndex('by_user_id', (q) => q.eq('userId', doc.userId!))
              .collect(),
          ]);

          const invites = user?.email
            ? await ctx.db
                .query('invites')
                .withIndex('by_email', (q) => q.eq('email', user.email.toLowerCase().trim()))
                .collect()
            : [];

          const candidateOrgIds = new Set<Id<'organizations'>>();
          if (user?.orgId) candidateOrgIds.add(user.orgId);
          for (const ownedOrg of ownedOrgs) candidateOrgIds.add(ownedOrg._id);
          for (const membership of memberships) candidateOrgIds.add(membership.orgId);
          for (const invite of invites) {
            if (invite.orgId && (invite.status === 'accepted' || invite.acceptedAt !== undefined)) {
              candidateOrgIds.add(invite.orgId);
            }
          }

          // Only infer `orgId` when the user has a single unambiguous live organization
          // that they own, with no prior owned/removed/invited organization associations.
          if (candidateOrgIds.size === 1 && user?.orgId && candidateOrgIds.has(user.orgId)) {
            const soleOrg = await ctx.db.get(user.orgId);
            if (isLiveOrganization(soleOrg) && soleOrg.ownerId === doc.userId) {
              effectiveOrgId = user.orgId;
              patch.orgId = user.orgId;
            }
          }
        }
        if (!effectiveUserId && effectiveOrgId) {
          const org = await ctx.db.get(effectiveOrgId);
          if (org?.ownerId) {
            effectiveUserId = org.ownerId;
            patch.userId = org.ownerId;
          }
        }

        if (
          !effectiveAnalyticsKeyId ||
          !effectiveKeyPrefix ||
          !effectiveOrgId ||
          !effectiveUserId
        ) {
          conflicts++;
          continue;
        }

        if (doc.key !== undefined) {
          patch.key = undefined;
        }

        if (Object.keys(patch).length > 0) {
          wouldPatch++;
          if (!dryRun) {
            await ctx.db.patch(doc._id, patch);
            patched++;
          }
        } else {
          skipped++;
        }
      }

      return {
        table: args.table,
        dryRun,
        scanned,
        wouldPatch,
        wouldDelete,
        patched,
        deleted,
        skipped,
        conflicts,
        isDone: page.isDone,
        continueCursor: page.continueCursor,
      };
    }

    if (args.table === 'mcpAuthCodes') {
      assertFieldEncryptionKey();
      const page = await ctx.db.query('mcpAuthCodes').paginate({ cursor, numItems });
      scanned = page.page.length;
      const now = Date.now();

      for (const doc of page.page) {
        if (doc.expiresAt <= now) {
          wouldDelete++;
          if (!dryRun) {
            await ctx.db.delete(doc._id);
            deleted++;
          }
          continue;
        }

        if (
          doc.encryptionVersion !== undefined &&
          doc.encryptionVersion !== FIELD_ENCRYPTION_VERSION
        ) {
          conflicts++;
          continue;
        }

        const patch: {
          codeHash?: string;
          code?: undefined;
          auth0RefreshToken?: string;
          encryptionVersion?: number;
        } = {};

        let effectiveCodeHash = doc.codeHash;
        if (!effectiveCodeHash && doc.code) {
          effectiveCodeHash = await sha256Hex(doc.code);
          patch.codeHash = effectiveCodeHash;
        }
        if (!effectiveCodeHash) {
          conflicts++;
          continue;
        }
        if (doc.code !== undefined) {
          patch.code = undefined;
        }

        const tokenResult = await ensureEncryptedField(
          doc.auth0RefreshToken,
          {
            purpose: FIELD_ENCRYPTION_PURPOSES.mcpAuth0RefreshToken,
            binding: String(doc.userId),
          },
          doc.encryptionVersion,
        );
        if (tokenResult.changed) {
          patch.auth0RefreshToken = tokenResult.value;
        }
        if (doc.encryptionVersion !== FIELD_ENCRYPTION_VERSION) {
          patch.encryptionVersion = FIELD_ENCRYPTION_VERSION;
        }

        if (Object.keys(patch).length > 0) {
          wouldPatch++;
          if (!dryRun) {
            await ctx.db.patch(doc._id, patch);
            patched++;
          }
        } else {
          skipped++;
        }
      }

      return {
        table: args.table,
        dryRun,
        scanned,
        wouldPatch,
        wouldDelete,
        patched,
        deleted,
        skipped,
        conflicts,
        isDone: page.isDone,
        continueCursor: page.continueCursor,
      };
    }

    if (args.table === 'mcpRefreshTokens') {
      assertFieldEncryptionKey();
      const page = await ctx.db.query('mcpRefreshTokens').paginate({ cursor, numItems });
      scanned = page.page.length;

      for (const doc of page.page) {
        if (
          doc.encryptionVersion !== undefined &&
          doc.encryptionVersion !== FIELD_ENCRYPTION_VERSION
        ) {
          conflicts++;
          continue;
        }

        const patch: {
          tokenId?: undefined;
          auth0RefreshToken?: string;
          encryptionVersion?: number;
        } = {};

        if (doc.tokenId !== undefined) {
          patch.tokenId = undefined;
        }

        const tokenResult = await ensureEncryptedField(
          doc.auth0RefreshToken,
          {
            purpose: FIELD_ENCRYPTION_PURPOSES.mcpAuth0RefreshToken,
            binding: String(doc.userId),
          },
          doc.encryptionVersion,
        );
        if (tokenResult.changed) {
          patch.auth0RefreshToken = tokenResult.value;
        }
        if (doc.encryptionVersion !== FIELD_ENCRYPTION_VERSION) {
          patch.encryptionVersion = FIELD_ENCRYPTION_VERSION;
        }

        if (Object.keys(patch).length > 0) {
          wouldPatch++;
          if (!dryRun) {
            await ctx.db.patch(doc._id, patch);
            patched++;
          }
        } else {
          skipped++;
        }
      }

      return {
        table: args.table,
        dryRun,
        scanned,
        wouldPatch,
        wouldDelete,
        patched,
        deleted,
        skipped,
        conflicts,
        isDone: page.isDone,
        continueCursor: page.continueCursor,
      };
    }

    if (args.table === 'costAlertChannels') {
      assertFieldEncryptionKey();
      const page = await ctx.db.query('costAlertChannels').paginate({ cursor, numItems });
      scanned = page.page.length;

      for (const doc of page.page) {
        if (doc.config.type !== 'webhook') {
          skipped++;
          continue;
        }
        if (doc.encryptionVersion === FIELD_ENCRYPTION_VERSION) {
          skipped++;
          continue;
        }
        if (doc.encryptionVersion !== undefined) {
          conflicts++;
          continue;
        }

        // Legacy row (`encryptionVersion === undefined`): encrypt every non-empty
        // secret unconditionally so values resembling `enc:v1:...` are still encrypted.
        const nextSecret = doc.config.secret
          ? await encryptField(doc.config.secret, {
              purpose: FIELD_ENCRYPTION_PURPOSES.webhookSecret,
              binding: String(doc.orgId),
            })
          : doc.config.secret;

        let nextHeaders = doc.config.headers;
        if (nextHeaders && nextHeaders.length > 0) {
          const encryptedHeaders: { key: string; value: string }[] = [];
          for (const header of nextHeaders) {
            encryptedHeaders.push({
              key: header.key,
              value: await encryptField(header.value, {
                purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader,
                binding: `${doc.orgId}:${header.key.toLowerCase()}`,
              }),
            });
          }
          nextHeaders = encryptedHeaders;
        }

        const nextConfig = {
          type: 'webhook' as const,
          url: doc.config.url,
          ...(nextSecret !== undefined ? { secret: nextSecret } : {}),
          ...(nextHeaders !== undefined ? { headers: nextHeaders } : {}),
        };
        const patchedDoc = {
          ...doc,
          config: nextConfig,
          encryptionVersion: FIELD_ENCRYPTION_VERSION,
        };
        if (getDocumentSize(patchedDoc) > MAX_CONVEX_DOCUMENT_BYTES) {
          conflicts++;
          continue;
        }

        wouldPatch++;
        if (!dryRun) {
          await ctx.db.patch(doc._id, {
            config: nextConfig,
            encryptionVersion: FIELD_ENCRYPTION_VERSION,
          });
          patched++;
        }
      }

      return {
        table: args.table,
        dryRun,
        scanned,
        wouldPatch,
        wouldDelete,
        patched,
        deleted,
        skipped,
        conflicts,
        isDone: page.isDone,
        continueCursor: page.continueCursor,
      };
    }

    // organizationStripeCustomers
    const page = await ctx.db.query('subscriptions').paginate({ cursor, numItems });
    scanned = page.page.length;

    for (const sub of page.page) {
      if (!sub.stripeCustomerId) {
        skipped++;
        continue;
      }

      const org = await ctx.db.get(sub.orgId);
      if (!org) {
        conflicts++;
        continue;
      }

      if (!org.stripeCustomerId) {
        wouldPatch++;
        if (!dryRun) {
          await ctx.db.patch(org._id, { stripeCustomerId: sub.stripeCustomerId });
          patched++;
        }
      } else if (org.stripeCustomerId !== sub.stripeCustomerId) {
        conflicts++;
      } else {
        skipped++;
      }
    }

    return {
      table: args.table,
      dryRun,
      scanned,
      wouldPatch,
      wouldDelete,
      patched,
      deleted,
      skipped,
      conflicts,
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});
