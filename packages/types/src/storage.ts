import type { SubscriptionTier } from './billing';

export interface StoredBodiesPayload {
  requestBody: string | null;
  responseBody: string | null;
  truncated?: boolean;
}

export interface EncryptedStoredBodiesPayload {
  v: 1;
  alg: 'AES-GCM';
  kdf: 'HKDF-SHA-256';
  kid: string;
  orgId: string;
  iv: string;
  data: string;
}

export interface BodyEncryptionConfig {
  rootKeyBase64?: string;
  keyId?: string;
}

export function isEncryptedStoredBodiesPayload(
  value: unknown,
): value is EncryptedStoredBodiesPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }

  const record = value as Record<string, unknown>;
  return (
    record.v === 1 &&
    record.alg === 'AES-GCM' &&
    record.kdf === 'HKDF-SHA-256' &&
    typeof record.kid === 'string' &&
    typeof record.orgId === 'string' &&
    typeof record.iv === 'string' &&
    typeof record.data === 'string'
  );
}

/**
 * The canonical Body Object key. Encryption binds to it, so it identifies a body wherever the object
 * is stored. Objects at this key never expire; the R2 lifecycle rule covers only the expiring prefix.
 */
export function buildStoredBodyKey(requestId: string): string {
  return `bodies/${requestId}`;
}

/** Where a tier's Body Object is written: `bodies-30d/` expires under the bucket lifecycle rule. */
export function buildTierBodyKey(requestId: string, tier: SubscriptionTier | undefined): string {
  return tier === 'unlimited' ? buildStoredBodyKey(requestId) : buildExpiringBodyKey(requestId);
}

export function buildExpiringBodyKey(requestId: string): string {
  return `bodies-30d/${requestId}`;
}
