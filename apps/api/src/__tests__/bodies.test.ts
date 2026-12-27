import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildKeptBodyKey, buildStoredBodyKey } from '@trace-flow/types';
import { createLogger, type Logger } from '@trace-flow/logging';
import { encryptStoredBodyPayload } from '@trace-flow/utils';
import { captureException } from '@sentry/cloudflare';
import { getStoredBodies, isBodyVisible, parseStoredBodiesPayload } from '../bodies';

vi.mock('@sentry/cloudflare', () => ({ captureException: vi.fn() }));

const ROOT_KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const encryption = { rootKeyBase64: ROOT_KEY, keyId: 'v1' };

const noopLogger: Logger = {
  child: () => noopLogger,
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  flush: () => Promise.resolve(),
};

function createObjectBody(
  body: string,
  uploaded: string,
  orgId = 'org_123',
  uploadedAt?: string,
): R2ObjectBody {
  return {
    text: vi.fn().mockResolvedValue(body),
    uploaded: new Date(uploaded),
    customMetadata: { orgId, ...(uploadedAt && { uploadedAt }) },
  } as unknown as R2ObjectBody;
}

async function createEncryptedStoredBody(
  requestId: string,
  payload: unknown,
  orgId = 'org_123',
): Promise<string> {
  const encrypted = await encryptStoredBodyPayload(JSON.stringify(payload), {
    rootKeyBase64: ROOT_KEY,
    orgId,
    objectKey: buildStoredBodyKey(requestId),
  });

  return JSON.stringify(encrypted);
}

describe('bodies helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const requestId = 'req_unreadable';

  it("reads a kept body from the reader's own organization with its original upload time", async () => {
    const payload = { requestBody: 'kept', responseBody: null };
    const stored = await createEncryptedStoredBody('req_kept', payload);
    const get = vi.fn((key: string) =>
      Promise.resolve(
        key === buildKeptBodyKey('org_123', 'req_kept')
          ? createObjectBody(stored, '2026-10-04', 'org_123', '2026-09-05T00:00:00.000Z')
          : null,
      ),
    );
    const storage = { get } as unknown as R2Bucket;

    const own = await getStoredBodies(storage, 'req_kept', noopLogger, encryption, 'org_123');
    expect(own).toEqual({
      payload,
      orgId: 'org_123',
      uploaded: new Date('2026-09-05T00:00:00.000Z'),
    });
    expect(
      await getStoredBodies(storage, 'req_kept', noopLogger, encryption, 'org_other'),
    ).toBeNull();
  });

  it.each([
    {
      source: 'malformed plaintext JSON',
      canary: 'private-plaintext',
      storedBody: (canary: string) => canary,
      errorName: 'SyntaxError',
      reason: 'invalid_json',
    },
    {
      source: 'a corrupt encrypted envelope',
      canary: 'privateCiphertextCanary',
      storedBody: async (canary: string) => {
        const envelope = await encryptStoredBodyPayload('{}', {
          rootKeyBase64: ROOT_KEY,
          orgId: 'org_123',
          objectKey: buildStoredBodyKey(requestId),
        });
        return JSON.stringify({ ...envelope, data: canary });
      },
      errorName: 'DOMException',
      reason: 'decryption_failed',
    },
    {
      source: 'invalid decrypted JSON',
      canary: 'private-decrypted',
      storedBody: async (canary: string) =>
        JSON.stringify(
          await encryptStoredBodyPayload(canary, {
            rootKeyBase64: ROOT_KEY,
            orgId: 'org_123',
            objectKey: buildStoredBodyKey(requestId),
          }),
        ),
      errorName: 'SyntaxError',
      reason: 'invalid_json',
    },
  ])('sanitizes logs and Sentry for $source', async ({ canary, storedBody, errorName, reason }) => {
    const body = await storedBody(canary);
    const storage = {
      get: vi.fn().mockResolvedValue(createObjectBody(body, '2026-10-04')),
    } as unknown as R2Bucket;
    const consoleError = vi.fn();
    const logger = createLogger({
      service: 'raw-api',
      runtime: 'node',
      console: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: consoleError },
    });
    const logError = vi.spyOn(logger, 'error');

    expect(await getStoredBodies(storage, requestId, logger, encryption)).toBeNull();

    expect(logError).toHaveBeenCalledExactlyOnceWith('api.stored_bodies_parse_failed', undefined, {
      requestId,
      errorName,
      reason,
    });
    expect(consoleError).toHaveBeenCalledOnce();
    expect(consoleError.mock.calls[0]![0]).not.toContain(canary);

    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'Error', message: 'Stored body payload could not be read' }),
      { tags: { operation: 'api.stored_bodies_parse', reason }, extra: { requestId } },
    );
    const [error] = vi.mocked(captureException).mock.calls[0]!;
    expect(error).not.toHaveProperty('cause');
    expect((error as Error).stack).not.toContain(canary);
  });

  it.each([
    {
      source: 'missing root key',
      encryptionConfig: undefined,
      orgMetadata: 'org_123',
      reason: 'root_key_missing',
    },
    {
      source: 'invalid root key',
      encryptionConfig: { rootKeyBase64: 'not-valid-base64!!!', keyId: 'v1' },
      orgMetadata: 'org_123',
      reason: 'invalid_root_key',
    },
    {
      source: 'missing org metadata',
      encryptionConfig: encryption,
      orgMetadata: undefined,
      reason: 'missing_org_metadata',
    },
    {
      source: 'org metadata mismatch',
      encryptionConfig: encryption,
      orgMetadata: 'org_other',
      reason: 'org_mismatch',
    },
  ])(
    'logs structured operator reason for $source',
    async ({ encryptionConfig, orgMetadata, reason }) => {
      const encryptedBody = await createEncryptedStoredBody(requestId, {
        requestBody: 'secret-prompt-canary',
        responseBody: 'secret-response-canary',
      });
      const objectBody = {
        text: vi.fn().mockResolvedValue(encryptedBody),
        uploaded: new Date('2026-10-04'),
        customMetadata: orgMetadata ? { orgId: orgMetadata } : {},
      } as unknown as R2ObjectBody;
      const storage = { get: vi.fn().mockResolvedValue(objectBody) } as unknown as R2Bucket;
      const consoleError = vi.fn();
      const logger = createLogger({
        service: 'raw-api',
        runtime: 'node',
        console: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: consoleError },
      });
      const logError = vi.spyOn(logger, 'error');

      expect(await getStoredBodies(storage, requestId, logger, encryptionConfig)).toBeNull();

      expect(logError).toHaveBeenCalledExactlyOnceWith(
        'api.stored_bodies_parse_failed',
        undefined,
        {
          requestId,
          errorName: 'StoredBodyReadError',
          reason,
        },
      );
      expect(consoleError).toHaveBeenCalledOnce();
      expect(consoleError.mock.calls[0]![0]).not.toContain('secret-prompt-canary');
      expect(captureException).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          name: 'Error',
          message: 'Stored body payload could not be read',
        }),
        { tags: { operation: 'api.stored_bodies_parse', reason }, extra: { requestId } },
      );
    },
  );

  it('sanitizes unexpected Error instances thrown while reading R2 body text', async () => {
    const canary = 'private-r2-read-error-canary';
    const objectBody = {
      text: vi.fn().mockRejectedValue(new Error(`failed reading ${canary}`)),
      uploaded: new Date('2026-10-04'),
      customMetadata: { orgId: 'org_123' },
    } as unknown as R2ObjectBody;
    const storage = { get: vi.fn().mockResolvedValue(objectBody) } as unknown as R2Bucket;
    const consoleError = vi.fn();
    const logger = createLogger({
      service: 'raw-api',
      runtime: 'node',
      console: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: consoleError },
    });
    const logError = vi.spyOn(logger, 'error');

    expect(await getStoredBodies(storage, requestId, logger, encryption)).toBeNull();

    expect(logError).toHaveBeenCalledExactlyOnceWith('api.stored_bodies_parse_failed', undefined, {
      requestId,
      errorName: 'Error',
      reason: 'read_failed',
    });
    expect(consoleError).toHaveBeenCalledOnce();
    expect(consoleError.mock.calls[0]![0]).not.toContain(canary);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'Error', message: 'Stored body payload could not be read' }),
      {
        tags: { operation: 'api.stored_bodies_parse', reason: 'read_failed' },
        extra: { requestId },
      },
    );
  });

  it('returns null without capturing an exception when the combined body object is missing', async () => {
    const storage = { get: vi.fn().mockResolvedValue(null) } as unknown as R2Bucket;
    expect(await getStoredBodies(storage, 'req_123', noopLogger, encryption)).toBeNull();
    expect(storage.get).toHaveBeenCalledWith('bodies/req_123');
    expect(captureException).not.toHaveBeenCalled();
  });

  it('parses stored body payloads', () => {
    expect(
      parseStoredBodiesPayload(
        JSON.stringify({
          requestBody: '{"prompt":"hi"}',
          responseBody: '{"output":"hello"}',
          truncated: true,
        }),
        noopLogger,
      ),
    ).toEqual({
      requestBody: '{"prompt":"hi"}',
      responseBody: '{"output":"hello"}',
      truncated: true,
    });
  });

  it('uses current-tier visibility windows', () => {
    expect(
      isBodyVisible(
        new Date('2026-03-01T00:00:00.000Z'),
        7,
        Date.parse('2026-03-05T00:00:00.000Z'),
      ),
    ).toBe(true);
    expect(
      isBodyVisible(
        new Date('2026-03-01T00:00:00.000Z'),
        7,
        Date.parse('2026-03-10T00:00:00.000Z'),
      ),
    ).toBe(false);
    // Exactly at boundary (7 days to the ms) should be expired
    expect(
      isBodyVisible(
        new Date('2026-03-01T00:00:00.000Z'),
        7,
        Date.parse('2026-03-08T00:00:00.000Z'),
      ),
    ).toBe(false);
    // 1ms before boundary should still be visible
    expect(
      isBodyVisible(
        new Date('2026-03-01T00:00:00.000Z'),
        7,
        Date.parse('2026-03-08T00:00:00.000Z') - 1,
      ),
    ).toBe(true);
  });

  it('returns stored bodies from combined key', async () => {
    const combined = createObjectBody(
      JSON.stringify({
        requestBody: 'request body',
        responseBody: 'response body',
      }),
      '2026-03-01T00:00:00.000Z',
    );
    const storage = {
      get: vi.fn().mockImplementation((key: string) => {
        if (key === 'bodies/req_123') return Promise.resolve(combined);
        return Promise.resolve(null);
      }),
    } as unknown as R2Bucket;

    const result = await getStoredBodies(storage, 'req_123', noopLogger);

    expect(result).toEqual({
      payload: {
        requestBody: 'request body',
        responseBody: 'response body',
      },
      orgId: 'org_123',
      uploaded: new Date('2026-03-01T00:00:00.000Z'),
    });
    expect(storage.get).toHaveBeenCalledTimes(1);
  });

  it('returns decrypted stored bodies from encrypted payloads', async () => {
    const encryptedBody = await createEncryptedStoredBody('req_encrypted', {
      requestBody: 'encrypted request body',
      responseBody: 'encrypted response body',
      truncated: true,
    });
    const combined = createObjectBody(encryptedBody, '2026-03-01T00:00:00.000Z');
    const storage = {
      get: vi.fn().mockResolvedValue(combined),
    } as unknown as R2Bucket;

    const result = await getStoredBodies(storage, 'req_encrypted', noopLogger, encryption);

    expect(result).toEqual({
      payload: {
        requestBody: 'encrypted request body',
        responseBody: 'encrypted response body',
        truncated: true,
      },
      orgId: 'org_123',
      uploaded: new Date('2026-03-01T00:00:00.000Z'),
    });
  });

  it('returns null when encrypted org metadata does not match', async () => {
    const encryptedBody = await createEncryptedStoredBody(
      'req_wrong_org',
      {
        requestBody: 'request body',
        responseBody: 'response body',
      },
      'org_123',
    );
    const combined = createObjectBody(encryptedBody, '2026-03-01T00:00:00.000Z', 'org_other');
    const storage = {
      get: vi.fn().mockResolvedValue(combined),
    } as unknown as R2Bucket;

    const result = await getStoredBodies(storage, 'req_wrong_org', noopLogger, encryption);

    expect(result).toBeNull();
  });

  it('returns null when encrypted object key does not match', async () => {
    const encryptedBody = await createEncryptedStoredBody('req_a', {
      requestBody: 'request body',
      responseBody: 'response body',
    });
    const combined = createObjectBody(encryptedBody, '2026-03-01T00:00:00.000Z');
    const storage = {
      get: vi.fn().mockResolvedValue(combined),
    } as unknown as R2Bucket;

    const result = await getStoredBodies(storage, 'req_b', noopLogger, encryption);

    expect(result).toBeNull();
  });

  it('returns null when encrypted payload is missing encryption config', async () => {
    const encryptedBody = await createEncryptedStoredBody('req_missing_key', {
      requestBody: 'request body',
      responseBody: 'response body',
    });
    const combined = createObjectBody(encryptedBody, '2026-03-01T00:00:00.000Z');
    const storage = {
      get: vi.fn().mockResolvedValue(combined),
    } as unknown as R2Bucket;

    const result = await getStoredBodies(storage, 'req_missing_key', noopLogger);

    expect(result).toBeNull();
  });

  it('rejects arrays in parseStoredBodiesPayload', () => {
    expect(() => parseStoredBodiesPayload('[]', noopLogger)).toThrow(
      'Stored body payload must be an object',
    );
  });

  it('coerces unexpected field types to null', () => {
    const result = parseStoredBodiesPayload(
      JSON.stringify({ requestBody: 123, responseBody: { nested: true } }),
      noopLogger,
    );

    expect(result.requestBody).toBeNull();
    expect(result.responseBody).toBeNull();
  });
});
