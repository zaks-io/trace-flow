import * as Sentry from '@sentry/cloudflare';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TraceDeliveryEnvelope } from '@trace-flow/types';
import { normalizeTraceRequest } from '@trace-flow/utils/ingress-tracing';
import type { ProxyEnv } from '../../context';
import { app, proxySentryOptions } from '../../index';
import { _clearUsageCache } from '../../usage';
import { PROVISIONAL_GC_SAFE_WINDOW_MS } from '../../usage-period';
import { API_KEY, makeEnv, otlpBody } from './durableFixtures';

const TRACE_ID = '11111111111111111111111111111111';
const PARENT_ID = '2222222222222222';
const PRIVATE_MESSAGE = 'private-otlp-payload-do-not-record';

function runtimeHandler(events: Sentry.Event[]) {
  const handler = {
    async fetch(request: Request, env: ProxyEnv, ctx: ExecutionContext) {
      return app.fetch(request, env, ctx);
    },
  };
  return Sentry.withSentry<ProxyEnv, unknown, unknown, typeof handler>(
    (bindings) => ({
      ...proxySentryOptions(bindings),
      dsn: 'https://public@example.test/1',
      tracesSampleRate: 1,
      skipOpenTelemetrySetup: true,
      transport: () => ({
        send: async (envelope) => {
          for (const [header, event] of envelope[1]) {
            if (header.type === 'event' || header.type === 'transaction')
              events.push(event as Sentry.Event);
          }
          return { statusCode: 200 };
        },
        flush: async () => true,
      }),
    }),
    handler,
  );
}

async function invoke(
  env: ProxyEnv,
  events: Sentry.Event[],
  body: BodyInit = JSON.stringify(otlpBody()),
) {
  const worker = runtimeHandler(events);
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    normalizeTraceRequest(
      new Request('https://gateway.trace-flow.dev/v1/traces', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Trace-Flow-Api-Key': API_KEY,
          traceparent: `00-${TRACE_ID}-${PARENT_ID}-01`,
        },
        body,
      }),
    ),
    env,
    ctx,
  );
  await response.text();
  await waitOnExecutionContext(ctx);
  return response;
}

describe('OTLP caught errors in the real Sentry runtime', () => {
  beforeEach(() => {
    _clearUsageCache();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        authorized: true,
        expiresAt: Date.now() + 60_000,
        createdAt: 1,
        orgId: 'org-otlp',
      }),
    );
  });
  afterEach(() => vi.restoreAllMocks());

  it('captures queue publication failure on the durable producer span while keeping acceptance', async () => {
    const fixture = makeEnv();
    fixture.queueSend.mockRejectedValue(
      new Error(PRIVATE_MESSAGE, { cause: new Error(PRIVATE_MESSAGE) }),
    );
    const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
    const events: Sentry.Event[] = [];
    const response = await invoke(fixture.env, events);
    expect(response.status).toBe(200);
    const envelope = JSON.parse(fixture.getStoredValue()) as TraceDeliveryEnvelope;
    const producer = envelope.message.sentry_trace_context?.['sentry-trace'];
    expect(producer).toMatch(new RegExp(`^${TRACE_ID}-`));
    const errors = events.filter((event) => event.exception);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.tags?.operation).toBe('otlp.enqueue');
    expect(errors[0]?.contexts?.trace).toMatchObject({
      trace_id: TRACE_ID,
      span_id: producer?.split('-')[1],
    });
    expect(JSON.stringify(events)).not.toContain(PRIVATE_MESSAGE);
    expect(JSON.stringify(logs.mock.calls)).not.toContain(PRIVATE_MESSAGE);
  });

  it.each([
    ['provisional', 'ServiceUnavailable', new Error(`put: ${PRIVATE_MESSAGE} (10043)`), 10043],
    ['provisional', 'R2UnspecifiedError', new Error('put: Unspecified error (0)'), 0],
    ['provisional', 'NetworkConnectionLost', new Error('Network connection lost.'), undefined],
    [
      'provisional',
      'RuntimeInternalError',
      new Error(`internal error; reference = ${PRIVATE_MESSAGE}`),
      undefined,
    ],
    ['provisional', 'DeliveryKeyCollision', null, undefined],
    ['committed', 'TypeError', new TypeError(PRIVATE_MESSAGE), undefined],
    [
      'committed_after_gc_window',
      'R2UnlistedError',
      new Error(`put: ${PRIVATE_MESSAGE} (99999)`),
      99999,
    ],
  ] as const)(
    'reports safe %s diagnostics for %s and returns retryable failure',
    async (persistStep, errorType, error, r2Code) => {
      const diagnostics = { persistStep, errorType, ...(r2Code !== undefined && { r2Code }) };
      const fixture = makeEnv({
        usageResponse: async () =>
          Response.json({ allowed: true, provisionalAccepted: persistStep !== 'committed' }),
      });
      fixture.env.AXIOM_TOKEN = 'test';
      if (persistStep !== 'provisional') {
        fixture.storagePut.mockImplementationOnce(async () => {
          if (persistStep === 'committed_after_gc_window') {
            vi.spyOn(Date, 'now').mockReturnValue(Date.now() + PROVISIONAL_GC_SAFE_WINDOW_MS);
          }
          return { key: 'stored' };
        });
      }
      if (error === null) {
        fixture.storagePut.mockResolvedValueOnce(null);
      } else {
        error.name = PRIVATE_MESSAGE;
        fixture.storagePut.mockRejectedValueOnce(error);
      }
      const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
      const events: Sentry.Event[] = [];
      const response = await invoke(fixture.env, events);
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('1');
      expect(fixture.queueSend).not.toHaveBeenCalled();
      const expectedPuts = persistStep === 'provisional' ? 1 : 2;
      expect(fixture.storagePut).toHaveBeenCalledTimes(expectedPuts);
      expect(fixture.storageDelete).toHaveBeenCalledTimes(expectedPuts);
      for (const [key] of fixture.storagePut.mock.calls) {
        expect(fixture.storageDelete).toHaveBeenCalledWith(key);
      }
      const errors = events.filter((event) => event.exception);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.tags?.operation).toBe('otlp.delivery_persist');
      expect(errors[0]?.contexts?.trace?.trace_id).toBe(TRACE_ID);
      expect(errors[0]?.extra).toEqual(diagnostics);
      expect(errors[0]?.exception?.values).toEqual([
        { type: errorType, value: 'OTLP delivery persistence failed' },
      ]);
      const records = vi
        .mocked(fetch)
        .mock.calls.filter(([url]) => String(url).includes('api.axiom.co'))
        .flatMap(([, init]) => JSON.parse(String(init?.body)));
      const failure = records.find((record) => record.event === 'otlp.delivery_persist_failed');
      expect(failure?.data).toEqual({ traceCount: 1, ...diagnostics });
      expect(failure).toHaveProperty('org_id', 'org-otlp');
      expect(JSON.stringify(failure)).not.toContain('trace-deliveries/');
      expect(JSON.stringify(failure)).not.toContain(PRIVATE_MESSAGE);
      expect(JSON.stringify(events)).not.toContain('trace-deliveries/');
      expect(JSON.stringify(events)).not.toContain(PRIVATE_MESSAGE);
      expect(JSON.stringify(logs.mock.calls)).not.toContain(PRIVATE_MESSAGE);
    },
  );

  it('captures unexpected body-read failures with a safe message on the caller trace', async () => {
    const fixture = makeEnv();
    const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
    const events: Sentry.Event[] = [];
    const body = new ReadableStream({
      start(controller) {
        controller.error(new TypeError(PRIVATE_MESSAGE));
      },
    });
    const response = await invoke(fixture.env, events, body);
    expect(response.status).toBe(500);
    expect(fixture.storagePut).not.toHaveBeenCalled();
    expect(fixture.queueSend).not.toHaveBeenCalled();
    const errors = events.filter((event) => event.exception);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.tags?.operation).toBe('otlp.input');
    expect(errors[0]?.contexts?.trace?.trace_id).toBe(TRACE_ID);
    expect(JSON.stringify(events)).not.toContain(PRIVATE_MESSAGE);
    expect(JSON.stringify(logs.mock.calls)).not.toContain(PRIVATE_MESSAGE);
  });

  it('does not capture expected malformed JSON as an exception', async () => {
    const fixture = makeEnv();
    const events: Sentry.Event[] = [];
    const response = await invoke(fixture.env, events, `${PRIVATE_MESSAGE}{`);
    expect(response.status).toBe(400);
    expect(events.filter((event) => event.exception)).toHaveLength(0);
    expect(fixture.storagePut).not.toHaveBeenCalled();
    expect(fixture.queueSend).not.toHaveBeenCalled();
    expect(JSON.stringify(events)).not.toContain(PRIVATE_MESSAGE);
    expect(JSON.stringify(events)).not.toContain(API_KEY);
  });
});
