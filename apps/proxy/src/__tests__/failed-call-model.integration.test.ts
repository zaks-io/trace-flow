import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { QueueMessage, StoredBodiesPayload, TraceDeliveryEnvelope } from '@trace-flow/types';
import { decryptStoredBodyPayload } from '@trace-flow/utils';
import type { ProxyEnv } from '../context';
import { app } from '../index';
import { authorizeApiKeyRequest } from './api-key-authorization.test-support';

const bindings = env as unknown as ProxyEnv;

interface GatewayProbeOpts {
  path?: string;
  upstream?: string;
  requestBody: string;
  responseStatus?: number;
  responseBody?: string;
  responseHeaders?: Record<string, string>;
  omitBody?: boolean;
  upstreamError?: Error;
}

async function runGatewayProbe(opts: GatewayProbeOpts) {
  const path = opts.path ?? '/openai/v1/responses';
  const upstream = opts.upstream ?? 'https://api.openai.com/v1/responses';
  const status = opts.responseStatus ?? 401;
  const responseBody =
    opts.responseBody ??
    JSON.stringify({
      error: {
        message: 'Incorrect API key provided',
        type: 'invalid_request_error',
        code: 'invalid_api_key',
      },
    });
  const apiKey = `failed-model-${crypto.randomUUID()}`;
  const orgId = `org-${crypto.randomUUID()}`;
  await env.API_KEYS.put(apiKey, JSON.stringify({ expiresAt: Date.now() + 60_000, orgId }));
  await env.API_KEYS.put(
    `sub:${orgId}`,
    JSON.stringify({ tier: 'pro', status: 'active', monthlyUnits: 100_000, addonUnits: 0 }),
  );
  const previous = new Set(
    (await env.STORAGE.list({ prefix: 'trace-deliveries/' })).objects.map(({ key }) => key),
  );

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const authorization = await authorizeApiKeyRequest(request.clone());
    if (authorization) return authorization;
    if (request.method !== 'POST' || request.url !== upstream) {
      throw new Error(`Unexpected transport: ${request.method} ${request.url}`);
    }
    await request.arrayBuffer();
    if (opts.upstreamError) throw opts.upstreamError;
    return new Response(responseBody, {
      status,
      headers: {
        'content-type': 'application/json',
        ...opts.responseHeaders,
      },
    });
  });

  const ctx = createExecutionContext();
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: 'Bearer fixture-provider-key',
    'X-Trace-Flow-Api-Key': apiKey,
  };
  if (opts.omitBody) {
    headers['X-Trace-Flow-Omit-Body'] = 'true';
  }

  const response = await app.fetch(
    new Request(`https://gateway.trace-flow.dev${path}`, {
      method: 'POST',
      headers,
      body: opts.requestBody,
    }),
    bindings,
    ctx,
  );
  const responseText = await response.text();
  await waitOnExecutionContext(ctx);

  const deliveries = (await env.STORAGE.list({ prefix: 'trace-deliveries/' })).objects.filter(
    ({ key }) => !previous.has(key),
  );
  expect(deliveries).toHaveLength(1);
  const serialized = await (await env.STORAGE.get(deliveries[0]!.key))!.text();
  const envelope = JSON.parse(serialized) as TraceDeliveryEnvelope;
  const message = envelope.message as QueueMessage;

  let storedBodies: StoredBodiesPayload | undefined;
  if (envelope.body) {
    storedBodies = JSON.parse(
      await decryptStoredBodyPayload(envelope.body.encryptedPayload, {
        rootKeyBase64: bindings.BODY_ENCRYPTION_ROOT_KEY,
        orgId,
        objectKey: envelope.body.key,
      }),
    ) as StoredBodiesPayload;
  }

  return { response, responseText, serialized, envelope, message, storedBodies };
}

describe('failed-call requested model attribution in workerd', () => {
  afterEach(() => vi.restoreAllMocks());

  it('retains a legitimate request model on a /openai/v1/responses provider 401 without inferring responseMetadata.model', async () => {
    const promptCanary = 'private-quickstart-prompt-canary-9a3f';
    const result = await runGatewayProbe({
      path: '/openai/v1/responses',
      upstream: 'https://api.openai.com/v1/responses',
      requestBody: JSON.stringify({
        model: 'gpt-4.1-mini',
        input: [{ role: 'user', content: [{ type: 'input_text', text: promptCanary }] }],
      }),
      responseStatus: 401,
    });

    expect(result.response.status).toBe(401);
    expect(result.message.request).toMatchObject({
      provider: 'openai',
      model: 'gpt-4.1-mini',
    });
    expect(result.message.response.status).toBe(401);
    expect(result.message.responseMetadata).toBeUndefined();
    expect(result.message.tokens).toBeUndefined();
    expect(result.message.error).toMatchObject({
      type: 'invalid_request_error',
      code: 'invalid_api_key',
    });
    expect(result.serialized).not.toContain(promptCanary);
    expect(result.storedBodies?.requestBody).toContain(promptCanary);
  });

  it('preserves X-Trace-Flow-Omit-Body while retaining the sanitized request model on error', async () => {
    const promptCanary = 'omit-body-secret-prompt-canary-5b2c';
    const result = await runGatewayProbe({
      path: '/openai/v1/responses',
      upstream: 'https://api.openai.com/v1/responses',
      requestBody: JSON.stringify({
        model: 'gpt-4.1-mini',
        input: promptCanary,
      }),
      responseStatus: 401,
      omitBody: true,
    });

    expect(result.response.status).toBe(401);
    expect(result.envelope.body).toBeUndefined();
    expect(result.message.request).toMatchObject({
      provider: 'openai',
      model: 'gpt-4.1-mini',
    });
    expect(result.message.responseMetadata).toBeUndefined();
    expect(result.serialized).not.toContain(promptCanary);
  });

  it('retains a legitimate request model on an upstream fetch 502 failure', async () => {
    const result = await runGatewayProbe({
      path: '/openai/v1/responses',
      upstream: 'https://api.openai.com/v1/responses',
      requestBody: JSON.stringify({ model: 'gpt-4.1-mini', input: 'hello' }),
      upstreamError: new TypeError('upstream connection reset'),
    });

    expect(result.response.status).toBe(502);
    expect(result.message.request).toMatchObject({
      provider: 'openai',
      model: 'gpt-4.1-mini',
    });
    expect(result.message.response.status).toBe(502);
    expect(result.message.responseMetadata).toBeUndefined();
    expect(result.message.error).toEqual({
      type: 'upstream_fetch_error',
      message: 'Upstream request failed',
    });
  });

  it('keeps provider-returned response models on 200 responses and on mid-stream errors', async () => {
    const okResult = await runGatewayProbe({
      path: '/openai/v1/responses',
      upstream: 'https://api.openai.com/v1/responses',
      requestBody: JSON.stringify({ model: 'gpt-4.1-mini', input: 'hi' }),
      responseStatus: 200,
      responseBody: JSON.stringify({
        id: 'resp_1',
        object: 'response',
        model: 'gpt-4.1-mini-2025-04-14',
        usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
      }),
    });

    expect(okResult.message.request.model).toBe('gpt-4.1-mini-2025-04-14');
    expect(okResult.message.responseMetadata?.model).toBe('gpt-4.1-mini-2025-04-14');

    const streamFailAfterModel = await runGatewayProbe({
      path: '/anthropic/v1/messages',
      upstream: 'https://api.anthropic.com/v1/messages',
      requestBody: JSON.stringify({
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      }),
      responseStatus: 200,
      responseHeaders: { 'content-type': 'text/event-stream' },
      responseBody:
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-5-20250929","usage":{"input_tokens":12,"output_tokens":1}}}\n\n' +
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
    });

    expect(streamFailAfterModel.message.request.model).toBe('claude-sonnet-4-5-20250929');
    expect(streamFailAfterModel.message.responseMetadata?.model).toBe('claude-sonnet-4-5-20250929');
    expect(streamFailAfterModel.message.error).toEqual({
      type: 'overloaded_error',
      message: 'Overloaded',
    });
  });

  it('falls back to requested model on an SSE error that omits provider model metadata', async () => {
    const streamFailBeforeModel = await runGatewayProbe({
      path: '/anthropic/v1/messages',
      upstream: 'https://api.anthropic.com/v1/messages',
      requestBody: JSON.stringify({
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      }),
      responseStatus: 200,
      responseHeaders: { 'content-type': 'text/event-stream' },
      responseBody:
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
    });

    expect(streamFailBeforeModel.message.request.model).toBe('claude-sonnet-4-5');
    expect(streamFailBeforeModel.message.responseMetadata).toBeUndefined();
    expect(streamFailBeforeModel.message.error).toEqual({
      type: 'overloaded_error',
      message: 'Overloaded',
    });
  });

  it('does not infer request model on a 200 non-decision response when provider omits model metadata', async () => {
    const result = await runGatewayProbe({
      path: '/openai/v1/responses',
      upstream: 'https://api.openai.com/v1/responses',
      requestBody: JSON.stringify({ model: 'gpt-4.1-mini', input: 'hi' }),
      responseStatus: 200,
      responseBody: JSON.stringify({ id: 'resp_no_model', object: 'response' }),
    });

    expect(result.message.request.model).toBe('unknown');
    expect(result.message.responseMetadata?.model).toBeUndefined();
  });

  it.each([
    ['missing model field', JSON.stringify({ input: 'hi' })],
    ['nested model only', JSON.stringify({ metadata: { model: 'gpt-4.1-mini' }, input: 'hi' })],
    ['duplicate model key', '{"model":"gpt-4.1-mini","model":"gpt-4o"}'],
    ['non-string model', JSON.stringify({ model: 42 })],
    ['empty model', JSON.stringify({ model: '' })],
    ['whitespace model', JSON.stringify({ model: '   ' })],
    ['truncated json', '{"model":"gpt-4.1-mini"'],
    ['non-json body', 'plain-text-body'],
  ])('falls back to unknown for %s on provider 401', async (_label, requestBody) => {
    const result = await runGatewayProbe({
      requestBody,
      responseStatus: 401,
    });

    expect(result.message.request).toMatchObject({
      provider: 'openai',
      model: 'unknown',
    });
    expect(result.message.responseMetadata).toBeUndefined();
  });

  it('retains a Google URL-path model on provider 401 and upstream 502 without inferring responseMetadata', async () => {
    const body = JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }] });
    const google401 = await runGatewayProbe({
      path: '/google/v1beta/models/gemini-2.5-flash:generateContent',
      upstream:
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
      requestBody: body,
      responseStatus: 401,
    });

    expect(google401.response.status).toBe(401);
    expect(google401.message.request).toMatchObject({
      provider: 'google',
      model: 'gemini-2.5-flash',
    });
    expect(google401.message.responseMetadata).toBeUndefined();

    const google502 = await runGatewayProbe({
      path: '/google/v1beta/models/gemini-2.5-flash:generateContent',
      upstream:
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
      requestBody: body,
      upstreamError: new TypeError('google upstream reset'),
    });

    expect(google502.response.status).toBe(502);
    expect(google502.message.request).toMatchObject({
      provider: 'google',
      model: 'gemini-2.5-flash',
    });
    expect(google502.message.responseMetadata).toBeUndefined();

    const uuidModel = crypto.randomUUID();
    const googleUnsafe = await runGatewayProbe({
      path: `/google/v1beta/models/${uuidModel}:generateContent`,
      upstream: `https://generativelanguage.googleapis.com/v1beta/models/${uuidModel}:generateContent`,
      requestBody: body,
      responseStatus: 401,
      omitBody: true,
    });

    expect(googleUnsafe.message.request).toMatchObject({
      provider: 'google',
      model: 'unknown',
    });
    expect(googleUnsafe.message.responseMetadata).toBeUndefined();
  });

  it('completes durable capture with unknown model when a failed request has deeply nested JSON', async () => {
    const depth = 8_000;
    const nestedBody = `${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}`;
    const result = await runGatewayProbe({
      requestBody: nestedBody,
      responseStatus: 401,
      omitBody: true,
    });

    expect(result.response.status).toBe(401);
    expect(result.envelope.body).toBeUndefined();
    expect(result.message.request).toMatchObject({
      provider: 'openai',
      model: 'unknown',
    });
    expect(result.message.responseMetadata).toBeUndefined();
  });

  it.each([
    ['oversized model', 'm'.repeat(129)],
    ['multibyte oversized model', '😀'.repeat(65)],
    ['uuid trace-flow api key', crypto.randomUUID()],
    ['openai secret key', `sk-proj-${'a'.repeat(24)}`],
    ['anthropic secret key', `sk-ant-api03-${'b'.repeat(24)}`],
    ['trace-flow prefixed api key', `tf_${'c'.repeat(24)}`],
    ['stripe webhook secret', `whsec_${'w'.repeat(24)}`],
    ['xai api key', `xai-${'x'.repeat(24)}`],
    ['replicate token', `r8_${'r'.repeat(24)}`],
    ['gitlab token', `glpat-${'g'.repeat(24)}`],
    ['sendgrid key', `SG.${'s'.repeat(16)}.${'t'.repeat(24)}`],
    ['npm token', `npm_${'n'.repeat(24)}`],
    ['pypi token', `pypi-${'p'.repeat(24)}`],
    ['aws secret access key', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'],
    ['prefixed aws secret access key', 'models/wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'],
    ['github token', `ghp_${'d'.repeat(36)}`],
    ['jwt token', `eyJ${'e'.repeat(20)}.eyJ${'f'.repeat(20)}.sig123456`],
    ['url with credentials', 'https://user:supersecret@api.openai.com/v1'],
    ['basic auth token', 'Basic:dXNlcjpwYXNzd29yZA'],
    ['bearer colon token', 'Bearer:supersecrettoken123'],
    ['email address', 'alice.canary@example.com'],
    ['credit card number', '4242424242424242'],
    ['iban', 'DE89370400440532013000'],
    ['prefixed iban', 'openai/DE89370400440532013000'],
    ['compressed ipv6', '2001:db8::1'],
    ['uncompressed ipv6', '2001:0db8:85a3:0000:0000:8a2e:0370:7334'],
    ['bearer string', 'Bearer sk-secret-token-value-12345'],
    ['labeled secret', 'api_key:supersecretvalue'],
    ['newline injection', 'gpt-4.1-mini\nAuthorization: secret'],
  ])(
    'drops %s from failed-call attribution with zero leak into the envelope',
    async (_label, unsafeModel) => {
      const result = await runGatewayProbe({
        requestBody: JSON.stringify({ model: unsafeModel, input: 'hi' }),
        responseStatus: 401,
        omitBody: true,
      });

      expect(result.envelope.body).toBeUndefined();
      expect(result.message.request).toMatchObject({
        provider: 'openai',
        model: 'unknown',
      });
      expect(result.message.responseMetadata).toBeUndefined();
      expect(result.serialized).not.toContain(unsafeModel);
    },
  );
});
