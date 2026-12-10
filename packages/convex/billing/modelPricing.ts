import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type ActionCtx,
  type MutationCtx,
} from '../_generated/server';
import {
  convertOpenRouterModelRates,
  indexOpenRouterModels,
  OPENROUTER_MODELS_URL,
  parseModelPricing,
  type OpenRouterModel,
} from '@trace-flow/pricing';
import { v, type Infer } from 'convex/values';
import { requireAuthenticated } from '../auth/auth';
import { requireAdmin, requireEnabledUser } from '../auth/users';
import { internal } from '../_generated/api';
import { DEFAULT_PRICING } from './defaultPricing';
import { modelPricingDoc, pricingUpsertArgs } from './pricingSchema';

async function requireAdminAction(ctx: ActionCtx) {
  await requireAuthenticated(ctx);
  const isAdmin = await ctx.runQuery(internal.auth.users.isAdminInternal);
  if (!isAdmin) throw new Error('Admin access required');
}

type ModelPricingWrite = Omit<Infer<typeof modelPricingDoc>, '_id' | '_creationTime' | 'updatedAt'>;

async function writeModelPricing(
  ctx: MutationCtx,
  args: ModelPricingWrite,
  preserveManual = false,
) {
  const existing = await ctx.db
    .query('modelPricing')
    .withIndex('by_provider_model', (q) => q.eq('provider', args.provider).eq('model', args.model))
    .first();

  if (preserveManual && existing?.source === 'manual' && args.source !== 'manual')
    return { id: existing._id, written: false };
  const { provider, model, ...rates } = args;
  const data = {
    provider,
    model,
    ...parseModelPricing({
      ...rates,
      serviceTiers: args.serviceTiers ?? existing?.serviceTiers,
      updatedAt: Date.now(),
    }),
  };

  if (existing) {
    await ctx.db.replace(existing._id, data);
    return { id: existing._id, written: true };
  }

  return { id: await ctx.db.insert('modelPricing', data), written: true };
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
  handler: async (ctx, args) => {
    return ctx.db
      .query('modelPricing')
      .withIndex('by_provider_model', (q) =>
        q.eq('provider', args.provider).eq('model', args.model),
      )
      .first();
  },
});

export const upsert = mutation({
  args: pricingUpsertArgs,
  returns: v.id('modelPricing'),
  handler: async (ctx, args) => {
    await requireAdmin(ctx);

    const { id } = await writeModelPricing(ctx, args);
    await ctx.scheduler.runAfter(0, internal.billing.pricingSync.syncToKV, {
      provider: args.provider,
      model: args.model,
    });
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
  returns: v.object({ synced: v.number() }),
  handler: async (ctx) => {
    await requireAdminAction(ctx);

    const allPricing = await ctx.runQuery(internal.billing.modelPricing.listAll);
    let synced = 0;

    for (const pricing of allPricing) {
      await ctx.runAction(internal.billing.pricingSync.syncToKV, {
        provider: pricing.provider,
        model: pricing.model,
      });
      synced++;
    }

    return { synced };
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

async function importOpenRouterModel(ctx: ActionCtx, model: string, orModel: OpenRouterModel) {
  return ctx.runMutation(internal.billing.modelPricing.upsertInternal, {
    provider: 'openrouter',
    model,
    ...convertOpenRouterModelRates(orModel),
    source: 'openrouter',
  });
}

export const importFromOpenRouterInternal = internalAction({
  args: {},
  returns: v.object({ imported: v.number() }),
  handler: async (ctx) => {
    const catalog = await fetchOpenRouterModels();
    const index = indexOpenRouterModels(catalog);
    let imported = 0;

    for (const [model, resolved] of index) {
      if (!(await importOpenRouterModel(ctx, model, resolved))) continue;
      await ctx.scheduler.runAfter(0, internal.billing.pricingSync.syncToKV, {
        provider: 'openrouter',
        model,
      });
      imported++;
    }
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

    let synced = 0;
    for (const pricing of DEFAULT_PRICING) {
      const written = await ctx.runMutation(internal.billing.modelPricing.upsertInternal, {
        provider: pricing.provider,
        model: pricing.model,
        promptCostPerMillion: pricing.promptCostPerMillion,
        completionCostPerMillion: pricing.completionCostPerMillion,
        cacheReadCostPerMillion: pricing.cacheReadCostPerMillion,
        cacheWriteCostPerMillion: pricing.cacheWriteCostPerMillion,
        cacheWrite1hCostPerMillion: pricing.cacheWrite1hCostPerMillion,
        source: 'default',
      });
      if (written) synced++;
    }

    // Sync all pricing to KV (including any existing entries)
    const allPricing = await ctx.runQuery(internal.billing.modelPricing.listAll);
    for (const p of allPricing) {
      await ctx.runAction(internal.billing.pricingSync.syncToKV, {
        provider: p.provider,
        model: p.model,
      });
    }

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

interface ModelsDevProvider {
  models?: Record<string, ModelsDevModel>;
}

type ModelsDevApi = Record<string, ModelsDevProvider>;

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

/**
 * models.dev publishes dollars per million tokens; our catalog stores microdollars per million.
 * Returns null for a non-finite or negative rate so untrusted JSON can't corrupt a pricing row (and
 * every downstream cost) with NaN/Infinity/negative microdollars.
 */
function dollarsToMicrodollars(dollarsPerMillion: number): number | null {
  if (!Number.isFinite(dollarsPerMillion) || dollarsPerMillion < 0) return null;
  return Math.round(dollarsPerMillion * 1_000_000);
}

/** Optional rate: a present-but-invalid value is dropped (undefined), an absent one stays absent. */
function optionalMicrodollars(dollarsPerMillion: number | undefined): number | undefined {
  if (dollarsPerMillion === undefined) return undefined;
  return dollarsToMicrodollars(dollarsPerMillion) ?? undefined;
}

/**
 * Converts one models.dev model entry to our microdollar pricing record, mapping a
 * `tier.type === 'context'` rate set (e.g. `gpt-5.5` above 272k tokens) onto `contextTier`. Returns
 * null for entries without a `cost` block (e.g. the openai image models) or with an invalid required
 * `input`/`output` rate, so the caller skips them rather than storing a misleading or corrupt rate.
 * Exported for the headless conversion unit test.
 */
export function convertModelsDevModel(model: ModelsDevModel): ConvertedPricing | null {
  const cost = model.cost;
  if (!cost) return null;

  const promptCostPerMillion = dollarsToMicrodollars(cost.input);
  const completionCostPerMillion = dollarsToMicrodollars(cost.output);
  if (promptCostPerMillion === null || completionCostPerMillion === null) return null;

  const contextTierCost = cost.tiers?.find((t) => t.tier.type === 'context');
  const tierPrompt = contextTierCost ? dollarsToMicrodollars(contextTierCost.input) : null;
  const tierCompletion = contextTierCost ? dollarsToMicrodollars(contextTierCost.output) : null;
  // Drop a context tier whose required rates are invalid rather than store a corrupt threshold rate.
  const contextTier: ConvertedTier | undefined =
    contextTierCost && tierPrompt !== null && tierCompletion !== null
      ? {
          thresholdTokens: contextTierCost.tier.size,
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

    const data: ModelsDevApi = await response.json();
    let imported = 0;
    let skipped = 0;

    for (const provider of MODELS_DEV_FIRST_PARTY_PROVIDERS) {
      const models = data[provider]?.models;
      if (!models) continue;

      for (const [model, entry] of Object.entries(models)) {
        const converted = convertModelsDevModel(entry);
        if (!converted) {
          skipped++;
          continue;
        }

        const written = await ctx.runMutation(internal.billing.modelPricing.upsertInternal, {
          provider,
          model,
          promptCostPerMillion: converted.promptCostPerMillion,
          completionCostPerMillion: converted.completionCostPerMillion,
          cacheReadCostPerMillion: converted.cacheReadCostPerMillion,
          cacheWriteCostPerMillion: converted.cacheWriteCostPerMillion,
          contextTier: converted.contextTier,
          source: 'models.dev',
        });
        if (!written) {
          skipped++;
          continue;
        }
        await ctx.scheduler.runAfter(0, internal.billing.pricingSync.syncToKV, { provider, model });
        imported++;
      }
    }

    return { imported, skipped };
  },
});
