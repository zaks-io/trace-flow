import { hasApiKeyPermission, type ApiKeyPermission } from '@trace-flow/convex/apiKeyPermissions';

export const DEFAULT_API_KEY_NAME = 'Default API Key';

export type ApiKeyLike = {
  _id: unknown;
  _creationTime: number;
  expiresAt: number;
  keyPrefix: string;
  name?: string;
  permissions?: readonly ApiKeyPermission[];
};

export function formatApiKeyPrefix(keyPrefix: string): string {
  return keyPrefix ? `${keyPrefix}••••••••` : '••••••••';
}

export function isApiKeyActive(apiKey: Pick<ApiKeyLike, 'expiresAt'>, now = Date.now()): boolean {
  return apiKey.expiresAt > now;
}

export function sortApiKeys<T extends ApiKeyLike>(apiKeys: readonly T[]): T[] {
  return [...apiKeys].sort((a, b) => {
    const nameA = a.name ?? '';
    const nameB = b.name ?? '';
    if (nameA !== nameB) {
      if (!nameA) return 1;
      if (!nameB) return -1;
      return nameA.localeCompare(nameB);
    }
    return a._creationTime - b._creationTime;
  });
}

export function getPrimaryApiKey<T extends ApiKeyLike>(apiKeys: readonly T[]): T | null {
  const sortedKeys = sortApiKeys(apiKeys).filter(
    (apiKey) => isApiKeyActive(apiKey) && hasApiKeyPermission(apiKey, 'ingest'),
  );
  return sortedKeys.find((apiKey) => apiKey.name === DEFAULT_API_KEY_NAME) ?? sortedKeys[0] ?? null;
}

/**
 * Only auto-mint a default API key on the Usage route when the GettingStarted view
 * is confirmed to stay visible; otherwise the one-time secret would be minted and
 * discarded unseen while UsageAnalytics renders.
 */
export function shouldAutoCreateDefaultApiKeyOnUsage(state: {
  hasUser: boolean;
  onboardingCompleted: boolean;
  firstTraceResolved: boolean;
  tinybirdHasTraces: boolean;
}): boolean {
  return (
    state.hasUser &&
    !state.onboardingCompleted &&
    state.firstTraceResolved &&
    !state.tinybirdHasTraces
  );
}
