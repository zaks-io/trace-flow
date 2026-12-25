import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import type { LogRecord } from '@trace-flow/logging';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { app } from '../index';
import { envelope } from './factories';
import { makeEnv, validCredEntries } from './handler-fixture';
import {
  authHeaders,
  interceptAccepted,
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
  { status: 500, reason: 'internal_error' },
])('flushes one upload completion for $reason ($status)', async ({ status, reason }) => {
  const { env } = makeEnv({ creds: await validCredEntries() });
  const bindings = { ...env, ...axiom };
  const headers = { ...authHeaders, baggage: 'org_id=untrusted-org' };
  const body = JSON.stringify(envelope());

  if (reason === 'unauthorized') {
    headers['X-Trace-Flow-Collector-Secret'] = 'wrong-secret';
  } else if (reason === 'internal_error') {
    vi.spyOn(env.AGENT_INGEST_LIMITER, 'limit').mockRejectedValue(new Error('limiter unavailable'));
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
