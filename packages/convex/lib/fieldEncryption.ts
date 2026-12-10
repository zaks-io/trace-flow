const AES_ALGORITHM = 'AES-GCM';
const KDF_ALGORITHM = 'HKDF';
const KDF_HASH = 'SHA-256';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

export const FIELD_ENCRYPTION_VERSION = 1;
export const ENCRYPTED_FIELD_PREFIX = 'enc:v1:';

export const FIELD_ENCRYPTION_PURPOSES = {
  mcpAuth0RefreshToken: 'mcp.auth0RefreshToken',
  webhookSecret: 'costAlertChannels.webhook.secret',
  webhookHeader: 'costAlertChannels.webhook.header',
} as const;

export interface FieldEncryptionContext {
  purpose: string;
  binding: string;
  keyBase64?: string;
}

function decodeBase64Strict(value: string, label: string): Uint8Array {
  if (!value || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new Error(`${label} must be valid base64`);
  }
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw new Error(`${label} must be valid base64`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const end = Math.min(i + chunkSize, bytes.length);
    const chars = new Array<string>(end - i);
    for (let index = i; index < end; index++) {
      chars[index - i] = String.fromCharCode(bytes[index]!);
    }
    binary += chars.join('');
  }
  return btoa(binary);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function resolveKeyBase64(override?: string): string {
  const keyBase64 = (override ?? process.env.CONVEX_FIELD_ENCRYPTION_KEY ?? '').trim();
  if (!keyBase64) {
    throw new Error('CONVEX_FIELD_ENCRYPTION_KEY environment variable is required');
  }
  return keyBase64;
}

/**
 * Validates the 32-byte base64 root key without deriving a subkey.
 * Fails closed when the key is missing or malformed.
 */
export function assertFieldEncryptionKey(override?: string): Uint8Array {
  const bytes = decodeBase64Strict(resolveKeyBase64(override), 'CONVEX_FIELD_ENCRYPTION_KEY');
  if (bytes.byteLength !== KEY_BYTES) {
    throw new Error('CONVEX_FIELD_ENCRYPTION_KEY must decode to 32 bytes');
  }
  return bytes;
}

async function deriveFieldKey(purpose: string, keyBase64?: string): Promise<CryptoKey> {
  const rootBytes = assertFieldEncryptionKey(keyBase64);
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(rootBytes),
    KDF_ALGORITHM,
    false,
    ['deriveKey'],
  );

  return crypto.subtle.deriveKey(
    {
      name: KDF_ALGORITHM,
      hash: KDF_HASH,
      salt: toArrayBuffer(new Uint8Array(KEY_BYTES)),
      info: toArrayBuffer(new TextEncoder().encode(`trace-flow:convex-field:v1:${purpose}`)),
    },
    keyMaterial,
    { name: AES_ALGORITHM, length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function buildFieldAad(purpose: string, binding: string): ArrayBuffer {
  return toArrayBuffer(
    new TextEncoder().encode(`trace-flow:convex-field:v1:${purpose}:${binding}`),
  );
}

function parseEncryptedEnvelope(stored: string): { iv: Uint8Array; ciphertext: Uint8Array } {
  if (!stored.startsWith(ENCRYPTED_FIELD_PREFIX)) {
    throw new Error('Encrypted field is missing expected version prefix');
  }

  const payload = stored.slice(ENCRYPTED_FIELD_PREFIX.length);
  const parts = payload.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error('Malformed encrypted field payload');
  }

  const iv = decodeBase64Strict(parts[0], 'Encrypted field IV');
  if (iv.byteLength !== IV_BYTES) {
    throw new Error('Malformed encrypted field IV');
  }
  const ciphertext = decodeBase64Strict(parts[1], 'Encrypted field ciphertext');
  if (ciphertext.byteLength < GCM_TAG_BYTES) {
    throw new Error('Malformed encrypted field ciphertext');
  }

  return { iv, ciphertext };
}

export function isEncryptedField(value: string): boolean {
  try {
    parseEncryptedEnvelope(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Encrypts a non-empty secret string into `enc:v1:<iv>.<ciphertext>`.
 * Always encrypts fresh input so caller-supplied strings cannot bypass encryption.
 */
export async function encryptField(
  plaintext: string,
  context: FieldEncryptionContext,
): Promise<string> {
  if (plaintext === '') return '';
  const key = await deriveFieldKey(context.purpose, context.keyBase64);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: AES_ALGORITHM,
      iv: toArrayBuffer(iv),
      additionalData: buildFieldAad(context.purpose, context.binding),
    },
    key,
    toArrayBuffer(new TextEncoder().encode(plaintext)),
  );
  return `${ENCRYPTED_FIELD_PREFIX}${encodeBase64(iv)}.${encodeBase64(new Uint8Array(ciphertext))}`;
}

function assertSupportedEncryptionVersion(encryptionVersion?: number): void {
  if (encryptionVersion === undefined) {
    throw new Error('Encrypted field is missing required encryptionVersion');
  }
  if (encryptionVersion !== FIELD_ENCRYPTION_VERSION) {
    throw new Error(`Unsupported field encryption version: ${encryptionVersion}`);
  }
}

/**
 * Verifies an already-persisted secret carries the current `FIELD_ENCRYPTION_VERSION`
 * and valid ciphertext envelope before re-persisting it without re-encrypting.
 * Fails closed on missing/unsupported version or plaintext payloads.
 */
export function assertEncryptedFieldVersion(stored: string, encryptionVersion?: number): string {
  assertSupportedEncryptionVersion(encryptionVersion);
  if (stored === '') {
    return '';
  }
  try {
    parseEncryptedEnvelope(stored);
  } catch {
    throw new Error('Encrypted field is missing valid ciphertext envelope');
  }
  return stored;
}

/**
 * Decrypts a ciphertext that is known to be encrypted with `FIELD_ENCRYPTION_VERSION`.
 * Always fails closed on malformed payload, missing/wrong key, or tampered ciphertext/AAD.
 */
export async function decryptEncryptedField(
  stored: string,
  context: FieldEncryptionContext,
): Promise<string> {
  if (stored === '') {
    return '';
  }
  const { iv, ciphertext } = parseEncryptedEnvelope(stored);

  const key = await deriveFieldKey(context.purpose, context.keyBase64);
  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt(
      {
        name: AES_ALGORITHM,
        iv: toArrayBuffer(iv),
        additionalData: buildFieldAad(context.purpose, context.binding),
      },
      key,
      toArrayBuffer(ciphertext),
    );
  } catch {
    throw new Error('Failed to decrypt encrypted field');
  }
  return new TextDecoder().decode(plaintext);
}

/**
 * Decrypts a persisted secret field using its required `encryptionVersion` marker.
 * Fails closed whenever `encryptionVersion` is missing or unsupported.
 */
export async function decryptField(
  stored: string,
  context: FieldEncryptionContext,
  encryptionVersion?: number,
): Promise<string> {
  assertSupportedEncryptionVersion(encryptionVersion);
  if (stored === '') {
    return '';
  }
  return decryptEncryptedField(stored, context);
}
