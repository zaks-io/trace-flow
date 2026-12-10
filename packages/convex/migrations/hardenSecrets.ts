import { internalMutation } from '../_generated/server';
import { v } from 'convex/values';
import type { Id } from '../_generated/dataModel';
import { analyticsKeyId, sha256Hex } from '@trace-flow/utils';
import { deriveApiKeyPrefix } from '../lib/apiKeyHelpers';
import {
  assertFieldEncryptionKey,
  encryptFieldIfPlaintext,
  FIELD_ENCRYPTION_PURPOSES,
} from '../lib/fieldEncryption';

const DEFAULT_BATCH_SIZE = 100;
const MAX_BATCH_SIZE = 250;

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

        if (!effectiveAnalyticsKeyId && doc.key) {
          effectiveAnalyticsKeyId = await analyticsKeyId(doc.key);
          patch.analyticsKeyId = effectiveAnalyticsKeyId;
        }
        if (!effectiveKeyPrefix && doc.key) {
          effectiveKeyPrefix = deriveApiKeyPrefix(doc.key);
          patch.keyPrefix = effectiveKeyPrefix;
        }
        if (!effectiveOrgId && doc.userId) {
          const user = await ctx.db.get(doc.userId);
          if (user?.orgId) {
            effectiveOrgId = user.orgId;
            patch.orgId = user.orgId;
          }
        }
        if (!doc.userId && effectiveOrgId) {
          const org = await ctx.db.get(effectiveOrgId);
          if (org?.ownerId) {
            patch.userId = org.ownerId;
          }
        }

        if (!effectiveAnalyticsKeyId || !effectiveKeyPrefix) {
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

        const patch: {
          codeHash?: string;
          code?: undefined;
          auth0RefreshToken?: string;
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

        const tokenResult = await encryptFieldIfPlaintext(doc.auth0RefreshToken, {
          purpose: FIELD_ENCRYPTION_PURPOSES.mcpAuth0RefreshToken,
          binding: String(doc.userId),
        });
        if (tokenResult.changed) {
          patch.auth0RefreshToken = tokenResult.value;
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
        const patch: {
          tokenId?: undefined;
          auth0RefreshToken?: string;
        } = {};

        if (doc.tokenId !== undefined) {
          patch.tokenId = undefined;
        }

        const tokenResult = await encryptFieldIfPlaintext(doc.auth0RefreshToken, {
          purpose: FIELD_ENCRYPTION_PURPOSES.mcpAuth0RefreshToken,
          binding: String(doc.userId),
        });
        if (tokenResult.changed) {
          patch.auth0RefreshToken = tokenResult.value;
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

        let changed = false;
        let nextSecret = doc.config.secret;
        if (nextSecret) {
          const secretResult = await encryptFieldIfPlaintext(nextSecret, {
            purpose: FIELD_ENCRYPTION_PURPOSES.webhookSecret,
            binding: String(doc.orgId),
          });
          if (secretResult.changed) {
            nextSecret = secretResult.value;
            changed = true;
          }
        }

        let nextHeaders = doc.config.headers;
        if (nextHeaders && nextHeaders.length > 0) {
          const encryptedHeaders: { key: string; value: string }[] = [];
          for (const header of nextHeaders) {
            const headerResult = await encryptFieldIfPlaintext(header.value, {
              purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader,
              binding: `${doc.orgId}:${header.key.toLowerCase()}`,
            });
            if (headerResult.changed) {
              changed = true;
            }
            encryptedHeaders.push({ key: header.key, value: headerResult.value });
          }
          nextHeaders = encryptedHeaders;
        }

        if (changed) {
          wouldPatch++;
          if (!dryRun) {
            await ctx.db.patch(doc._id, {
              config: {
                type: 'webhook',
                url: doc.config.url,
                ...(nextSecret !== undefined ? { secret: nextSecret } : {}),
                ...(nextHeaders !== undefined ? { headers: nextHeaders } : {}),
              },
            });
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
