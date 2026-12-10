import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertFieldEncryptionKey,
  decryptField,
  ENCRYPTED_FIELD_PREFIX,
  encryptField,
  ensureEncryptedField,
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
    await expect(ensureEncryptedField('', context, undefined)).resolves.toEqual({
      value: '',
      changed: false,
    });
  });

  it('passes pre-backfill unversioned plaintext through decryptField even if prefixed like enc:v1:', async () => {
    const context = {
      purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader,
      binding: 'org_1:x-custom-token',
      keyBase64: TEST_KEY_A,
    };

    await expect(decryptField('legacy-plaintext-value', context, undefined)).resolves.toBe(
      'legacy-plaintext-value',
    );
    await expect(decryptField('enc:v1:not-even-ciphertext', context, undefined)).resolves.toBe(
      'enc:v1:not-even-ciphertext',
    );
  });

  it('encrypts legacy unversioned values even if they match the enc:v1: shape', async () => {
    const context = {
      purpose: FIELD_ENCRYPTION_PURPOSES.webhookSecret,
      binding: 'org_1',
      keyBase64: TEST_KEY_A,
    };
    const forged = 'enc:v1:AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA==';

    const upgraded = await ensureEncryptedField(forged, context, undefined);
    expect(upgraded.changed).toBe(true);
    expect(upgraded.value).not.toBe(forged);
    await expect(decryptField(upgraded.value, context, FIELD_ENCRYPTION_VERSION)).resolves.toBe(
      forged,
    );
  });

  it('ensureEncryptedField skips versioned rows idempotently and rejects unknown versions', async () => {
    const context = {
      purpose: FIELD_ENCRYPTION_PURPOSES.mcpAuth0RefreshToken,
      binding: 'user_1',
      keyBase64: TEST_KEY_A,
    };

    const first = await ensureEncryptedField('refresh-token-1', context, undefined);
    expect(first.changed).toBe(true);
    expect(isEncryptedField(first.value)).toBe(true);

    const second = await ensureEncryptedField(first.value, context, FIELD_ENCRYPTION_VERSION);
    expect(second).toEqual({ value: first.value, changed: false });

    await expect(ensureEncryptedField(first.value, context, 99)).rejects.toThrow(
      'Unsupported field encryption version: 99',
    );
    await expect(decryptField(first.value, context, 99)).rejects.toThrow(
      'Unsupported field encryption version: 99',
    );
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
