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

it.each(['POST', 'PUT'])(
  'honors the longer Retry-After from %s on a mixed page',
  async (longerMethod) => {
    const config = { accountId: 'account', apiToken: 'test', namespaceId: 'ns' };
    const scheduleRetry = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (_url, init) =>
          new Response(null, {
            status: 429,
            headers: { 'Retry-After': init.method === longerMethod ? '180' : '60' },
          }),
      ),
    );
    try {
      await runCloudflareKvSync(
        {
          functionName: 'cloudflare.syncAll',
          keyKind: 'collector_credential',
          operation: 'reconcile',
          scheduleRetry,
        },
        (kv) => kv.reconcilePage(config, [{ key: 'active', value: '{}' }], ['revoked']),
      );
      expect(scheduleRetry).toHaveBeenCalledOnce();
      const [delay, attempt] = scheduleRetry.mock.calls[0]!;
      expect(delay).toBeGreaterThanOrEqual(180_000);
      expect(delay).toBeLessThan(186_000);
      expect(attempt).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it.each([
  { put: 200, post: 429, repairFails: false },
  { put: 429, post: 200, repairFails: false },
  { put: 200, post: 'partial', repairFails: false },
  { put: 'partial', post: 200, repairFails: false },
  { put: 200, post: 200, repairFails: true },
  { put: 403, post: 200, repairFails: true },
])(
  'reports only unconfirmed revocations after retries (PUT $put, POST $post, repair failure $repairFails)',
  async ({ put, post, repairFails }) => {
    const config = { accountId: 'test-account', namespaceId: 'test-ns', apiToken: 'test-token' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        const status = init.method === 'POST' ? post : put;
        if (typeof status === 'number' && status !== 200) return new Response(null, { status });
        if (post === 'partial' && init.method === 'POST') {
          return Response.json({ success: true, result: { unsuccessful_keys: ['revoked-key'] } });
        }
        const count = status === 'partial' ? 0 : 1;
        return Response.json({ success: true, result: { successful_key_count: count } });
      }),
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
            scheduleRetry: vi.fn(),
          },
          (kv) =>
            reconcileKvWrite(
              kv.reconcilePage(config, [{ key: 'active-key', value: '{}' }], ['revoked-key']),
              async () => {
                if (repairFails) throw new Error('transaction failed');
              },
            ),
        ),
      ).rejects.toThrow('Cloudflare KV');
      expect(errorSpy).toHaveBeenCalledOnce();
      const serialized = errorSpy.mock.calls.flat().join(' ');
      expect(serialized).toContain(
        post !== 200
          ? 'convex.cloudflare_collector_revocation_failed'
          : 'convex.cloudflare_kv_sync_failed',
      );
      expect(serialized).not.toMatch(/revoked-key|active-key|test-token|transaction failed/);
    } finally {
      errorSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  },
);
