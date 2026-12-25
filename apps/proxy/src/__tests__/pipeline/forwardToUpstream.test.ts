import { Context } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveRoute } from '@trace-flow/llm-providers';
import type { ProxyEnv } from '../../context';
import {
  buildUpstreamHeaders,
  forwardToUpstream,
  UpstreamFetchError,
} from '../../pipeline/forwardToUpstream';
import type { ValidatedRequest } from '../../pipeline/validateRequest';

describe('forwardToUpstream', () => {
  const targetUrl = 'https://api.openai.com/v1/chat/completions';
  const query = '?key=secret-value&flag=a%2Bb&flag=c';
  const context = new Context<{ Bindings: ProxyEnv }>(
    new Request(`https://gateway.trace-flow.dev/openai/v1/chat/completions${query}#frag`),
  );
  const validated = {
    route: resolveRoute('/openai/v1/chat/completions')!,
    requestBody: new ArrayBuffer(0),
  } as ValidatedRequest;

  afterEach(() => vi.restoreAllMocks());

  it('sends the original query upstream and returns a scrubbed target URL', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());

    const exchange = await forwardToUpstream(context, validated);

    expect(fetch).toHaveBeenCalledWith(`${targetUrl}${query}`, expect.anything());
    expect(exchange.targetUrl).toBe(targetUrl);
  });

  it('uses the scrubbed target URL when fetch fails', async () => {
    const cause = new TypeError('Network failure');
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(cause);

    const exchange = forwardToUpstream(context, validated);

    await expect(exchange).rejects.toBeInstanceOf(UpstreamFetchError);
    await expect(exchange).rejects.toMatchObject({ exchange: { targetUrl } });
    expect(fetch).toHaveBeenCalledWith(`${targetUrl}${query}`, expect.anything());
  });
});

describe('buildUpstreamHeaders', () => {
  it('keeps provider credentials and request semantics', () => {
    const headers = buildUpstreamHeaders(
      new Headers({
        authorization: 'Bearer sk-test',
        'x-api-key': 'sk-ant',
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        'http-referer': 'https://app.example',
      }),
    );
    expect(Object.fromEntries(headers)).toEqual({
      authorization: 'Bearer sk-test',
      'x-api-key': 'sk-ant',
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
      'http-referer': 'https://app.example',
    });
  });

  it('strips proxy, trace context, hop-by-hop, and caller network headers', () => {
    const headers = buildUpstreamHeaders(
      new Headers({
        'x-trace-flow-api-key': 'tf_key',
        'x-trace-flow-omit-body': 'true',
        traceparent: '00-abc-def-01',
        tracestate: 'vendor=value',
        'sentry-trace': '11111111111111111111111111111111-2222222222222222-1',
        baggage: 'a=b',
        host: 'proxy.example',
        'content-length': '10',
        'proxy-authorization': 'Basic x',
        'keep-alive': 'timeout=5',
        'cf-connecting-ip': '203.0.113.9',
        'cf-ipcountry': 'US',
        'x-forwarded-for': '203.0.113.9',
        'x-forwarded-proto': 'https',
        'x-real-ip': '203.0.113.9',
        'true-client-ip': '203.0.113.9',
        forwarded: 'for=203.0.113.9',
        'content-type': 'application/json',
      }),
    );
    expect(Object.fromEntries(headers)).toEqual({ 'content-type': 'application/json' });
  });
});
