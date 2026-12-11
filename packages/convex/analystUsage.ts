/**
 * Extracts OpenRouter's provider-reported USD cost from persisted message metadata.
 *
 * The analyst enables OpenRouter usage accounting via `usage: { include: true }`
 * (see `buildOpenRouterExtraBody`); it lands in `providerMetadata.openrouter.usage.cost`.
 */

/** OpenRouter reports the charged cost (USD) at `providerMetadata.openrouter.usage.cost`. */
export function openRouterCost(providerMetadata: unknown): number | undefined {
  if (!isRecord(providerMetadata)) return undefined;
  const openrouter = providerMetadata.openrouter;
  if (!isRecord(openrouter)) return undefined;
  const usage = openrouter.usage;
  if (!isRecord(usage)) return undefined;
  return readNumber(usage.cost);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
