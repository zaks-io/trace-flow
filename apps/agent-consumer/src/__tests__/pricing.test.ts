import { describe, it, expect } from 'vitest';
import { microdollarsToDollars, type ModelPricing } from '@trace-flow/pricing';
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

  it('prices muse sessions running third-party models against their first-party catalog after muse overrides', async () => {
    const { kv } = makeKv({
      'pricing:anthropic:claude-opus-4-7': PRICING,
      'pricing:openai:gpt-5.5': PRICING,
    });
    const cache = new PriceCache(kv);

    expect(
      await priceMessage(
        messageFact({ model: 'claude-opus-4-7', input_tokens: 1_000_000 }),
        'muse',
        cache,
      ),
    ).toBe(microdollarsToDollars(3));

    expect(
      await priceMessage(messageFact({ model: 'gpt-5.5', input_tokens: 1_000_000 }), 'muse', cache),
    ).toBe(microdollarsToDollars(3));

    // Exact muse override still beats the inferred anthropic catalog entry.
    const override: ModelPricing = { ...PRICING, promptCostPerMillion: 9 };
    const { kv: overrideKv } = makeKv({
      'pricing:muse:claude-opus-4-7': override,
      'pricing:anthropic:claude-opus-4-7': PRICING,
    });
    expect(
      await priceMessage(
        messageFact({ model: 'claude-opus-4-7', input_tokens: 1_000_000 }),
        'muse',
        new PriceCache(overrideKv),
      ),
    ).toBe(microdollarsToDollars(9));
  });

  it('prices cursor as null until its house models are normalized (2d)', async () => {
    const { kv } = makeKv({ 'pricing:anthropic:claude-opus-4-7': PRICING });
    const cost = await priceMessage(
      messageFact({ input_tokens: 1_000_000 }),
      'cursor',
      new PriceCache(kv),
    );
    expect(cost).toBeNull();
  });

  it('applies the base rate below the context-tier threshold', async () => {
    const { kv } = makeKv({ 'pricing:openai:gpt-5.5': TIERED });
    const cost = await priceMessage(
      messageFact({ model: 'gpt-5.5', input_tokens: 100_000 }),
      'codex',
      new PriceCache(kv),
    );
    // 100k × 100/M = 10 microdollars (base rate; context below the 200k threshold).
    expect(cost).toBe(microdollarsToDollars(10));
  });

  it('applies the tier rate at the context-tier threshold', async () => {
    const { kv } = makeKv({ 'pricing:openai:gpt-5.5': TIERED });
    const cost = await priceMessage(
      messageFact({ model: 'gpt-5.5', input_tokens: 200_000 }),
      'codex',
      new PriceCache(kv),
    );
    // 200k × 200/M = 40 microdollars (tier rate kicks in at the 200k threshold).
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

  it.each([
    ['claude', 'pricing:anthropic:claude-opus-4-7'],
    ['cursor', 'pricing:cursor:claude-opus-4-7'],
  ] as const)('prices %s output without reasoning unchanged', async (source, catalogKey) => {
    const { kv } = makeKv({ [catalogKey]: OUTPUT_ONLY });
    const cost = await priceMessage(
      messageFact({ output_tokens: 1000 }),
      source,
      new PriceCache(kv),
    );
    expect(cost).toBe(microdollarsToDollars(1000));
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

    expect(get).toHaveBeenCalledTimes(1);
  });

  it('keeps distinct models in separate cache slots', async () => {
    const { kv, get } = makeKv({ 'pricing:anthropic:claude-opus-4-7': PRICING });
    const cache = new PriceCache(kv);

    await cache.resolve('anthropic', 'claude-opus-4-7');
    await cache.resolve('anthropic', 'claude-haiku-4-5');

    expect(get).toHaveBeenCalledTimes(2);
  });
});
