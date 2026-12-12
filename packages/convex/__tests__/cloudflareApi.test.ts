import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CloudflareKvClient,
  cloudflareKvValuesUrl,
  reconcileKvWrite,
  runCloudflareKvSync,
} from '../integrations/cloudflareApi';

describe('cloudflareKvValuesUrl', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("targets Cloudflare's API by default", () => {
    vi.stubEnv('CLOUDFLARE_API_BASE_URL', undefined);
    expect(cloudflareKvValuesUrl('acc_123', 'ns_456')).toBe(
      'https://api.cloudflare.com/client/v4/accounts/acc_123/storage/kv/namespaces/ns_456/values',
    );
  });

  it('targets the configured API base URL', () => {
    vi.stubEnv('CLOUDFLARE_API_BASE_URL', 'http://host.docker.internal:8791');
    expect(cloudflareKvValuesUrl('local', 'ns_456')).toBe(
      'http://host.docker.internal:8791/accounts/local/storage/kv/namespaces/ns_456/values',
    );
  });
});

it.each([200, 429])('retries a failed repair after an HTTP %i write', async (status) => {
  const scheduleRetry = vi.fn().mockResolvedValue(undefined);
  const repair = vi.fn().mockRejectedValue(new Error('transaction failed'));
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status, headers: { 'Retry-After': '180' } })),
  );
  try {
    await runCloudflareKvSync(
      {
        functionName: 'cloudflare.syncSubscriptionToKV',
        keyKind: 'subscription',
        operation: 'write',
        scheduleRetry,
      },
      (kv) =>
        reconcileKvWrite(
          kv.value(
            { accountId: 'account', apiToken: 'test', namespaceId: 'ns' },
            'sub:test',
            'PUT',
            '{}',
          ),
          repair,
        ),
    );
    expect(repair).toHaveBeenCalledOnce();
    expect(repair).toHaveBeenCalledWith(status === 200);
    expect(scheduleRetry).toHaveBeenCalledOnce();
    expect(scheduleRetry.mock.calls[0]![0]).toBeGreaterThanOrEqual(
      status === 429 ? 180_000 : 30_000,
    );
    expect(scheduleRetry.mock.calls[0]![1]).toBe(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('splits serialized bulk payloads by UTF-8 bytes', async () => {
  const config = { accountId: 'test-account', namespaceId: 'test-ns', apiToken: 'test-token' };
  const lengths: number[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = String(init?.body);
      lengths.push(new TextEncoder().encode(body).byteLength);
      return Response.json({
        success: true,
        result: { successful_key_count: JSON.parse(body).length },
      });
    }),
  );
  try {
    const kv = new CloudflareKvClient();
    await kv.bulkWrite(
      config,
      ['first', 'second'].map((key) => ({
        key,
        value: 'é'.repeat(1_100_000),
      })),
    );
    expect(lengths).toHaveLength(2);
    expect(lengths.every((length) => length <= 4 * 1024 * 1024)).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('accepts bulk responses when optional successful_key_count is omitted', async () => {
  const config = { accountId: 'test-account', namespaceId: 'test-ns', apiToken: 'test-token' };
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ success: true, result: {} })),
  );
  try {
    const kv = new CloudflareKvClient();
    await expect(kv.bulkWrite(config, [{ key: 'k1', value: 'v1' }])).resolves.toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('logs collector revocation failure when a mixed reconcile batch includes deletes', async () => {
  const config = { accountId: 'test-account', namespaceId: 'test-ns', apiToken: 'test-token' };
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('throttled', { status: 429 })),
  );
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(
      runCloudflareKvSync(
        {
          functionName: 'cloudflare.syncAll',
          keyKind: 'collector_credential',
          operation: 'reconcile',
          includesRevocation: true,
          retryCount: 4,
        },
        async (kv) => {
          await kv.bulkDelete(config, ['collector:deadbeef']);
        },
      ),
    ).rejects.toThrow();
    const serialized = errorSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(serialized).toContain('convex.cloudflare_collector_revocation_failed');
  } finally {
    errorSpy.mockRestore();
    vi.unstubAllGlobals();
  }
});
