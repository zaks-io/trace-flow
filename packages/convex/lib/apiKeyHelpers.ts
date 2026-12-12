export function deriveApiKeyPrefix(rawKey: string): string {
  if (rawKey.length > 8) return rawKey.slice(0, 8);
  return rawKey.slice(0, Math.min(2, rawKey.length));
}
