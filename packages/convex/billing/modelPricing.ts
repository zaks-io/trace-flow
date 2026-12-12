import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type ActionCtx,
  type MutationCtx,
  type QueryCtx,
} from '../_generated/server';
import {
  convertOpenRouterModelRates,
  indexOpenRouterModels,
  OPENROUTER_MODELS_URL,
  parseModelPricing,
  type OpenRouterModel,
} from '@trace-flow/pricing';
import { convexToJson, v, type Infer } from 'convex/values';
import { requireAuthenticated } from '../auth/auth';
import { requireAdmin, requireEnabledUser } from '../auth/users';
import { internal } from '../_generated/api';
import type { Doc } from '../_generated/dataModel';
import { DEFAULT_PRICING } from './defaultPricing';
import {
  modelPricingDoc,
  pricingKeyValidator,
  pricingKvKey,
  pricingUpsertArgs,
} from './pricingSchema';
import { KV_BATCH_SIZE } from '../integrations/cloudflareApi';

async function requireAdminAction(ctx: ActionCtx) {
  await requireAuthenticated(ctx);
  const isAdmin = await ctx.runQuery(internal.auth.users.isAdminInternal);
  if (!isAdmin) throw new Error('Admin access required');
}

const pricingUpsertValidator = v.object(pricingUpsertArgs);
type ModelPricingWrite = Infer<typeof pricingUpsertValidator>;
type PricingKey = Infer<typeof pricingKeyValidator>;

function findPricing(ctx: QueryCtx, { provider, model }: PricingKey) {
  return ctx.db
    .query('modelPricing')
    .withIndex('by_provider_model', (q) => q.eq('provider', provider).eq('model', model))
    .first();
}

// OpenRouter per-model KV keys expire after 24h and the cron runs daily, so renew unchanged rows
// whenever an import runs after a short 5-minute dedup window (handles off-schedule manual imports).
const OPENROUTER_RENEWAL_AGE_MS = 5 * 60 * 1_000;

async function writeModelPricing(
  ctx: MutationCtx,
  args: ModelPricingWrite,
  preserveManual = false,
) {
  const existing = await findPricing(ctx, args);

  if (preserveManual && existing?.source === 'manual' && args.source !== 'manual') {
    return {
      id: existing._id,
      written: false,
      syncKv: existing.kvPublishedUpdatedAt !== existing.updatedAt,
    };
  }
  const { provider, model, ...rates } = args;
  const now = Date.now();
  // Ensure every write advances updatedAt so concurrent KV confirmations cannot match a newer edit.
  const nextUpdatedAt = existing ? Math.max(now, existing.updatedAt + 1) : now;
  const data: Omit<
    Doc<'modelPricing'>,
    '_id' | '_creationTime' | 'kvPublishedUpdatedAt' | 'kvPublicationGeneration'
  > = {
    provider,
    model,
    ...parseModelPricing({
      ...rates,
      serviceTiers: args.serviceTiers ?? existing?.serviceTiers,
      updatedAt: nextUpdatedAt,
    }),
  };

  if (existing) {
    const {
      _id,
      _creationTime,
      kvPublishedUpdatedAt,
      kvPublicationGeneration: _generation,
      ...current
    } = existing;
    if (
      JSON.stringify(convexToJson(current)) ===
      JSON.stringify(convexToJson({ ...data, updatedAt: current.updatedAt }))
    ) {
      // Renew unchanged OpenRouter keys before their 24h KV TTL expires so imported pricing stays warm.
      if (
        existing.source === 'openrouter' &&
        now - current.updatedAt >= OPENROUTER_RENEWAL_AGE_MS
      ) {
        await ctx.db.patch(_id, { updatedAt: nextUpdatedAt });
        return { id: _id, written: false, syncKv: true };
      }
      return { id: _id, written: false, syncKv: kvPublishedUpdatedAt !== current.updatedAt };
    }
    await ctx.db.replace(_id, data);
    return { id: existing._id, written: true, syncKv: true };
  }

  return { id: await ctx.db.insert('modelPricing', data), written: true, syncKv: true };
}

export const list = query({
  args: {
    provider: v.optional(v.string()),
  },
  returns: v.array(modelPricingDoc),
  handler: async (ctx, args) => {
    await requireAuthenticated(ctx);
    await requireEnabledUser(ctx);

    const { provider } = args;
    if (provider) {
      return ctx.db
        .query('modelPricing')
        .withIndex('by_provider', (q) => q.eq('provider', provider))
        .collect();
    }
    return ctx.db.query('modelPricing').collect();
  },
});

export const getInternal = internalQuery({
  args: {
    provider: v.string(),
    model: v.string(),
  },
  returns: v.union(modelPricingDoc, v.null()),
  handler: (ctx, args) => findPricing(ctx, args),
});

export const getBatchInternal = internalQuery({
  args: { keys: v.array(pricingKeyValidator) },
  returns: v.array(modelPricingDoc),
  handler: async (ctx, { keys }) => {
    const rows = await Promise.all(keys.map((key) => findPricing(ctx, key)));
    return rows.filter((row) => row !== null);
  },
});

export const upsert = mutation({
  args: pricingUpsertArgs,
  returns: v.id('modelPricing'),
  handler: async (ctx, args) => {
    await requireAdmin(ctx);

    const { id, syncKv } = await writeModelPricing(ctx, args);
    if (syncKv) {
      await ctx.scheduler.runAfter(0, internal.billing.pricingSync.syncToKV, {
        provider: args.provider,
        model: args.model,
      });
    }
    return id;
  },
});

export const upsertInternal = internalMutation({
  args: pricingUpsertArgs,
  returns: v.union(v.id('modelPricing'), v.null()),
  handler: async (ctx, args) => {
    const { id, written } = await writeModelPricing(ctx, args, true);
    return written ? id : null;
  },
});

const kvSyncRecordValidator = v.object({
  ...pricingKeyValidator.fields,
  written: v.union(
    v.object({
      id: v.id('modelPricing'),
      updatedAt: v.number(),
      generation: v.number(),
    }),
    v.null(),
  ),
});

export const reconcileKvSyncInternal = internalMutation({
  args: {
    records: v.array(kvSyncRecordValidator),
    succeeded: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, { records, succeeded }) => {
    const latest = await Promise.all(
      records.map(({ provider, model }) => findPricing(ctx, { provider, model })),
    );

    const seen = new Set<string>();
    const writesToRepair: PricingKey[] = [];
    const deletesToSchedule: PricingKey[] = [];
    const patches: Promise<void>[] = [];

    for (const [index, { provider, model, written }] of records.entries()) {
      const keyId = `${provider}\0${model}`;
      if (seen.has(keyId)) continue;
      seen.add(keyId);

      const current = latest[index] ?? null;
      const matches =
        written === null
          ? current === null
          : current !== null &&
            current._id === written.id &&
            current.updatedAt === written.updatedAt;

      if (matches) {
        if (
          succeeded &&
          current &&
          written?.generation === (current.kvPublicationGeneration ?? 0) &&
          current.kvPublishedUpdatedAt !== current.updatedAt
        ) {
          patches.push(ctx.db.patch(current._id, { kvPublishedUpdatedAt: current.updatedAt }));
        }
        continue;
      }

      if (current) {
        // An out-of-order write or late delete may have overwritten a newer confirmed version in KV.
        // A matching PUT may already have landed while its confirmation is still in flight.
        patches.push(
          ctx.db.patch(current._id, {
            kvPublishedUpdatedAt: undefined,
            kvPublicationGeneration: (current.kvPublicationGeneration ?? 0) + 1,
          }),
        );
        writesToRepair.push({ provider, model });
      } else {
        deletesToSchedule.push({ provider, model });
      }
    }

    await Promise.all(patches);

    // Absent rows always use guarded single deletes; never schedule bulk deletes.
    await Promise.all(
      deletesToSchedule.map((key) =>
        ctx.scheduler.runAfter(0, internal.billing.pricingSync.deleteFromKV, key),
      ),
    );

    if (writesToRepair.length === 1) {
      await ctx.scheduler.runAfter(0, internal.billing.pricingSync.syncToKV, writesToRepair[0]!);
    } else if (writesToRepair.length > 1) {
      await ctx.scheduler.runAfter(0, internal.billing.pricingSync.syncBatchToKV, {
        keys: writesToRepair,
      });
    }

    return null;
  },
});

export const upsertBatchInternal = internalMutation({
  args: { prices: v.array(pricingUpsertValidator) },
  returns: v.number(),
  handler: async (ctx, { prices }) => {
    const results = await Promise.all(prices.map((price) => writeModelPricing(ctx, price, true)));
    const changedCount = results.filter((result) => result.written).length;
    const toSync = prices.flatMap(({ provider, model }, index) =>
      results[index]?.syncKv ? [{ provider, model }] : [],
    );

    // Schedule writes in the same transaction so unchanged imports cannot strand a committed price.
    for (let i = 0; i < toSync.length; i += KV_BATCH_SIZE) {
      await ctx.scheduler.runAfter(0, internal.billing.pricingSync.syncBatchToKV, {
        keys: toSync.slice(i, i + KV_BATCH_SIZE),
      });
    }
    return changedCount;
  },
});

export const remove = mutation({
  args: {
    id: v.id('modelPricing'),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireAdmin(ctx);

    const pricing = await ctx.db.get(args.id);
    if (!pricing) {
      throw new Error('Pricing not found');
    }

    await ctx.db.delete(args.id);
    await ctx.scheduler.runAfter(0, internal.billing.pricingSync.deleteFromKV, {
      provider: pricing.provider,
      model: pricing.model,
    });
  },
});

export const syncAllToKV = action({
  args: {},
  returns: v.object({ synced: v.number(), pending: v.number() }),
  handler: async (ctx): Promise<{ synced: number; pending: number }> => {
    await requireAdminAction(ctx);

    let cursor: string | null = null;
    let synced = 0;
    let pending = 0;
    while (true) {
      const page: { keys: PricingKey[]; continueCursor: string; isDone: boolean } =
        await ctx.runQuery(internal.billing.modelPricing.getKeyPage, { cursor });
      if (page.keys.length) {
        const result: { synced: number; pending: number } = await ctx.runAction(
          internal.billing.pricingSync.syncBatchToKV,
          { keys: page.keys },
        );
        synced += result.synced;
        pending += result.pending;
      }
      if (page.isDone) break;
      cursor = page.continueCursor;
    }

    return { synced, pending };
  },
});

export const getKeyPage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: v.object({
    keys: v.array(pricingKeyValidator),
    continueCursor: v.string(),
    isDone: v.boolean(),
  }),
  handler: async (ctx, { cursor }) => {
    const { page, continueCursor, isDone } = await ctx.db
      .query('modelPricing')
      .paginate({ cursor, numItems: KV_BATCH_SIZE });
    return {
      keys: page.map(({ provider, model }) => ({ provider, model })),
      continueCursor,
      isDone,
    };
  },
});

export const listAll = internalQuery({
  returns: v.array(modelPricingDoc),
  handler: async (ctx) => {
    return ctx.db.query('modelPricing').collect();
  },
});

interface OpenRouterModelsResponse {
  data: OpenRouterModel[];
}

export async function fetchOpenRouterModels() {
  const response = await fetch(OPENROUTER_MODELS_URL, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    throw new Error(`OpenRouter API error: ${response.status}`);
  }
  const data: OpenRouterModelsResponse = await response.json();
  return data.data;
}

// Keep each import mutation within its database read budget and exclude unpublishable KV keys.
async function importPricingBatches(ctx: ActionCtx, prices: ModelPricingWrite[]): Promise<number> {
  const encoder = new TextEncoder();
  const publishable = prices.filter(
    ({ provider, model }) => encoder.encode(pricingKvKey(provider, model)).length <= 512,
  );
  let imported = 0;
  for (let i = 0; i < publishable.length; i += KV_BATCH_SIZE) {
    imported += await ctx.runMutation(internal.billing.modelPricing.upsertBatchInternal, {
      prices: publishable.slice(i, i + KV_BATCH_SIZE),
    });
  }
  return imported;
}

export const importFromOpenRouterInternal = internalAction({
  args: {},
  returns: v.object({ imported: v.number() }),
  handler: async (ctx) => {
    const index = indexOpenRouterModels(await fetchOpenRouterModels());
    const prices = Array.from(index, ([model, resolved]): ModelPricingWrite => ({
      provider: 'openrouter',
      model,
      ...convertOpenRouterModelRates(resolved),
      source: 'openrouter',
    }));
    const imported = await importPricingBatches(ctx, prices);
    return { imported };
  },
});

export const importFromOpenRouter = action({
  args: {},
  returns: v.object({ imported: v.number() }),
  handler: async (ctx) => {
    await requireAdminAction(ctx);
    return ctx.runAction(internal.billing.modelPricing.importFromOpenRouterInternal, {});
  },
});

export const syncDefaults = action({
  args: {},
  returns: v.object({ synced: v.number() }),
  handler: async (ctx) => {
    await requireAdminAction(ctx);

    const prices = DEFAULT_PRICING.map((price): ModelPricingWrite => ({
      provider: price.provider,
      model: price.model,
      promptCostPerMillion: price.promptCostPerMillion,
      completionCostPerMillion: price.completionCostPerMillion,
      cacheReadCostPerMillion: price.cacheReadCostPerMillion,
      cacheWriteCostPerMillion: price.cacheWriteCostPerMillion,
      cacheWrite1hCostPerMillion: price.cacheWrite1hCostPerMillion,
      source: 'default',
    }));
    const synced = await ctx.runMutation(internal.billing.modelPricing.upsertBatchInternal, {
      prices,
    });

    return { synced };
  },
});

// --- models.dev import -------------------------------------------------------------------------
//
// models.dev is the upstream catalog (https://models.dev/api.json). Top-level keys are provider IDs;
// most are gateways re-listing the same models, so we pin ONLY the first parties that carry true
// economics. Prices are published as dollars per million tokens — our catalog stores microdollars.

const MODELS_DEV_API_URL = 'https://models.dev/api.json';

// Bound the fetch so a hung models.dev never wedges the daily cron action.
const MODELS_DEV_FETCH_TIMEOUT_MS = 15_000;

/** models.dev re-lists ~25 gateway providers; pin only the first parties (ADR + ROADMAP watch-item). */
export const MODELS_DEV_FIRST_PARTY_PROVIDERS = ['anthropic', 'openai', 'google', 'meta'] as const;

interface ModelsDevTierCost {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
  tier: { type: string; size: number };
}

interface ModelsDevCost {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
  tiers?: ModelsDevTierCost[];
}

interface ModelsDevModel {
  cost?: ModelsDevCost;
}

interface ConvertedTier {
  thresholdTokens: number;
  promptCostPerMillion: number;
  completionCostPerMillion: number;
  cacheReadCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
}

interface ConvertedPricing {
  promptCostPerMillion: number;
  completionCostPerMillion: number;
  cacheReadCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
  contextTier?: ConvertedTier;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * models.dev publishes dollars per million tokens; our catalog stores microdollars per million.
 * Returns null for a non-finite, negative, or overflowing rate so untrusted JSON can't corrupt a
 * pricing row (and every downstream cost) with NaN/Infinity/negative microdollars.
 */
function dollarsToMicrodollars(dollarsPerMillion: unknown): number | null {
  if (
    typeof dollarsPerMillion !== 'number' ||
    !Number.isFinite(dollarsPerMillion) ||
    dollarsPerMillion < 0
  ) {
    return null;
  }
  const microdollars = Math.round(dollarsPerMillion * 1_000_000);
  return Number.isSafeInteger(microdollars) ? microdollars : null;
}

/** Optional rate: a present-but-invalid value is dropped (undefined), an absent one stays absent. */
function optionalMicrodollars(dollarsPerMillion: unknown): number | undefined {
  if (dollarsPerMillion === undefined) return undefined;
  return dollarsToMicrodollars(dollarsPerMillion) ?? undefined;
}

function validContextThreshold(size: unknown): number | null {
  return typeof size === 'number' && Number.isSafeInteger(size) && size > 0 ? size : null;
}

/**
 * Converts one models.dev model entry to our microdollar pricing record, mapping a
 * `tier.type === 'context'` rate set (e.g. `gpt-5.5` above 272k tokens) onto `contextTier`. Returns
 * null for entries without a `cost` block (e.g. the openai image models) or with an invalid required
 * `input`/`output` rate, so the caller skips them rather than storing a misleading or corrupt rate.
 * Exported for the headless conversion unit test.
 */
export function convertModelsDevModel(model: ModelsDevModel): ConvertedPricing | null {
  const cost = isRecord(model) ? model.cost : undefined;
  if (!isRecord(cost)) return null;

  const promptCostPerMillion = dollarsToMicrodollars(cost.input);
  const completionCostPerMillion = dollarsToMicrodollars(cost.output);
  if (promptCostPerMillion === null || completionCostPerMillion === null) return null;

  const contextTierCost = Array.isArray(cost.tiers)
    ? cost.tiers.find(
        (t): t is ModelsDevTierCost => isRecord(t) && isRecord(t.tier) && t.tier.type === 'context',
      )
    : undefined;
  const tierThreshold = contextTierCost ? validContextThreshold(contextTierCost.tier.size) : null;
  const tierPrompt = contextTierCost ? dollarsToMicrodollars(contextTierCost.input) : null;
  const tierCompletion = contextTierCost ? dollarsToMicrodollars(contextTierCost.output) : null;
  // Drop a context tier whose threshold or required rates are invalid rather than store a corrupt tier.
  const contextTier: ConvertedTier | undefined =
    contextTierCost && tierThreshold !== null && tierPrompt !== null && tierCompletion !== null
      ? {
          thresholdTokens: tierThreshold,
          promptCostPerMillion: tierPrompt,
          completionCostPerMillion: tierCompletion,
          cacheReadCostPerMillion: optionalMicrodollars(contextTierCost.cache_read),
          cacheWriteCostPerMillion: optionalMicrodollars(contextTierCost.cache_write),
        }
      : undefined;

  return {
    promptCostPerMillion,
    completionCostPerMillion,
    cacheReadCostPerMillion: optionalMicrodollars(cost.cache_read),
    cacheWriteCostPerMillion: optionalMicrodollars(cost.cache_write),
    contextTier,
  };
}

/**
 * Daily-cron import: refresh first-party `anthropic`/`openai`/`google`/`meta` pricing from
 * models.dev. Each model is stored verbatim by its models.dev key (which publishes both dated and
 * undated family keys, so `getPricing`'s exact-then-date-stripped lookup resolves either form),
 * then pushed to the worker-facing KV catalog so the proxy and agent consumers price against the
 * fresh rate. A KV-sync failure surfaces as the 2f priced-coverage% alert, never silent staleness.
 * `codex-auto-review` and the Cursor house models are intentionally NOT aliased here — they carry
 * no first-party rate and resolve null (counted in the coverage denominator), per the ADR.
 */
export const importFromModelsDevInternal = internalAction({
  args: {},
  returns: v.object({ imported: v.number(), skipped: v.number() }),
  handler: async (ctx) => {
    const response = await fetch(MODELS_DEV_API_URL, {
      signal: AbortSignal.timeout(MODELS_DEV_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`models.dev API error: ${response.status}`);
    }

    const data: unknown = await response.json();
    if (!isRecord(data)) {
      throw new Error('models.dev API returned invalid payload');
    }
    const prices: ModelPricingWrite[] = [];
    let skipped = 0;

    for (const provider of MODELS_DEV_FIRST_PARTY_PROVIDERS) {
      const providerEntry = data[provider];
      const models = isRecord(providerEntry) ? providerEntry.models : undefined;
      if (!isRecord(models)) continue;

      for (const [model, entry] of Object.entries(models)) {
        try {
          const converted = convertModelsDevModel(entry as ModelsDevModel);
          if (!converted) {
            skipped++;
            continue;
          }

          const candidate: ModelPricingWrite = {
            provider,
            model,
            ...converted,
            source: 'models.dev',
          };
          parseModelPricing({ ...candidate, updatedAt: 0 });
          prices.push(candidate);
        } catch {
          // A malformed upstream entry must not roll back valid models in the batch.
          skipped++;
        }
      }
    }

    const imported = await importPricingBatches(ctx, prices);
    return { imported, skipped: skipped + prices.length - imported };
  },
});
