import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { agentSourceMaker, explicitProviderId, modelMaker, providerColor } from '../modelMaker';

const examples = [
  'anthropic/claude-opus-4',
  'openrouter/openai/gpt-5',
  'o3',
  'o4-mini',
  'chatgpt-4o-latest',
  'codex-mini',
  'Gemini-3',
  'muse-wonder-full-1.0',
  'llama-3.3-70b',
  'grok-4',
  'composer-1',
  'cursor-small',
  'deepseek-v3',
  'kimi-k2',
  'glm-5',
  'qwen3',
  'mistral-large',
  'devstral',
  'codestral',
  'o0',
  'custom-gpt',
  'unknown',
];

describe('model maker identity', () => {
  it('agrees with every branch of the recap provider pipe, including the fallback', () => {
    const sql = readFileSync(
      new URL('../../../../../../pipes/agent_recap_providers.pipe', import.meta.url),
      'utf8',
    );
    const conditions = sql.split('multiIf(')[1].split("''")[0].trim().split(/\n/);
    const branches = conditions.map((line) => {
      const match = line.trim().match(/^(startsWith|match)\(model_name, '([^']+)'\), '(\w+)',$/);
      if (!match) throw new Error('Unrecognized maker condition: ' + line);
      const [, op, pattern, maker] = match;
      const accepts = (name: string) =>
        op === 'startsWith' ? name.startsWith(pattern) : new RegExp(pattern).test(name);
      return { accepts, maker };
    });
    const covered = new Set();
    for (const model of examples) {
      const name = model.replace(/^.*\//, '').toLowerCase();
      const branch = branches.find((b) => b.accepts(name));
      covered.add(branch);
      expect(modelMaker(model), model).toBe(branch?.maker ?? null);
    }
    expect(covered).toEqual(new Set([...branches, undefined]));
  });

  it('distinguishes routers from the maker of a routed model', () => {
    expect(explicitProviderId('OpenRouter')).toBe('openrouter');
    expect(explicitProviderId('Groq')).toBe('groq');
    expect(modelMaker('openai/gpt-5', 'openrouter')).toBe('openai');
    expect(modelMaker('anthropic/claude-opus-4', 'groq')).toBe('anthropic');
    expect(modelMaker('private', 'Google')).toBe('google');
    expect(modelMaker('private', 'openrouter')).toBeNull();
    expect(modelMaker('private', 'Groq')).toBeNull();
    expect(modelMaker('microsoft/phi-4', 'openrouter')).toBeNull();
    expect(modelMaker('openrouter/other-model', 'openrouter')).toBeNull();
    expect(modelMaker('unrecognized', 'constructor')).toBeNull();
    expect(agentSourceMaker('unknown')).toBeNull();
    expect(providerColor(explicitProviderId('openrouter'))).toBe('var(--color-muted-foreground)');
  });

  it.each([
    ['google/gemma-3-27b-it', 'openrouter', 'google'],
    ['gemma2-9b-it', 'groq', 'google'],
    ['mixtral-8x7b-32768', 'groq', 'mistral'],
    ['openai/text-embedding-3-small', 'openrouter', 'openai'],
    ['openrouter/meta-llama/custom', 'groq', 'meta'],
    ['groq/MistralAI/custom', 'Google', 'mistral'],
    ['openrouter/openai/google/custom', 'groq', 'google'],
    ['google/gpt-5', 'openrouter', 'openai'],
  ])(
    'identifies %s through %s by family before namespace before provider',
    (model, provider, maker) => {
      expect(modelMaker(model, provider)).toBe(maker);
    },
  );

  it('recognizes Google tool aliases in addition to the pipe’s Gemini prefix', () => {
    expect(modelMaker('neon')).toBe('google');
    expect(modelMaker('antigravity/neon-preview')).toBe('google');
    expect(modelMaker('Antigravity')).toBe('google');
  });
});
