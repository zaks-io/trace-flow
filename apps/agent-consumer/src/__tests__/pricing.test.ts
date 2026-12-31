import { describe, it, expect, vi } from 'vitest';
import {
  buildOpenRouterCatalog,
  microdollarsToDollars,
  OPENROUTER_CATALOG_KEY,
  type ModelPricing,
} from '@trace-flow/pricing';
import { PriceCache, priceMessage } from '../pricing';
import { makeKv } from './harness';
import { messageFact } from './factories';

const PRICING: ModelPricing = {
  promptCostPerMillion: 3,
  completionCostPerMillion: 15,
  updatedAt: 0,
  source: 'manual',
};

// gpt-5.5-style: rates double once the input context reaches 200k tokens. Rates are scaled so the
// `round(tokens * rate / 1e6)` microdollar math lands on exact integers, not a fixture's real price.
const TIERED: ModelPricing = {
  promptCostPerMillion: 100,
  completionCostPerMillion: 1000,
  contextTier: {
    thresholdTokens: 200_000,
    promptCostPerMillion: 200,
    completionCostPerMillion: 2000,
  },
  updatedAt: 0,
  source: 'manual',
};

// $1/M output so per-component microdollar rounding never hides a reasoning double charge.
const OUTPUT_ONLY: ModelPricing = {
  promptCostPerMillion: 0,
  completionCostPerMillion: 1_000_000,
  updatedAt: 0,
  source: 'manual',
};

describe('priceMessage', () => {
  it('prices a claude message via the anthropic catalog', async () => {
    const { kv } = makeKv({ 'pricing:anthropic:claude-opus-4-7': PRICING });
    const cost = await priceMessage(
      messageFact({ input_tokens: 1_000_000 }),
      'claude',
      new PriceCache(kv),
    );
    // 1M uncached input × $3/M = 3 microdollars.
    expect(cost).toBe(microdollarsToDollars(3));
  });

  it('returns null when token coverage is missing, before any KV read', async () => {
    const { kv, get } = makeKv({ 'pricing:anthropic:claude-opus-4-7': PRICING });
    const cost = await priceMessage(
      messageFact({ token_coverage: 'missing', input_tokens: 1_000_000 }),
      'claude',
      new PriceCache(kv),
    );
    expect(cost).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it('returns null when the model has no catalog rate', async () => {
    const { kv } = makeKv({});
    const cost = await priceMessage(
      messageFact({ model: 'mystery-model', input_tokens: 1_000_000 }),
      'claude',
      new PriceCache(kv),
    );
    expect(cost).toBeNull();
  });

  it('routes codex to the openai provider', async () => {
    const { kv, get } = makeKv({ 'pricing:openai:gpt-5.5-codex': PRICING });
    const cost = await priceMessage(
      messageFact({ model: 'gpt-5.5-codex', input_tokens: 1_000_000 }),
      'codex',
      new PriceCache(kv),
    );
    expect(get).toHaveBeenCalledWith('pricing:openai:gpt-5.5-codex', 'json');
    expect(cost).toBe(microdollarsToDollars(3));
  });

  it('prices antigravity effort-suffixed models via the google catalog', async () => {
    const { kv } = makeKv({
      'pricing:google:gemini-4-neon': {
        promptCostPerMillion: 3_000_000,
        completionCostPerMillion: 15_000_000,
        cacheReadCostPerMillion: 150_000,
        updatedAt: 0,
        source: 'models.dev',
      },
    });
    const cost = await priceMessage(
      messageFact({
        model: 'gemini-4-neon-xhigh',
        input_tokens: 100_000,
        cache_read_tokens: 200_000,
        output_tokens: 10_000,
      }),
      'antigravity',
      new PriceCache(kv),
    );
    // 100k*$3/M = $0.30 + 200k*$0.15/M = $0.03 + 10k*$15/M = $0.15 => $0.48
    expect(cost).toBe(0.48);
  });

  it('prices muse models via the meta catalog including muse-wonder-full-1.0 fallback', async () => {
    const { kv } = makeKv({
      'pricing:meta:muse-wonder-1.0': {
        promptCostPerMillion: 4_000_000,
        completionCostPerMillion: 20_000_000,
        cacheReadCostPerMillion: 200_000,
        updatedAt: 0,
        source: 'models.dev',
      },
    });
    const cost = await priceMessage(
      messageFact({
        model: 'muse-wonder-full-1.0',
        input_tokens: 100_000,
        cache_read_tokens: 500_000,
        output_tokens: 10_000,
        reasoning_tokens: 4_000,
      }),
      'muse',
      new PriceCache(kv),
    );
    // 100k*$4/M = $0.40 + 500k*$0.20/M = $0.10 + 10k*$20/M = $0.20 (reasoning counted once) => $0.70
    expect(cost).toBe(0.7);
  });

  it('sums uncached, cache-read, and cache-creation tokens into promptTokens to cross a context tier', async () => {
    const { kv } = makeKv({ 'pricing:openai:gpt-5.5': TIERED });
    const cost = await priceMessage(
      messageFact({
        model: 'gpt-5.5',
        input_tokens: 100_000,
        cache_read_tokens: 60_000,
        cache_creation_tokens: 40_000,
      }),
      'codex',
      new PriceCache(kv),
    );
    // Combined 200k input crosses the 200k tier (doubling 100/M → 200/M): 200k × 200/M = 40 microdollars.
    expect(cost).toBe(microdollarsToDollars(40));
  });

  it('prices codex reasoning once because output_tokens already includes it', async () => {
    const { kv } = makeKv({ 'pricing:openai:gpt-5.5': OUTPUT_ONLY });
    const cost = await priceMessage(
      messageFact({ model: 'gpt-5.5', output_tokens: 1000, reasoning_tokens: 300 }),
      'codex',
      new PriceCache(kv),
    );
    // 700 non-reasoning + 300 reasoning at $1/M = 1000 microdollars, not 1300.
    expect(cost).toBe(microdollarsToDollars(1000));
  });
});

describe('models without their own price record', () => {
  const catalog = buildOpenRouterCatalog(
    [
      {
        id: 'openai/gpt-7',
        pricing: {
          prompt: '0.000005',
          completion: '0.00003',
          overrides: [{ min_prompt_tokens: 272_000, prompt: '0.00001', completion: '0.000045' }],
        },
      },
      { id: 'anthropic/claude-opus-6.1', pricing: { prompt: '0.000004', completion: '0.00002' } },
      { id: 'google/gemini-5-flash', pricing: { prompt: '0.00000075', completion: '0.000003' } },
    ],
    123,
  );
  const price = (
    model: string,
    source: 'claude' | 'codex' | 'antigravity',
    input_tokens = 100_000,
    entries: Record<string, ModelPricing> = {},
  ) => {
    const get = vi.fn(async (key: string) =>
      key === OPENROUTER_CATALOG_KEY ? catalog : (entries[key] ?? null),
    );
    const cache = new PriceCache({ get } as unknown as KVNamespace);
    return priceMessage(messageFact({ model, input_tokens }), source, cache);
  };

  it('prices a new Codex model from the OpenRouter catalog', async () => {
    expect(await price('gpt-7', 'codex')).toBe(0.5);
  });

  it('charges the long-context rate above the threshold', async () => {
    expect(await price('gpt-7', 'codex', 300_000)).toBe(3);
  });

  it('prices a new Claude model listed under a dotted version', async () => {
    expect(await price('claude-opus-6-1', 'claude')).toBe(0.4);
    expect(await price('claude-opus-6-1-20270105', 'antigravity')).toBe(0.4);
  });

  it('prefers the first-party record once models.dev lists the model', async () => {
    const firstParty = { ...PRICING, promptCostPerMillion: 6_000_000 };
    expect(await price('gpt-7', 'codex', 100_000, { 'pricing:openai:gpt-7': firstParty })).toBe(
      0.6,
    );
  });

  it('leaves a new Gemini model unpriced, because OpenRouter discounts Gemini', async () => {
    expect(await price('gemini-5-flash', 'antigravity')).toBeNull();
  });

  it('fails the delivery when the catalog cannot be read, so a retry can price it', async () => {
    const get = vi.fn(async (key: string) => {
      if (key === OPENROUTER_CATALOG_KEY) throw new Error('KV unavailable');
      return null;
    });
    const cache = new PriceCache({ get } as unknown as KVNamespace);
    await expect(priceMessage(messageFact({ model: 'gpt-7' }), 'codex', cache)).rejects.toThrow(
      'KV unavailable',
    );
  });
});

describe('PriceCache', () => {
  it('reads the catalog once per distinct (provider, model)', async () => {
    const { kv, get } = makeKv({ 'pricing:anthropic:claude-opus-4-7': PRICING });
    const cache = new PriceCache(kv);

    await cache.resolve('anthropic', 'claude-opus-4-7');
    await cache.resolve('anthropic', 'claude-opus-4-7');

    expect(get).toHaveBeenCalledTimes(1);
  });

  it('caches a null resolution so unpriced models are not re-fetched', async () => {
    const { kv, get } = makeKv({});
    const cache = new PriceCache(kv);

    expect(await cache.resolve('anthropic', 'mystery-model')).toBeNull();
    expect(await cache.resolve('anthropic', 'mystery-model')).toBeNull();
    expect(get).toHaveBeenCalledTimes(2);

    // Another unknown model reads its own record, then shares the catalog already in hand.
    expect(await cache.resolve('anthropic', 'other-model')).toBeNull();
    expect(get).toHaveBeenCalledTimes(3);
    expect(get.mock.calls.filter(([key]) => key === OPENROUTER_CATALOG_KEY)).toHaveLength(1);
  });

  it('keeps distinct models in separate cache slots', async () => {
    const { kv, get } = makeKv({ 'pricing:anthropic:claude-opus-4-7': PRICING });
    const cache = new PriceCache(kv);

    expect(await cache.resolve('anthropic', 'claude-opus-4-7')).toEqual(PRICING);
    expect(await cache.resolve('anthropic', 'claude-haiku-4-5')).toBeNull();

    expect(get).toHaveBeenCalledWith('pricing:anthropic:claude-haiku-4-5', 'json');
  });
});
