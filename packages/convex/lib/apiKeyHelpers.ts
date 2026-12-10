import { analyticsKeyId } from '@trace-flow/utils';

export function deriveApiKeyPrefix(rawKey: string): string {
  if (rawKey.length > 8) return rawKey.slice(0, 8);
  return rawKey.slice(0, Math.min(2, rawKey.length));
}

export async function resolveApiKeyAnalyticsId(apiKey: {
  analyticsKeyId?: string;
  key?: string;
}): Promise<string | null> {
  if (apiKey.analyticsKeyId) return apiKey.analyticsKeyId;
  if (apiKey.key) return analyticsKeyId(apiKey.key);
  return null;
}
