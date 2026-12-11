import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertEncryptedFieldVersion,
  assertFieldEncryptionKey,
  decryptField,
  ENCRYPTED_FIELD_PREFIX,
  encryptField,
  FIELD_ENCRYPTION_PURPOSES,
  FIELD_ENCRYPTION_VERSION,
  isEncryptedField,
} from '../lib/fieldEncryption';

const TEST_KEY_A = Buffer.alloc(32, 0x11).toString('base64');
const TEST_KEY_B = Buffer.alloc(32, 0x22).toString('base64');

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('fieldEncryption', () => {
  it('encrypts and decrypts a secret round-trip with unique IVs', async () => {
    const context = {
      purpose: FIELD_ENCRYPTION_PURPOSES.webhookSecret,
      binding: 'org_123',
      keyBase64: TEST_KEY_A,
    };

    const first = await encryptField('whsec_top_secret', context);
    const second = await encryptField('whsec_top_secret', context);

    expect(first.startsWith(ENCRYPTED_FIELD_PREFIX)).toBe(true);
    expect(isEncryptedField(first)).toBe(true);
    expect(first).not.toBe(second);
    expect(first).not.toContain('whsec_top_secret');
    await expect(decryptField(first, context, FIELD_ENCRYPTION_VERSION)).resolves.toBe(
      'whsec_top_secret',
    );
    await expect(decryptField(second, context, FIELD_ENCRYPTION_VERSION)).resolves.toBe(
      'whsec_top_secret',
    );
  });

  it('passes empty strings through without encrypting', async () => {
    const context = {
      purpose: FIELD_ENCRYPTION_PURPOSES.mcpAuth0RefreshToken,
      binding: 'user_1',
      keyBase64: TEST_KEY_A,
    };

    await expect(encryptField('', context)).resolves.toBe('');
    await expect(decryptField('', context, FIELD_ENCRYPTION_VERSION)).resolves.toBe('');
    expect(assertEncryptedFieldVersion('', FIELD_ENCRYPTION_VERSION)).toBe('');
  });

  it('fails closed when encryptionVersion is missing or unsupported', async () => {
    const context = {
      purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader,
      binding: 'org_1:x-custom-token',
      keyBase64: TEST_KEY_A,
    };
    const encrypted = await encryptField('secret-header', context);

    await expect(decryptField('legacy-plaintext-value', context, undefined)).rejects.toThrow(
      'Encrypted field is missing required encryptionVersion',
    );
    await expect(decryptField(encrypted, context, undefined)).rejects.toThrow(
      'Encrypted field is missing required encryptionVersion',
    );
    await expect(decryptField(encrypted, context, 99)).rejects.toThrow(
      'Unsupported field encryption version: 99',
    );
    await expect(decryptField('', context, undefined)).rejects.toThrow(
      'Encrypted field is missing required encryptionVersion',
    );
  });

  it('assertEncryptedFieldVersion accepts valid versioned ciphertexts and rejects plaintext or unknown versions', async () => {
    const context = {
      purpose: FIELD_ENCRYPTION_PURPOSES.mcpAuth0RefreshToken,
      binding: 'user_1',
      keyBase64: TEST_KEY_A,
    };

    const encrypted = await encryptField('refresh-token-1', context);
    expect(assertEncryptedFieldVersion(encrypted, FIELD_ENCRYPTION_VERSION)).toBe(encrypted);

    expect(() => assertEncryptedFieldVersion(encrypted, undefined)).toThrow(
      'Encrypted field is missing required encryptionVersion',
    );
    expect(() => assertEncryptedFieldVersion(encrypted, 99)).toThrow(
      'Unsupported field encryption version: 99',
    );
    expect(() => assertEncryptedFieldVersion('plaintext-value', FIELD_ENCRYPTION_VERSION)).toThrow(
      'Encrypted field is missing valid ciphertext envelope',
    );
    expect(() => assertEncryptedFieldVersion('enc:v1:A.B', FIELD_ENCRYPTION_VERSION)).toThrow(
      'Encrypted field is missing valid ciphertext envelope',
    );
    expect(isEncryptedField('enc:v1:A.B')).toBe(false);

    const shortIv = Buffer.alloc(8, 1).toString('base64');
    const validIv = Buffer.alloc(12, 1).toString('base64');
    const shortCiphertext = Buffer.alloc(8, 2).toString('base64');
    const validCiphertext = Buffer.alloc(16, 2).toString('base64');
    expect(() =>
      assertEncryptedFieldVersion(`enc:v1:${shortIv}.${validCiphertext}`, FIELD_ENCRYPTION_VERSION),
    ).toThrow('Encrypted field is missing valid ciphertext envelope');
    expect(() =>
      assertEncryptedFieldVersion(`enc:v1:${validIv}.${shortCiphertext}`, FIELD_ENCRYPTION_VERSION),
    ).toThrow('Encrypted field is missing valid ciphertext envelope');
  });

  it('fails closed when CONVEX_FIELD_ENCRYPTION_KEY is missing or malformed', async () => {
    vi.stubEnv('CONVEX_FIELD_ENCRYPTION_KEY', '');
    expect(() => assertFieldEncryptionKey()).toThrow(
      'CONVEX_FIELD_ENCRYPTION_KEY environment variable is required',
    );

    vi.stubEnv('CONVEX_FIELD_ENCRYPTION_KEY', 'not-valid-base64!!!');
    expect(() => assertFieldEncryptionKey()).toThrow(
      'CONVEX_FIELD_ENCRYPTION_KEY must be valid base64',
    );

    vi.stubEnv('CONVEX_FIELD_ENCRYPTION_KEY', Buffer.alloc(16, 1).toString('base64'));
    expect(() => assertFieldEncryptionKey()).toThrow(
      'CONVEX_FIELD_ENCRYPTION_KEY must decode to 32 bytes',
    );

    const encrypted = await encryptField('secret', {
      purpose: FIELD_ENCRYPTION_PURPOSES.webhookSecret,
      binding: 'org_1',
      keyBase64: TEST_KEY_A,
    });
    vi.stubEnv('CONVEX_FIELD_ENCRYPTION_KEY', '');
    await expect(
      decryptField(
        encrypted,
        {
          purpose: FIELD_ENCRYPTION_PURPOSES.webhookSecret,
          binding: 'org_1',
        },
        FIELD_ENCRYPTION_VERSION,
      ),
    ).rejects.toThrow('CONVEX_FIELD_ENCRYPTION_KEY environment variable is required');
  });

  it('rejects wrong key, tampered ciphertext, wrong purpose, wrong binding, and unencrypted versioned rows', async () => {
    const context = {
      purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader,
      binding: 'org_1:x-api-token',
      keyBase64: TEST_KEY_A,
    };
    const encrypted = await encryptField('secret-header-value', context);

    await expect(
      decryptField('plain-unencrypted-value', context, FIELD_ENCRYPTION_VERSION),
    ).rejects.toThrow('Encrypted field is missing expected version prefix');
    await expect(
      decryptField(encrypted, { ...context, keyBase64: TEST_KEY_B }, FIELD_ENCRYPTION_VERSION),
    ).rejects.toThrow('Failed to decrypt encrypted field');
    await expect(
      decryptField(
        encrypted,
        { ...context, purpose: FIELD_ENCRYPTION_PURPOSES.webhookSecret },
        FIELD_ENCRYPTION_VERSION,
      ),
    ).rejects.toThrow('Failed to decrypt encrypted field');
    await expect(
      decryptField(
        encrypted,
        { ...context, binding: 'org_2:x-api-token' },
        FIELD_ENCRYPTION_VERSION,
      ),
    ).rejects.toThrow('Failed to decrypt encrypted field');

    const [prefixAndIv, ciphertext] = encrypted.split('.');
    const flipped = `${ciphertext!.startsWith('A') ? 'B' : 'A'}${ciphertext!.slice(1)}`;
    await expect(
      decryptField(`${prefixAndIv}.${flipped}`, context, FIELD_ENCRYPTION_VERSION),
    ).rejects.toThrow('Failed to decrypt encrypted field');
  });
});
