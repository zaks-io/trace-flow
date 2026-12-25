import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import {
  isEncryptedStoredBodiesPayload,
  type StoredBodiesPayload,
  type TraceDeliveryEnvelope,
} from '@trace-flow/types';
import { isTraceDeliveryEnvelope } from '@trace-flow/utils';
import { decryptStoredBodyPayload } from '@trace-flow/utils';
import { authorizeApiKeyRequest, mockUpstream } from './api-key-authorization.test-support';

const WAIT_UNTIL_DELAY = 100;
const TEST_BODY_ENCRYPTION_ROOT_KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const waitForAsyncOps = () => new Promise((resolve) => setTimeout(resolve, WAIT_UNTIL_DELAY));

async function decryptStoredBodiesObject(object: R2ObjectBody): Promise<StoredBodiesPayload> {
  return decryptStoredBodiesEnvelope(await object.text());
}

async function decryptStoredBodiesEnvelope(serialized: string): Promise<StoredBodiesPayload> {
  const parsed: unknown = JSON.parse(serialized);
  if (!isTraceDeliveryEnvelope(parsed) || !parsed.body) {
    throw new Error('Expected trace delivery with encrypted bodies');
  }
  const delivery: TraceDeliveryEnvelope = parsed;
  const deliveryBody = delivery.body;
  if (!deliveryBody || !isEncryptedStoredBodiesPayload(deliveryBody.encryptedPayload)) {
    throw new Error('Expected encrypted stored body payload');
  }

  return JSON.parse(
    await decryptStoredBodyPayload(deliveryBody.encryptedPayload, {
      rootKeyBase64: TEST_BODY_ENCRYPTION_ROOT_KEY,
      orgId: deliveryBody.orgId,
      objectKey: deliveryBody.key,
    }),
  ) as StoredBodiesPayload;
}

async function setupValidApiKey(key: string, orgId = 'org-test-123'): Promise<void> {
  const keyData = {
    expiresAt: Date.now() + 86400000,
    createdAt: Date.now(),
    orgId,
  };
  await env.API_KEYS.put(key, JSON.stringify(keyData));

  // Set up subscription config so usage checks pass
  const subConfig = {
    tier: 'pro',
    status: 'active',
    monthlyUnits: 100000,
    addonUnits: 0,
  };
  await env.API_KEYS.put(`sub:${orgId}`, JSON.stringify(subConfig));
}

describe('Proxy Worker Integration', () => {
  beforeEach(() => {
    // Default to throwing on any network access (replaces
    // fetchMock.disableNetConnect()); tests install matched mocks via
    // mockUpstream() which overrides this implementation.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      const authorization = await authorizeApiKeyRequest(req.clone());
      if (authorization) return authorization;
      throw new Error(`unexpected fetch: ${req.method} ${req.url}`);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Authentication', () => {
    it('should return 401 when API key is missing', async () => {
      const res = await SELF.fetch('http://localhost/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
      });

      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body).toHaveProperty('error', 'Missing API key');
    });
  });

  describe('Route Validation', () => {
    it('should return 404 for invalid route', async () => {
      await setupValidApiKey('test-key');

      const res = await SELF.fetch('http://localhost/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Trace-Flow-Api-Key': 'test-key',
        },
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body).toHaveProperty('error', 'Invalid route');
    });

    it('should return 404 for unknown provider', async () => {
      await setupValidApiKey('test-key');

      const res = await SELF.fetch('http://localhost/unknown/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Trace-Flow-Api-Key': 'test-key',
        },
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body).toHaveProperty('error', 'Invalid route');
    });
  });

  describe('CORS', () => {
    it('should not include CORS headers (server-to-server only)', async () => {
      const res = await SELF.fetch('http://localhost/', {
        method: 'OPTIONS',
        headers: {
          Origin: 'http://example.com',
        },
      });

      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    });
  });

  describe('Proxy Requests', () => {
    it('should proxy successful non-streaming request to OpenAI', async () => {
      await setupValidApiKey('test-key');

      const mockResponse = {
        id: 'chatcmpl-123',
        choices: [{ message: { content: 'Hello!' } }],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 20,
          total_tokens: 30,
        },
      };

      mockUpstream(
        {
          method: 'POST',
          origin: 'https://api.openai.com',
          pathname: '/v1/chat/completions',
        },
        200,
        JSON.stringify(mockResponse),
        { headers: { 'Content-Type': 'application/json' } },
      );

      const res = await SELF.fetch('http://localhost/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Trace-Flow-Api-Key': 'test-key',
          Authorization: 'Bearer openai-key',
        },
        body: JSON.stringify({ model: 'gpt-4', messages: [] }),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('X-Trace-Flow-Recording')).toBe('true');
      const body = await res.json();
      expect(body).toEqual(mockResponse);

      // Wait for async operations (waitUntil)
      await waitForAsyncOps();

      // Verify R2 storage
      const stored = await env.STORAGE.list({ prefix: 'trace-deliveries/' });
      expect(stored.objects.length).toBeGreaterThanOrEqual(1);
    });

    it('should return unredacted LLM JSON to client but redact PII in R2 bodies', async () => {
      await setupValidApiKey('test-key-pii-json');

      const secretEmail = 'leaky-user@example.com';
      const secretIp = '192.168.1.99';
      const secretCard = '4242424242424242';
      const requestEmail = 'request-pii@example.com';

      const mockResponse = {
        id: 'chatcmpl-pii',
        choices: [
          {
            message: {
              content: `Reply to ${secretEmail} from ${secretIp} cc ${secretCard}`,
            },
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      };

      const keysBefore = new Set(
        (await env.STORAGE.list({ prefix: 'trace-deliveries/' })).objects.map((o) => o.key),
      );

      mockUpstream(
        {
          method: 'POST',
          origin: 'https://api.openai.com',
          pathname: '/v1/chat/completions',
        },
        200,
        JSON.stringify(mockResponse),
        { headers: { 'Content-Type': 'application/json' } },
      );

      const res = await SELF.fetch('http://localhost/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Trace-Flow-Api-Key': 'test-key-pii-json',
        },
        body: JSON.stringify({
          model: 'gpt-4',
          messages: [{ role: 'user', content: `Question from ${requestEmail}` }],
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual(mockResponse);
      expect(JSON.stringify(body)).toContain(secretEmail);
      expect(JSON.stringify(body)).toContain(secretIp);

      await waitForAsyncOps();

      const after = await env.STORAGE.list({ prefix: 'trace-deliveries/' });
      const newKey = after.objects.find((o) => !keysBefore.has(o.key))?.key;
      if (!newKey) throw new Error('expected a new R2 bodies object for this request');

      const obj = await env.STORAGE.get(newKey);
      if (!obj) throw new Error('expected the new R2 bodies object to exist');
      const stored = await decryptStoredBodiesObject(obj);

      expect(stored.requestBody).not.toContain(requestEmail);
      expect(stored.requestBody).toContain('[REDACTED]');
      expect(stored.responseBody).not.toContain(secretEmail);
      expect(stored.responseBody).not.toContain(secretIp);
      expect(stored.responseBody).not.toContain(secretCard);
      expect(stored.responseBody).toContain('[REDACTED]');
    });

    it('should return unredacted SSE stream to client but redact PII in R2 bodies', async () => {
      await setupValidApiKey('test-key-pii-sse');

      const secretEmail = 'stream-leak@example.com';
      const requestEmail = 'sse-request-pii@example.com';
      const eventCanary = 'sse-envelope-event-canary-8d7e';
      const reasoningCanary = 'sse-envelope-reasoning-canary-4c2a';
      const refusalCanary = 'sse-envelope-refusal-canary-91bf';
      const sseBody =
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                content: `${secretEmail} ${eventCanary}`,
                reasoning: reasoningCanary,
                refusal: refusalCanary,
              },
            },
          ],
        })}\n\n` + 'data: [DONE]\n\n';

      const keysBefore = new Set(
        (await env.STORAGE.list({ prefix: 'trace-deliveries/' })).objects.map((o) => o.key),
      );

      mockUpstream(
        {
          method: 'POST',
          origin: 'https://api.openai.com',
          pathname: '/v1/chat/completions',
        },
        200,
        sseBody,
        { headers: { 'Content-Type': 'text/event-stream' } },
      );

      const res = await SELF.fetch('http://localhost/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Trace-Flow-Api-Key': 'test-key-pii-sse',
        },
        body: JSON.stringify({
          model: 'gpt-4',
          messages: [{ role: 'user', content: requestEmail }],
          stream: true,
        }),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toContain('text/event-stream');
      const text = await res.text();
      expect(text).toContain(secretEmail);
      expect(text).toContain(eventCanary);

      await waitForAsyncOps();

      const after = await env.STORAGE.list({ prefix: 'trace-deliveries/' });
      const newKey = after.objects.find((o) => !keysBefore.has(o.key))?.key;
      if (!newKey) throw new Error('expected a new R2 bodies object for this request');

      const obj = await env.STORAGE.get(newKey);
      if (!obj) throw new Error('expected the new R2 bodies object to exist');
      const serializedEnvelope = await obj.text();
      expect(serializedEnvelope).not.toContain(secretEmail);
      expect(serializedEnvelope).not.toContain(eventCanary);
      expect(serializedEnvelope).not.toContain(reasoningCanary);
      expect(serializedEnvelope).not.toContain(refusalCanary);

      const envelope = JSON.parse(serializedEnvelope) as TraceDeliveryEnvelope;
      expect(envelope.message).toMatchObject({
        responseMetadata: { hasReasoning: true, hasRefusal: true },
      });
      if (!('responseMetadata' in envelope.message)) {
        throw new Error('Expected LLM response metadata');
      }
      expect(envelope.message.responseMetadata).not.toHaveProperty('reasoning');
      expect(envelope.message.responseMetadata).not.toHaveProperty('refusal');
      const stored = await decryptStoredBodiesEnvelope(serializedEnvelope);

      expect(stored.requestBody).not.toContain(requestEmail);
      expect(stored.requestBody).toContain('[REDACTED]');
      expect(stored.responseBody).not.toContain(secretEmail);
      expect(stored.responseBody).toContain('[REDACTED]');
      expect(stored.responseBody).toContain(eventCanary);
      expect(stored.responseBody).toContain(reasoningCanary);
      expect(stored.responseBody).toContain(refusalCanary);
    });
  });

  describe('Soft Enforcement', () => {
    it('should proxy request and set recording=false when usage is exceeded', async () => {
      const key = 'usage-exceeded-key';
      const orgId = 'org-exhausted';
      const keyData = {
        expiresAt: Date.now() + 86400000,
        createdAt: Date.now(),
        orgId,
      };
      await env.API_KEYS.put(key, JSON.stringify(keyData));

      const subConfig = {
        tier: 'hobby',
        status: 'active',
        monthlyUnits: 0,
        addonUnits: 0,
      };
      await env.API_KEYS.put(`sub:${orgId}`, JSON.stringify(subConfig));

      // Clear any existing storage so the no-storage assertion is exact.
      const existingObjects = await env.STORAGE.list();
      for (const obj of existingObjects.objects) {
        await env.STORAGE.delete(obj.key);
      }

      const mockResponse = { id: 'chatcmpl-123', choices: [{ message: { content: 'Hello!' } }] };

      mockUpstream(
        {
          method: 'POST',
          origin: 'https://api.openai.com',
          pathname: '/v1/chat/completions',
        },
        200,
        JSON.stringify(mockResponse),
        { headers: { 'Content-Type': 'application/json' } },
      );

      const res = await SELF.fetch('http://localhost/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Trace-Flow-Api-Key': key,
          Authorization: 'Bearer openai-key',
        },
        body: JSON.stringify({ model: 'gpt-4', messages: [] }),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('X-Trace-Flow-Recording')).toBe('false');
      expect(res.headers.get('X-Trace-Flow-Recording-Reason')).toBe('exceeded');

      const body = await res.json();
      expect(body).toEqual(mockResponse);

      await waitForAsyncOps();

      // No R2 storage should happen when not recording
      const stored = await env.STORAGE.list({ prefix: 'trace-deliveries/' });
      expect(stored.objects.length).toBe(0);
    });

    it.each([
      [
        'suspended',
        JSON.stringify({ tier: 'pro', status: 'suspended', monthlyUnits: 100000, addonUnits: 0 }),
        'suspended',
      ],
      [
        'canceled',
        JSON.stringify({ tier: 'pro', status: 'canceled', monthlyUnits: 100000, addonUnits: 0 }),
        'canceled',
      ],
      ['corrupt', 'not valid json', 'no_subscription'],
    ])(
      'should proxy request with recording=false when subscription KV is %s',
      async (label, subValue, expectedReason) => {
        const key = `${label}-sub-key`;
        const orgId = `org-${label}-sub`;
        await env.API_KEYS.put(
          key,
          JSON.stringify({ expiresAt: Date.now() + 86400000, createdAt: Date.now(), orgId }),
        );
        await env.API_KEYS.put(`sub:${orgId}`, subValue);

        mockUpstream(
          {
            method: 'POST',
            origin: 'https://api.openai.com',
            pathname: '/v1/chat/completions',
          },
          200,
          JSON.stringify({ id: `chatcmpl-${label}`, choices: [{ message: { content: 'Hi!' } }] }),
          { headers: { 'Content-Type': 'application/json' } },
        );

        const res = await SELF.fetch('http://localhost/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Trace-Flow-Api-Key': key,
            Authorization: 'Bearer openai-key',
          },
          body: JSON.stringify({ model: 'gpt-4', messages: [] }),
        });

        expect(res.status).toBe(200);
        expect(res.headers.get('X-Trace-Flow-Recording')).toBe('false');
        expect(res.headers.get('X-Trace-Flow-Recording-Reason')).toBe(expectedReason);
        await waitForAsyncOps();
      },
    );
  });

  describe('Body Omission', () => {
    it("should not store bodies when X-Trace-Flow-Omit-Body is 'true'", async () => {
      await setupValidApiKey('test-key');

      // Clear any existing storage
      const existingObjects = await env.STORAGE.list();
      for (const obj of existingObjects.objects) {
        await env.STORAGE.delete(obj.key);
      }

      const mockResponse = {
        id: 'chatcmpl-123',
        choices: [{ message: { content: 'Hello!' } }],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
      };

      mockUpstream(
        {
          method: 'POST',
          origin: 'https://api.openai.com',
          pathname: '/v1/chat/completions',
        },
        200,
        JSON.stringify(mockResponse),
        { headers: { 'Content-Type': 'application/json' } },
      );

      const res = await SELF.fetch('http://localhost/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Trace-Flow-Api-Key': 'test-key',
          'X-Trace-Flow-Omit-Body': 'true',
          Authorization: 'Bearer openai-key',
        },
        body: JSON.stringify({ model: 'gpt-4', messages: [] }),
      });

      expect(res.status).toBe(200);

      await waitForAsyncOps();

      const stored = await env.STORAGE.list({ prefix: 'trace-deliveries/' });
      expect(stored.objects).toHaveLength(1);
      const delivery = await env.STORAGE.get(stored.objects[0]!.key);
      const envelope: unknown = await delivery?.json();
      expect(isTraceDeliveryEnvelope(envelope)).toBe(true);
      expect((envelope as TraceDeliveryEnvelope).body).toBeUndefined();
    });
  });
});
