import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import type { LogRecord } from '@trace-flow/logging';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { app } from '../index';
import { emptyFacts, envelope, messageFact } from './factories';
import { POLICY, TEST_NOW, makeEnv, validCredEntries } from './handler-fixture';
import {
  authHeaders,
  interceptAccepted,
  interceptClaim,
  interceptPolicy,
  post,
  resetHandlerRequestMocks,
} from './handler-request-fixture';

let records: LogRecord[];

beforeEach(async () => {
  await resetHandlerRequestMocks();
  interceptAccepted();
  records = [];
  const fetchMock = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    if (input === 'https://axiom.test/v1/datasets/cloudflare/ingest') {
      records.push(...(JSON.parse(String(init?.body)) as LogRecord[]));
      return new Response(null, { status: 200 });
    }
    return fetchMock(input, init);
  });
});

afterEach(() => vi.restoreAllMocks());

const axiom = { AXIOM_TOKEN: 'test-token', AXIOM_DOMAIN: 'axiom.test', SENTRY_ENVIRONMENT: 'prod' };
const uploads = () => records.filter(({ event }) => event === 'agent_ingest.upload_complete');

it.each([
  { status: 202, reason: 'accepted' },
  { status: 401, reason: 'unauthorized' },
  { status: 400, reason: 'invalid_envelope' },
  { status: 413, reason: 'payload_too_large' },
  { status: 426, reason: 'upgrade_required' },
  { status: 409, reason: 'batch_identity_conflict' },
  { status: 429, reason: 'rate_limited' },
  { status: 503, reason: 'policy_unavailable' },
  { status: 503, reason: 'admission_closed' },
  { status: 503, reason: 'admission_unavailable' },
  { status: 503, reason: 'manifest_unavailable' },
  { status: 503, reason: 'claim_unavailable' },
  { status: 503, reason: 'publish_failed' },
  { status: 202, reason: 'all_sessions_conflict' },
  { status: 202, reason: 'excluded_by_retention' },
  { status: 500, reason: 'internal_error' },
])('flushes one upload completion for $reason ($status)', async ({ status, reason }) => {
  const { env } = makeEnv({
    creds: await validCredEntries(),
    limitSuccess: reason !== 'rate_limited',
    canAcceptDeliveries: vi.fn(async () => {
      if (reason === 'admission_unavailable') throw new Error('RPC unavailable');
      return reason !== 'admission_closed';
    }),
    queueSend: vi.fn(async () => {
      if (reason === 'publish_failed') throw new Error('queue unavailable');
    }),
  });
  const bindings = { ...env, ...axiom };
  const headers = { ...authHeaders, baggage: 'org_id=untrusted-org' };
  const upload = envelope();
  let body = JSON.stringify(upload);

  switch (reason) {
    case 'unauthorized':
      headers['X-Trace-Flow-Collector-Secret'] = 'wrong-secret';
      break;
    case 'invalid_envelope':
      body = 'invalid JSON with a customer canary';
      break;
    case 'payload_too_large':
      Object.assign(headers, { 'Content-Length': String(11 * 1024 * 1024) });
      break;
    case 'upgrade_required':
      interceptPolicy(200, { ...POLICY, minDesktopVersion: '99.0.0' });
      break;
    case 'batch_identity_conflict':
      expect((await post(bindings, body, headers)).status).toBe(202);
      records.length = 0;
      upload.batch.desktop_version = '2.0.0';
      body = JSON.stringify(upload);
      break;
    case 'policy_unavailable':
      interceptPolicy(503, {});
      break;
    case 'manifest_unavailable':
      vi.spyOn(env.AGENT_DELIVERIES, 'put').mockRejectedValue(new Error('R2 unavailable'));
      break;
    case 'claim_unavailable':
      interceptClaim({ httpStatus: 500 });
      break;
    case 'all_sessions_conflict':
      interceptClaim({ claim: 'conflict' });
      break;
    case 'excluded_by_retention':
      body = JSON.stringify(
        envelope({
          facts: {
            ...emptyFacts(),
            messages: [messageFact({ event_at: TEST_NOW - 400 * 86_400_000 })],
          },
        }),
      );
      break;
    case 'internal_error':
      vi.spyOn(env.AGENT_INGEST_LIMITER, 'limit').mockRejectedValue(
        new Error('limiter unavailable'),
      );
      break;
  }

  const response = await post(bindings, body, headers);
  expect(response.status).toBe(status);
  expect(uploads()).toHaveLength(1);
  expect(uploads()[0]).toMatchObject({
    service: 'agent-ingest',
    route: '/v1/ingest',
    method: 'POST',
  });
  expect(uploads()[0]?.data).toEqual({ status, reason, environment: 'prod' });
  expect(uploads()[0]?.org_id).toBe(reason === 'unauthorized' ? undefined : 'org-1');
});

it('keeps health checks out of the upload denominator', async () => {
  const { env } = makeEnv();
  const ctx = createExecutionContext();
  const response = await app.fetch(
    new Request('https://ingest.test/healthz'),
    { ...env, ...axiom },
    ctx,
  );
  await waitOnExecutionContext(ctx);

  expect(response.status).toBe(200);
  expect(records).toEqual([]);
});
