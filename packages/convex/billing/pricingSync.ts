import { internalAction } from '../_generated/server';
import type { Doc } from '../_generated/dataModel';
import {
  buildOpenRouterCatalog,
  OPENROUTER_CATALOG_KEY,
  OPENROUTER_PRICING_TTL_SECONDS,
  serializeModelPricing,
  type OpenRouterCatalog,
} from '@trace-flow/pricing';
import { sha256Hex } from '@trace-flow/utils';
import { v } from 'convex/values';
import { fetchOpenRouterModels } from './modelPricing';
import { internal } from '../_generated/api';
import {
  reconcileKvWrite,
  runCloudflareKvSync,
  type KvConfig,
  type KvEntry,
} from '../integrations/cloudflareApi';
import { pricingKeyValidator } from './pricingSchema';

function getPricingKvConfig(): KvConfig {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  const namespaceId = process.env.CLOUDFLARE_PRICING_KV_NAMESPACE_ID;
  if (!accountId || !apiToken || !namespaceId) {
    throw new Error('Cloudflare pricing KV environment variables not set');
  }
  return { accountId, apiToken, namespaceId };
}

function pricingKvKey(provider: string, model: string): string {
  return `pricing:${provider}:${model}`;
}

function pricingEntry(pricing: Doc<'modelPricing'>): KvEntry {
  return {
    key: pricingKvKey(pricing.provider, pricing.model),
    value: serializeModelPricing(pricing),
    expiration_ttl: pricing.source === 'openrouter' ? OPENROUTER_PRICING_TTL_SECONDS : undefined,
  };
}

export const syncToKV = internalAction({
  args: { ...pricingKeyValidator.fields, retryCount: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { provider, model, retryCount }) => {
    const key = { provider, model };
    await runCloudflareKvSync(
      {
        functionName: 'pricingSync.syncToKV',
        keyKind: 'pricing',
        operation: 'write',
        retryCount,
        scheduleRetry: (delay, retryCount) =>
          ctx.scheduler.runAfter(delay, internal.billing.pricingSync.syncToKV, {
            ...key,
            retryCount,
          }),
      },
      async (kv) => {
        const pricing = await ctx.runQuery(internal.billing.modelPricing.getInternal, key);
        if (!pricing) return;
        const entry = pricingEntry(pricing);
        await reconcileKvWrite(
          kv.value(getPricingKvConfig(), entry.key, 'PUT', entry.value, entry.expiration_ttl),
          (succeeded) =>
            ctx.runMutation(internal.billing.modelPricing.reconcileKvSyncInternal, {
              records: [
                {
                  provider,
                  model,
                  written: { id: pricing._id, updatedAt: pricing.updatedAt },
                },
              ],
              succeeded,
            }),
        );
      },
    );
    return null;
  },
});

export const syncBatchToKV = internalAction({
  args: { keys: v.array(pricingKeyValidator), retryCount: v.optional(v.number()) },
  returns: v.object({ synced: v.number(), pending: v.number() }),
  handler: async (ctx, { keys, retryCount }) => {
    const synced = await runCloudflareKvSync(
      {
        functionName: 'pricingSync.syncBatchToKV',
        keyKind: 'pricing',
        operation: 'write',
        retryCount,
        scheduleRetry: (delay, retryCount) =>
          ctx.scheduler.runAfter(delay, internal.billing.pricingSync.syncBatchToKV, {
            keys,
            retryCount,
          }),
      },
      async (kv) => {
        const rows = await ctx.runQuery(internal.billing.modelPricing.getBatchInternal, { keys });
        // A retry publishes current prices. A failed or removed row must never trigger a bulk delete.
        if (rows.length) {
          await reconcileKvWrite(
            kv.bulkWrite(getPricingKvConfig(), rows.map(pricingEntry)),
            (succeeded) =>
              ctx.runMutation(internal.billing.modelPricing.reconcileKvSyncInternal, {
                records: rows.map(({ provider, model, _id, updatedAt }) => ({
                  provider,
                  model,
                  written: { id: _id, updatedAt },
                })),
                succeeded,
              }),
          );
        }
        return rows.length;
      },
    );
    return synced === undefined ? { synced: 0, pending: keys.length } : { synced, pending: 0 };
  },
});

export const deleteFromKV = internalAction({
  args: { ...pricingKeyValidator.fields, retryCount: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { provider, model, retryCount }) => {
    const key = { provider, model };
    await runCloudflareKvSync(
      {
        functionName: 'pricingSync.deleteFromKV',
        keyKind: 'pricing',
        operation: 'delete',
        retryCount,
        scheduleRetry: (delay, retryCount) =>
          ctx.scheduler.runAfter(delay, internal.billing.pricingSync.deleteFromKV, {
            ...key,
            retryCount,
          }),
      },
      async (kv) => {
        if (await ctx.runQuery(internal.billing.modelPricing.getInternal, key)) return;
        await reconcileKvWrite(
          kv.value(getPricingKvConfig(), pricingKvKey(provider, model), 'DELETE'),
          (succeeded) =>
            ctx.runMutation(internal.billing.modelPricing.reconcileKvSyncInternal, {
              records: [{ provider, model, written: null }],
              succeeded,
            }),
        );
      },
    );
    return null;
  },
});

async function catalogDigest(rates: OpenRouterCatalog['rates']): Promise<string> {
  // Upstream can reorder its models without changing any prices.
  const ordered = Object.entries(rates).sort(([left], [right]) => left.localeCompare(right));
  return sha256Hex(JSON.stringify(ordered));
}

export const publishOpenRouterCatalog = internalAction({
  args: { onlyIfMissing: v.optional(v.boolean()), retryCount: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { onlyIfMissing, retryCount }) => {
    await runCloudflareKvSync(
      {
        functionName: 'pricingSync.publishOpenRouterCatalog',
        keyKind: 'openrouter_catalog',
        operation: 'write',
        retryCount,
        // Deploys require an existing publication or a confirmed write before proceeding.
        scheduleRetry: onlyIfMissing
          ? undefined
          : (delay, retryCount) =>
              ctx.scheduler.runAfter(delay, internal.billing.pricingSync.publishOpenRouterCatalog, {
                retryCount,
              }),
      },
      async (kv) => {
        const config = getPricingKvConfig();
        const existing = await kv.value(config, OPENROUTER_CATALOG_KEY, 'GET');
        if (existing.ok && onlyIfMissing) {
          await existing.body?.cancel();
          return;
        }
        const published = existing.ok
          ? ((await existing.json().catch(() => null)) as OpenRouterCatalog | null)
          : null;
        if (!existing.ok) await existing.body?.cancel();

        const now = Date.now();
        const catalog = buildOpenRouterCatalog(await fetchOpenRouterModels(), now);
        // Renew the KV lease before expiry even when prices are stable.
        const renewalAgeMs = (OPENROUTER_PRICING_TTL_SECONDS - 60 * 60) * 1_000;
        if (
          published?.rates &&
          now - published.updatedAt < renewalAgeMs &&
          (await catalogDigest(published.rates)) === (await catalogDigest(catalog.rates))
        )
          return;
        await kv.value(
          config,
          OPENROUTER_CATALOG_KEY,
          'PUT',
          JSON.stringify(catalog),
          OPENROUTER_PRICING_TTL_SECONDS,
        );
      },
    );
    return null;
  },
});
