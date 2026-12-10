import type { Id } from '../_generated/dataModel';
import { describe, expect, it, vi } from 'vitest';
import {
  normalizeAlertScope,
  normalizeAlertCondition,
  normalizeChannelConfig,
  validateAlertCondition,
  isOrgOwner,
} from '../costAlerts';
import {
  buildApiKeyParam,
  buildCostAlertPipeParams,
  buildHighCostRequestPipeParams,
  buildModelApprovalPipeParams,
  decryptWebhookConfig,
  resolveScopedApiKeys,
  shouldNotify,
  summarizeHighCostRequests,
  summarizeModelApprovalAnomalies,
  evaluateOrg,
} from '../integrations/costAlerts';
import {
  encryptField,
  FIELD_ENCRYPTION_PURPOSES,
  FIELD_ENCRYPTION_VERSION,
} from '../lib/fieldEncryption';
import {
  assertCostAlertWebhookDeliveryTarget,
  createPinnedLookup,
  sendCostAlertWebhookNotification,
} from '../integrations/costAlertWebhookDelivery';

describe('cost alert helpers', () => {
  const highCostRequestRow = {
    trace_id: 't5',
    span_id: 's5',
    timestamp_ns: 1779840004000000000,
    received_at_ns: 1779840004000000000,
    provider: 'anthropic',
    model: 'claude-opus-4-8',
    operation: 'chat',
    baggage_operation: 'chat',
    baggage_user_id: 'u2',
    cost_usd: 4,
    input_tokens: 50000,
    output_tokens: 25000,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_tokens: 0,
    uncached_input_tokens: 50000,
    total_tokens: 75000,
    total_cost_microdollars: 4000000,
  };

  it('recognizes org owners', () => {
    expect(isOrgOwner('user_1' as never, 'user_1' as never)).toBe(true);
    expect(isOrgOwner('user_1' as never, 'user_2' as never)).toBe(false);
  });

  it('normalizes email recipients and webhook headers', () => {
    expect(
      normalizeChannelConfig({
        type: 'email',
        recipients: ['Ops@example.com', 'ops@example.com', ' finance@example.com '],
      }),
    ).toEqual({
      type: 'email',
      recipients: ['ops@example.com', 'finance@example.com'],
    });

    expect(
      normalizeChannelConfig({
        type: 'webhook',
        url: 'https://example.com/hook',
        secret: 'secret',
        headers: [
          { key: ' X-Test ', value: ' hello ' },
          { key: '', value: 'ignored' },
        ],
      }),
    ).toEqual({
      type: 'webhook',
      url: 'https://example.com/hook',
      secret: 'secret',
      headers: [{ key: 'X-Test', value: 'hello' }],
    });
  });

  it('rejects webhook URLs that target private, loopback, and link-local addresses', async () => {
    await expect(assertCostAlertWebhookDeliveryTarget('http://127.0.0.1/hook')).rejects.toThrow(
      'private or link-local',
    );
    await expect(assertCostAlertWebhookDeliveryTarget('http://10.0.0.1/hook')).rejects.toThrow(
      'private or link-local',
    );
    await expect(assertCostAlertWebhookDeliveryTarget('http://172.16.0.1/hook')).rejects.toThrow(
      'private or link-local',
    );
    await expect(assertCostAlertWebhookDeliveryTarget('http://192.168.1.10/hook')).rejects.toThrow(
      'private or link-local',
    );
    await expect(
      assertCostAlertWebhookDeliveryTarget('http://169.254.169.254/latest/meta-data'),
    ).rejects.toThrow('private or link-local');
    await expect(assertCostAlertWebhookDeliveryTarget('http://[::1]/hook')).rejects.toThrow(
      'private or link-local',
    );
    await expect(assertCostAlertWebhookDeliveryTarget('http://[fe80::1]/hook')).rejects.toThrow(
      'private or link-local',
    );
    await expect(
      assertCostAlertWebhookDeliveryTarget('http://metadata.google.internal/computeMetadata/v1'),
    ).rejects.toThrow('host is not allowed');
    await expect(assertCostAlertWebhookDeliveryTarget('http://localhost/hook')).rejects.toThrow(
      'host is not allowed',
    );
  });

  it('rejects webhook URLs in the Teredo IPv6 prefix', async () => {
    await expect(
      assertCostAlertWebhookDeliveryTarget('http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/hook'),
    ).rejects.toThrow('private or link-local');
  });

  it('rejects webhook hostnames that resolve to private addresses before fetch', async () => {
    let fetched = false;

    await expect(
      sendCostAlertWebhookNotification(
        {
          url: 'https://receiver.example/hook',
        },
        { ok: true },
        'delivery-1',
        {
          resolveAddresses: async () => ['10.0.0.5'],
          sendRequest: async () => {
            fetched = true;
            return { ok: true, status: 204, body: '' };
          },
        },
      ),
    ).rejects.toThrow('cannot resolve to private');

    expect(fetched).toBe(false);
  });

  it('delivers to allowed public HTTPS endpoints through the pinned request sender', async () => {
    const calls: {
      url: string;
      address: string;
      family: 4 | 6;
      body: string;
      headers: Headers;
    }[] = [];

    await sendCostAlertWebhookNotification(
      {
        url: 'https://receiver.example/hook',
        secret: 'secret',
        headers: [{ key: 'X-Receiver', value: 'cost-alerts' }],
      },
      { ok: true },
      'delivery-1',
      {
        resolveAddresses: async () => ['93.184.216.34'],
        sendRequest: async (request) => {
          calls.push({
            url: request.url.toString(),
            address: request.address,
            family: request.family,
            body: request.body,
            headers: request.headers,
          });
          return { ok: true, status: 204, body: '' };
        },
      },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://receiver.example/hook');
    expect(calls[0]?.address).toBe('93.184.216.34');
    expect(calls[0]?.family).toBe(4);
    expect(calls[0]?.body).toBe('{"ok":true}');

    const headers = calls[0]!.headers;
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(headers.get('Idempotency-Key')).toBe('delivery-1');
    expect(headers.get('X-Receiver')).toBe('cost-alerts');
    expect(headers.get('X-Trace-Flow-Signature')).toBeTruthy();
  });

  it('rejects redirect responses instead of following them and omits remote body from error', async () => {
    let redirectError: Error | null = null;
    try {
      await sendCostAlertWebhookNotification(
        {
          url: 'https://receiver.example/hook',
        },
        { ok: true },
        'delivery-1',
        {
          resolveAddresses: async () => ['93.184.216.34'],
          sendRequest: async () => ({ ok: false, status: 302, body: 'Moved' }),
        },
      );
    } catch (error) {
      redirectError = error as Error;
    }
    expect(redirectError?.message).toBe('Webhook delivery failed with HTTP 302');

    let caughtError: Error | null = null;
    try {
      await sendCostAlertWebhookNotification(
        {
          url: 'https://receiver.example/hook',
          headers: [{ key: 'X-Api-Token', value: 'decrypted-secret-header' }],
        },
        { ok: true },
        'delivery-2',
        {
          resolveAddresses: async () => ['93.184.216.34'],
          sendRequest: async () => ({
            ok: false,
            status: 401,
            body: 'Invalid X-Api-Token: decrypted-secret-header',
          }),
        },
      );
    } catch (error) {
      caughtError = error as Error;
    }

    expect(caughtError?.message).toBe('Webhook delivery failed with HTTP 401');
    expect(caughtError?.message).not.toContain('decrypted-secret-header');
  });

  it('rejects control, NUL, and non-Latin1 webhook header values without leaking the value', async () => {
    for (const badValue of [
      'secret\0with-nul',
      'secret\x07with-bel',
      'secret\x7fwith-del',
      'secret-emoji-\u{1f600}',
    ]) {
      let validationError: (Error & { data?: unknown }) | null = null;
      try {
        normalizeChannelConfig({
          type: 'webhook',
          url: 'https://receiver.example/hook',
          headers: [{ key: 'X-Api-Token', value: badValue }],
        });
      } catch (error) {
        validationError = error as Error & { data?: unknown };
      }
      expect(validationError?.data).toBe(
        'Webhook header "X-Api-Token" contains invalid characters',
      );
      expect(String(validationError?.data)).not.toContain('secret');
      expect(validationError?.message).not.toContain('secret');

      let deliveryError: Error | null = null;
      try {
        await sendCostAlertWebhookNotification(
          {
            url: 'https://receiver.example/hook',
            headers: [{ key: 'X-Api-Token', value: badValue }],
          },
          { ok: true },
          'delivery-bad-header',
          {
            resolveAddresses: async () => ['93.184.216.34'],
            sendRequest: async () => ({ ok: true, status: 204, body: '' }),
          },
        );
      } catch (error) {
        deliveryError = error as Error;
      }

      expect(deliveryError?.message).toBe(
        'Webhook header "X-Api-Token" contains invalid characters',
      );
      expect(deliveryError?.message).not.toContain('secret');
    }
  });

  it('pins delivery to the validated address to prevent DNS rebinding during send', async () => {
    const requests: { address: string; family: 4 | 6 }[] = [];
    let resolveCount = 0;

    await sendCostAlertWebhookNotification(
      {
        url: 'https://receiver.example/hook',
      },
      { ok: true },
      'delivery-1',
      {
        resolveAddresses: async () => {
          resolveCount += 1;
          return resolveCount === 1 ? ['93.184.216.34'] : ['10.0.0.5'];
        },
        sendRequest: async (request) => {
          requests.push({ address: request.address, family: request.family });
          return { ok: true, status: 204, body: '' };
        },
      },
    );

    expect(resolveCount).toBe(1);
    expect(requests).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('uses the pinned lookup result for outbound connection creation', () => {
    const lookup = createPinnedLookup('93.184.216.34', 4);

    lookup('receiver.example', {}, (error, address, family) => {
      expect(error).toBe(null);
      expect(address).toBe('93.184.216.34');
      expect(family).toBe(4);
    });

    lookup('receiver.example', { all: true }, (error, addresses) => {
      expect(error).toBe(null);
      expect(addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);
    });
  });

  it('rejects custom webhook headers that can override delivery routing or auth', () => {
    expect(() =>
      normalizeChannelConfig({
        type: 'webhook',
        url: 'https://example.com/hook',
        headers: [{ key: 'Host', value: 'internal.service' }],
      }),
    ).toThrow('Webhook header "Host" is not allowed');

    expect(() =>
      normalizeChannelConfig({
        type: 'webhook',
        url: 'https://example.com/hook',
        headers: [{ key: 'Authorization', value: 'Bearer attacker' }],
      }),
    ).toThrow('Webhook header "Authorization" is not allowed');
  });

  it('validates supported alert conditions', () => {
    expect(() =>
      validateAlertCondition({
        type: 'absolute_spend_threshold',
        window: 'last_hour',
        thresholdUsd: 25,
      }),
    ).not.toThrow();

    expect(() =>
      validateAlertCondition({
        type: 'hourly_spend_spike',
        baselineHours: 2,
        multiplier: 2,
        minCurrentHourUsd: 10,
        minIncreaseUsd: 5,
      }),
    ).toThrow('Spike baseline must be between 4 and 168 hours');

    expect(
      normalizeAlertCondition({
        type: 'model_approval_and_pricing',
        window: 'last_hour',
        approvedModels: [
          { provider: ' OpenAI ', model: ' GPT-4o-Mini ' },
          { provider: 'openai', model: 'gpt-4o-mini', allowZeroCost: true },
        ],
      } as never),
    ).toEqual({
      type: 'model_approval_and_pricing',
      window: 'last_hour',
      approvedModels: [{ provider: 'openai', model: 'gpt-4o-mini', allowZeroCost: true }],
    });

    expect(() =>
      validateAlertCondition({
        type: 'model_approval_and_pricing',
        window: 'last_hour',
        approvedModels: [],
      } as never),
    ).toThrow('Add at least one approved provider/model pair');
  });

  it('normalizes optional cost alert dimension scope', () => {
    expect(
      normalizeAlertScope({
        provider: ' openai ',
        model: ' gpt-4o ',
        baggageOperation: ' checkout ',
        baggageUserId: ' user_123 ',
      }),
    ).toEqual({
      provider: 'openai',
      model: 'gpt-4o',
      baggageOperation: 'checkout',
      baggageUserId: 'user_123',
    });

    expect(
      normalizeAlertScope({
        provider: ' ',
        model: '',
      }),
    ).toBeUndefined();

    expect(() => normalizeAlertScope({ provider: 'x'.repeat(201) })).toThrow(
      'Scope filter values must be 200 characters or fewer',
    );
  });

  it('scopes analytics key identifiers without returning credentials', async () => {
    expect(buildApiKeyParam([])).toBe('__NO_KEYS__');
    const selected = await resolveScopedApiKeys({ apiKeyIds: ['api_2'] }, [
      { _id: 'api_1', key: 'key-1' },
      { _id: 'api_2', key: 'key-2' },
    ]);
    const all = await resolveScopedApiKeys({}, [
      { _id: 'api_1', key: 'key-1' },
      { _id: 'api_2', key: 'key-2' },
    ]);

    expect(selected).toEqual([
      'sha256:7c36b0a9dedde119c75165957c6c9c187e65df1ee5db87c4c58ad503ad88cbe3',
    ]);
    expect(all).toEqual([
      'sha256:be2974546978e3739e6d6da85c4be9f334ce32df2b9fd4b6ff1b55c0d57e9d44',
      'sha256:7c36b0a9dedde119c75165957c6c9c187e65df1ee5db87c4c58ad503ad88cbe3',
    ]);
    expect(all.join(',')).not.toContain('key-');
  });

  it('builds alert pipe params with API-key and dimension narrowing filters', () => {
    expect(
      buildCostAlertPipeParams(
        {
          selectedKeys: ['key-1'],
          retentionDays: 30,
          scope: {
            provider: 'anthropic',
            model: 'claude-sonnet-4',
            baggageOperation: 'review',
            baggageUserId: 'user_456',
          },
        },
        { baseline_hours: 24, api_keys: 'attacker-supplied' },
      ),
    ).toEqual({
      api_keys: 'key-1',
      retention_days: 30,
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      baggage_operation: 'review',
      baggage_user_id: 'user_456',
      baseline_hours: 24,
    });
  });

  it('builds model approval pipe params from approved and zero-cost pairs', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-27T12:00:00.000Z'));

    try {
      expect(
        buildModelApprovalPipeParams(
          {
            selectedKeys: ['key-1'],
            retentionDays: 30,
            scope: { baggageOperation: 'checkout' },
          },
          {
            window: 'last_hour',
            approvedModels: [
              { provider: 'openai', model: 'gpt-4o-mini' },
              { provider: 'openai', model: 'free-tier', allowZeroCost: true },
            ],
          },
        ),
      ).toEqual({
        api_keys: 'key-1',
        retention_days: 30,
        provider: undefined,
        model: undefined,
        baggage_operation: 'checkout',
        baggage_user_id: undefined,
        start_time_ns: 1779879600000000000,
        end_time_ns: 1779883200000000000,
        approved_provider_models:
          '7129e9c18989d1089a9d8ca67a0bae38d6ba0852e824523ae81e09923e35325f,ce078399a3fb50ce4c0007cfc27234465067543fb2bc8772830ab05121981c03',
        zero_cost_provider_models:
          'ce078399a3fb50ce4c0007cfc27234465067543fb2bc8772830ab05121981c03',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('builds high-cost request pipe params with threshold and scoped filters', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-27T12:00:00.000Z'));

    try {
      expect(
        buildHighCostRequestPipeParams(
          {
            selectedKeys: ['key-1'],
            retentionDays: 30,
            scope: { provider: 'anthropic', baggageUserId: 'u2' },
          },
          {
            window: 'last_24_hours',
            thresholdUsd: 1.25,
          },
          50,
        ),
      ).toEqual({
        api_keys: 'key-1',
        retention_days: 30,
        provider: 'anthropic',
        model: undefined,
        baggage_operation: undefined,
        baggage_user_id: 'u2',
        start_time_ns: 1779796800000000000,
        end_time_ns: 1779883200000000000,
        threshold_usd: 1.25,
        limit: 20,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('summarizes high-cost requests without body content', () => {
    const summary = summarizeHighCostRequests(
      [highCostRequestRow],
      { window: 'last_24_hours', thresholdUsd: 1 },
      { baggageOperation: 'chat' },
    );

    expect(summary.triggered).toBe(true);
    expect(summary.metricValue).toBe(4);
    const details = summary.details as Record<string, unknown> & {
      requests: Record<string, unknown>[];
    };
    expect(details).toMatchObject({
      thresholdUsd: 1,
      window: 'last 24 hours',
      requestCount: 1,
      maxRequestCostUsd: 4,
      requests: [
        {
          traceId: 't5',
          spanId: 's5',
          timestamp: '2026-05-27T00:00:04.000Z',
          provider: 'anthropic',
          model: 'claude-opus-4-8',
          operation: 'chat',
          baggageOperation: 'chat',
          baggageUserId: 'u2',
          costUsd: 4,
          totalTokens: 75000,
        },
      ],
    });
    expect(Object.keys(details.requests[0]!)).toEqual([
      'traceId',
      'spanId',
      'timestamp',
      'timestampNs',
      'receivedAtNs',
      'provider',
      'model',
      'operation',
      'baggageOperation',
      'baggageUserId',
      'costUsd',
      'inputTokens',
      'outputTokens',
      'cacheReadInputTokens',
      'cacheCreationInputTokens',
      'reasoningTokens',
      'uncachedInputTokens',
      'totalTokens',
      'totalCostMicrodollars',
    ]);
  });

  it('suppresses high-cost request re-notifications for month-to-date windows only', () => {
    expect(
      summarizeHighCostRequests(
        [highCostRequestRow],
        { window: 'month_to_date', thresholdUsd: 1 },
        undefined,
      ),
    ).toMatchObject({
      triggered: true,
      suppressRenotify: true,
    });

    expect(
      summarizeHighCostRequests(
        [highCostRequestRow],
        { window: 'last_24_hours', thresholdUsd: 1 },
        undefined,
      ),
    ).toMatchObject({
      triggered: true,
      suppressRenotify: false,
    });
  });

  it('does not trigger high-cost request alerts when no candidates match', () => {
    const summary = summarizeHighCostRequests(
      [],
      { window: 'last_hour', thresholdUsd: 5 },
      { provider: 'openai' },
    );

    expect(summary).toMatchObject({
      triggered: false,
      metricValue: 0,
      metricLabel: 'Max request cost in last hour',
      details: { thresholdUsd: 5, window: 'last hour', requestCount: 0, requests: [] },
    });
  });

  it('summarizes model approval anomalies without body content', () => {
    const summary = summarizeModelApprovalAnomalies(
      [
        {
          provider: 'openai',
          model: 'gpt-4o-mini',
          request_count: 1,
          token_count: 400,
          total_cost_usd: 0,
          unapproved_request_count: 0,
          unpriced_request_count: 1,
          first_seen_ns: 1779840090000000000,
          last_seen_ns: 1779840090000000000,
          sample_trace_id: 't_model_unpriced',
          sample_span_id: 's_model_unpriced',
        },
      ],
      { baggageOperation: 'checkout' },
    );

    expect(summary.triggered).toBe(true);
    expect(summary.metricValue).toBe(1);
    const details = summary.details as Record<string, unknown> & {
      rows: Record<string, unknown>[];
    };
    expect(details).toMatchObject({
      requestCount: 1,
      tokenCount: 400,
      unpricedRequestCount: 1,
      rows: [
        {
          provider: 'openai',
          model: 'gpt-4o-mini',
          request_count: 1,
          token_count: 400,
          sample_trace_id: 't_model_unpriced',
          sample_span_id: 's_model_unpriced',
        },
      ],
    });
    expect(Object.keys(details)).toEqual([
      'requestCount',
      'tokenCount',
      'unapprovedRequestCount',
      'unpricedRequestCount',
      'firstSeen',
      'lastSeen',
      'rows',
    ]);
    expect(Object.keys(details.rows[0])).toEqual([
      'provider',
      'model',
      'request_count',
      'token_count',
      'total_cost_usd',
      'unapproved_request_count',
      'unpriced_request_count',
      'first_seen_ns',
      'last_seen_ns',
      'sample_trace_id',
      'sample_span_id',
    ]);
  });

  it('deduplicates breach notifications using cooldown', () => {
    const initial = shouldNotify(
      { cooldownMinutes: 60, notifyOnRecovery: true },
      undefined,
      true,
      1_000,
    );
    expect(initial.notify).toBe(true);
    expect(initial.eventType).toBe('triggered');

    const cooldownBlocked = shouldNotify(
      { cooldownMinutes: 60, notifyOnRecovery: true },
      {
        active: true,
        lastNotificationAt: 1_000,
        lastTriggeredAt: 1_000,
      },
      true,
      10_000,
    );
    expect(cooldownBlocked.notify).toBe(false);

    const recovered = shouldNotify(
      { cooldownMinutes: 60, notifyOnRecovery: true },
      {
        active: true,
        lastNotificationAt: 1_000,
        lastTriggeredAt: 1_000,
      },
      false,
      20_000,
    );
    expect(recovered.notify).toBe(true);
    expect(recovered.eventType).toBe('recovered');
  });

  it('updates lastTriggeredAt on every trigger', () => {
    const first = shouldNotify(
      { cooldownMinutes: 60, notifyOnRecovery: false },
      undefined,
      true,
      1_000,
    );
    expect(first.lastTriggeredAt).toBe(1_000);

    // Re-trigger after cooldown — lastTriggeredAt should update to now
    const reTrigger = shouldNotify(
      { cooldownMinutes: 60, notifyOnRecovery: false },
      {
        active: true,
        lastNotificationAt: 1_000,
        lastTriggeredAt: 1_000,
      },
      true,
      4_000_000,
    );
    expect(reTrigger.lastTriggeredAt).toBe(4_000_000);
    expect(reTrigger.notify).toBe(true);
  });

  it('suppresses re-notifications when suppressRenotify is set', () => {
    // First trigger should still notify
    const first = shouldNotify(
      { cooldownMinutes: 60, notifyOnRecovery: true },
      undefined,
      true,
      1_000,
      { suppressRenotify: true },
    );
    expect(first.notify).toBe(true);
    expect(first.eventType).toBe('triggered');

    // After cooldown expires, should NOT re-notify with suppressRenotify
    const reNotify = shouldNotify(
      { cooldownMinutes: 60, notifyOnRecovery: true },
      {
        active: true,
        lastNotificationAt: 1_000,
        lastTriggeredAt: 1_000,
      },
      true,
      4_000_000,
      { suppressRenotify: true },
    );
    expect(reNotify.notify).toBe(false);
    expect(reNotify.active).toBe(true);

    // Without suppressRenotify, same scenario should re-notify
    const normalReNotify = shouldNotify(
      { cooldownMinutes: 60, notifyOnRecovery: true },
      {
        active: true,
        lastNotificationAt: 1_000,
        lastTriggeredAt: 1_000,
      },
      true,
      4_000_000,
    );
    expect(normalReNotify.notify).toBe(true);
  });

  it('fires with zero cooldown on every evaluation', () => {
    const first = shouldNotify(
      { cooldownMinutes: 0, notifyOnRecovery: false },
      undefined,
      true,
      1_000,
    );
    expect(first.notify).toBe(true);

    const second = shouldNotify(
      { cooldownMinutes: 0, notifyOnRecovery: false },
      {
        active: true,
        lastNotificationAt: 1_000,
        lastTriggeredAt: 1_000,
      },
      true,
      2_000,
    );
    expect(second.notify).toBe(true);
  });

  it('does not notify on recovery when notifyOnRecovery is false', () => {
    const result = shouldNotify(
      { cooldownMinutes: 60, notifyOnRecovery: false },
      {
        active: true,
        lastNotificationAt: 1_000,
        lastTriggeredAt: 1_000,
      },
      false,
      20_000,
    );
    expect(result.notify).toBe(false);
    expect(result.eventType).toBe(null);
    expect(result.active).toBe(false);
    expect(result.lastRecoveredAt).toBe(20_000);
  });
});

describe('cost alert evaluator lifecycle', () => {
  it.each(['deletionStartedAt', 'deletedAt'] as const)(
    'stops without evaluating or rescheduling an organization with %s',
    async (deletionField) => {
      const runQuery = vi.fn().mockResolvedValue({
        org: {
          _id: 'org_1',
          _creationTime: 1,
          name: 'Deleting org',
          ownerId: 'user_1',
          [deletionField]: 1,
        },
        alerts: [],
        channels: [],
        states: [],
        apiKeys: [],
      });
      const runMutation = vi.fn().mockResolvedValue(null);
      const handler = (
        evaluateOrg as unknown as {
          _handler: (
            ctx: { runQuery: typeof runQuery; runMutation: typeof runMutation },
            args: { orgId: string },
          ) => Promise<null>;
        }
      )._handler;

      await expect(handler({ runQuery, runMutation }, { orgId: 'org_1' })).resolves.toBeNull();

      expect(runQuery).toHaveBeenCalledTimes(1);
      expect(runMutation).toHaveBeenCalledTimes(1);
      expect(runMutation.mock.calls[0]?.[1]).toMatchObject({
        orgId: 'org_1',
        delayMs: null,
        lastError: 'Organization is not active',
      });
    },
  );

  it('decrypts encrypted webhook secret and headers for delivery and rejects cross-org ciphertext', async () => {
    const orgId = 'org_delivery_1' as Id<'organizations'>;
    const encryptedSecret = await encryptField('whsec_delivery', {
      purpose: FIELD_ENCRYPTION_PURPOSES.webhookSecret,
      binding: String(orgId),
    });
    const encryptedHeader = await encryptField('bearer-header-secret', {
      purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader,
      binding: `${orgId}:x-delivery-token`,
    });

    await expect(
      decryptWebhookConfig(
        orgId,
        {
          type: 'webhook',
          url: 'https://hooks.example.com/alerts',
          secret: encryptedSecret,
          headers: [{ key: 'X-Delivery-Token', value: encryptedHeader }],
        },
        FIELD_ENCRYPTION_VERSION,
      ),
    ).resolves.toEqual({
      type: 'webhook',
      url: 'https://hooks.example.com/alerts',
      secret: 'whsec_delivery',
      headers: [{ key: 'X-Delivery-Token', value: 'bearer-header-secret' }],
    });

    await expect(
      decryptWebhookConfig(
        'org_other' as Id<'organizations'>,
        {
          type: 'webhook',
          url: 'https://hooks.example.com/alerts',
          secret: encryptedSecret,
        },
        FIELD_ENCRYPTION_VERSION,
      ),
    ).rejects.toThrow('Failed to decrypt encrypted field');

    // Legacy pre-backfill channel without encryptionVersion passes literal values verbatim
    await expect(
      decryptWebhookConfig(orgId, {
        type: 'webhook',
        url: 'https://hooks.example.com/alerts',
        secret: 'enc:v1:legacy-literal-secret',
        headers: [{ key: 'X-Delivery-Token', value: 'enc:v1:legacy.header' }],
      }),
    ).resolves.toEqual({
      type: 'webhook',
      url: 'https://hooks.example.com/alerts',
      secret: 'enc:v1:legacy-literal-secret',
      headers: [{ key: 'X-Delivery-Token', value: 'enc:v1:legacy.header' }],
    });
  });

  it('resolves hashed-only API keys directly via analyticsKeyId without raw key', async () => {
    const hashed = `sha256:${'a'.repeat(64)}`;
    await expect(
      resolveScopedApiKeys({ apiKeyIds: ['api_hashed'] }, [
        { _id: 'api_hashed', analyticsKeyId: hashed },
      ]),
    ).resolves.toEqual([hashed]);
  });
});
