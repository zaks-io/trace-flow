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
 * The canonical Body Object key. Development and preview buckets expire it after 30 days; production
 * has no expiration rule. Encryption always binds to this key, including for copies stored under
 * `keptBodyPrefix`.
 */
export function buildStoredBodyKey(requestId: string): string {
  return `bodies/${requestId}`;
}

/** Unlimited-tier Body Objects. No lifecycle rule covers them, so erasing an organization needs a purge. */
export function keptBodyPrefix(orgId: string): string {
  return `bodies-unlimited/${orgId}/`;
}

export function buildKeptBodyKey(orgId: string, requestId: string): string {
  return `${keptBodyPrefix(orgId)}${requestId}`;
}
