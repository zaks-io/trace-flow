import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertFieldEncryptionKey,
  decryptField,
  ENCRYPTED_FIELD_PREFIX,
  encryptField,
  encryptFieldIfPlaintext,
  FIELD_ENCRYPTION_PURPOSES,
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
    await expect(decryptField(first, context)).resolves.toBe('whsec_top_secret');
    await expect(decryptField(second, context)).resolves.toBe('whsec_top_secret');
  });

  it('passes empty strings through without encrypting', async () => {
    const context = {
      purpose: FIELD_ENCRYPTION_PURPOSES.mcpAuth0RefreshToken,
      binding: 'user_1',
      keyBase64: TEST_KEY_A,
    };

    await expect(encryptField('', context)).resolves.toBe('');
    await expect(decryptField('', context)).resolves.toBe('');
    await expect(encryptFieldIfPlaintext('', context)).resolves.toEqual({
      value: '',
      changed: false,
    });
  });

  it('passes pre-backfill plaintext through decryptField for expand-phase compatibility', async () => {
    const context = {
      purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader,
      binding: 'org_1:x-custom-token',
      keyBase64: TEST_KEY_A,
    };

    await expect(decryptField('legacy-plaintext-value', context)).resolves.toBe(
      'legacy-plaintext-value',
    );
  });

  it('always encrypts caller strings even if they start with enc:v1:', async () => {
    const context = {
      purpose: FIELD_ENCRYPTION_PURPOSES.webhookSecret,
      binding: 'org_1',
      keyBase64: TEST_KEY_A,
    };
    const forged = 'enc:v1:AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA==';

    const encrypted = await encryptField(forged, context);
    expect(encrypted).not.toBe(forged);
    await expect(decryptField(encrypted, context)).resolves.toBe(forged);
  });

  it('encryptFieldIfPlaintext skips already-encrypted stored values idempotently', async () => {
    const context = {
      purpose: FIELD_ENCRYPTION_PURPOSES.mcpAuth0RefreshToken,
      binding: 'user_1',
      keyBase64: TEST_KEY_A,
    };

    const first = await encryptFieldIfPlaintext('refresh-token-1', context);
    expect(first.changed).toBe(true);
    expect(isEncryptedField(first.value)).toBe(true);

    const second = await encryptFieldIfPlaintext(first.value, context);
    expect(second).toEqual({ value: first.value, changed: false });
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
      decryptField(encrypted, {
        purpose: FIELD_ENCRYPTION_PURPOSES.webhookSecret,
        binding: 'org_1',
      }),
    ).rejects.toThrow('CONVEX_FIELD_ENCRYPTION_KEY environment variable is required');
  });

  it('rejects wrong key, tampered ciphertext, wrong purpose, and wrong binding', async () => {
    const context = {
      purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader,
      binding: 'org_1:x-api-token',
      keyBase64: TEST_KEY_A,
    };
    const encrypted = await encryptField('secret-header-value', context);

    await expect(decryptField(encrypted, { ...context, keyBase64: TEST_KEY_B })).rejects.toThrow(
      'Failed to decrypt encrypted field',
    );
    await expect(
      decryptField(encrypted, { ...context, purpose: FIELD_ENCRYPTION_PURPOSES.webhookSecret }),
    ).rejects.toThrow('Failed to decrypt encrypted field');
    await expect(
      decryptField(encrypted, { ...context, binding: 'org_2:x-api-token' }),
    ).rejects.toThrow('Failed to decrypt encrypted field');

    const [prefixAndIv, ciphertext] = encrypted.split('.');
    const flipped = `${ciphertext!.startsWith('A') ? 'B' : 'A'}${ciphertext!.slice(1)}`;
    await expect(decryptField(`${prefixAndIv}.${flipped}`, context)).rejects.toThrow(
      'Failed to decrypt encrypted field',
    );
  });
});
