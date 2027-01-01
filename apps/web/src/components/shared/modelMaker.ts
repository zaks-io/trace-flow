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

// The recap pipe’s model families plus tool aliases and priced Gemma and Mixtral models.
const modelFamilies: [RegExp, ProviderId][] = [
  [/^claude/, 'anthropic'],
  [/^(gpt|chatgpt|codex|o[1-9])/, 'openai'],
  [/^(gemini|gemma|antigravity|neon)/, 'google'],
  [/^(muse|llama)/, 'meta'],
  [/^grok/, 'xai'],
  [/^(composer|cursor)/, 'cursor'],
  [/^deepseek/, 'deepseek'],
  [/^kimi/, 'moonshot'],
  [/^glm/, 'zai'],
  [/^qwen/, 'alibaba'],
  [/^(mistral|mixtral|devstral|codestral)/, 'mistral'],
];

function directMaker(provider?: string) {
  const id = explicitProviderId(provider);
  return id === 'openrouter' || id === 'groq' ? null : id;
}

const namespaceAliases = new Map<string, ProviderId>([
  ['meta-llama', 'meta'],
  ['mistralai', 'mistral'],
]);

export function modelMaker(model: string, provider?: string): ProviderId | null {
  const parts = model.toLowerCase().split('/');
  const name = parts.pop()!;
  const family = modelFamilies.find(([pattern]) => pattern.test(name));
  if (family) return family[1];

  // The innermost maker namespace is closest to the model, even behind nested routers.
  for (const namespace of parts.reverse()) {
    const maker = namespaceAliases.get(namespace) ?? directMaker(namespace);
    if (maker) return maker;
  }
  return directMaker(provider);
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
