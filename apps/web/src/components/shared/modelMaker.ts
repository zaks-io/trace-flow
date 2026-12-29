export const PROVIDER_NAMES = {
  anthropic: 'Anthropic',
  google: 'Google',
  openai: 'OpenAI',
  meta: 'Meta',
  cursor: 'Cursor',
  xai: 'xAI',
  deepseek: 'DeepSeek',
  moonshot: 'Moonshot',
  zai: 'Z.ai',
  alibaba: 'Alibaba',
  mistral: 'Mistral',
  openrouter: 'OpenRouter',
  groq: 'Groq',
} as const;

export type ProviderId = keyof typeof PROVIDER_NAMES;

const owners = new Map<string, ProviderId>([
  ['claude', 'anthropic'],
  ['codex', 'openai'],
  ['antigravity', 'google'],
  ['muse', 'meta'],
  ['cursor', 'cursor'],
]);

export function agentSourceMaker(agentSource: string) {
  return owners.get(agentSource) ?? null;
}

export function explicitProviderId(provider?: string | null): ProviderId | null {
  const id = provider?.trim().toLowerCase();
  return id && Object.hasOwn(PROVIDER_NAMES, id) ? (id as ProviderId) : null;
}

// Match pipes/agent_recap_providers.pipe after stripping router and provider prefixes.
const modelFamilies: [RegExp, ProviderId][] = [
  [/^claude/, 'anthropic'],
  [/^(gpt|chatgpt|codex|o[1-9])/, 'openai'],
  [/^(gemini|antigravity|neon)/, 'google'],
  [/^(muse|llama)/, 'meta'],
  [/^grok/, 'xai'],
  [/^(composer|cursor)/, 'cursor'],
  [/^deepseek/, 'deepseek'],
  [/^kimi/, 'moonshot'],
  [/^glm/, 'zai'],
  [/^qwen/, 'alibaba'],
  [/^(mistral|devstral|codestral)/, 'mistral'],
];

export function modelMaker(model: string, provider?: string): ProviderId | null {
  const name = model.slice(model.lastIndexOf('/') + 1).toLowerCase();
  return modelFamilies.find(([pattern]) => pattern.test(name))?.[1] ?? explicitProviderId(provider);
}

export const PROVIDER_ORDER = ['anthropic', 'google', 'openai', 'meta', 'cursor'] as const;
export type ProviderFamily = (typeof PROVIDER_ORDER)[number];

export function hasProviderColors(id: ProviderId | null): id is ProviderFamily {
  return PROVIDER_ORDER.some((maker) => maker === id);
}

export const PROVIDER_STEPS = ['', '-light', '-dark'] as const;

export function providerColor(id: ProviderId | null, step = 0) {
  return hasProviderColors(id)
    ? `var(--provider-${id}${PROVIDER_STEPS[step] ?? ''})`
    : 'var(--color-muted-foreground)';
}
