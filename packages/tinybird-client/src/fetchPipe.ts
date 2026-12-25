import type { Scope } from '@sentry/core';
import { TinybirdAuthError, TinybirdQueryError } from './errors';
import {
  finishTinybirdQuerySpan,
  recordTinybirdResponse,
  recordTinybirdStatistics,
  startTinybirdQuerySpan,
} from './tracing';

export type PipeParam = string | number | boolean | undefined;

export interface FetchPipeOptions<T = unknown> {
  baseUrl: string;
  token: string;
  pipe: string;
  params?: Record<string, PipeParam>;
  /**
   * POST sends params as a form body for values too long for a URL, such as large Array parameters.
   * https://www.tinybird.co/docs/forward/work-with-data/publish-data/endpoints (414 errors)
   */
  method?: 'GET' | 'POST';
  /** When true (default), a 403 response throws TinybirdAuthError and caller can retry with a fresh token. */
  retry?: boolean;
  /** Optional zod-style validator. When present, each row in `data` is parsed. */
  schema?: { parse(value: unknown): T };
  /** Recovery decisions require an explicit data array; a malformed response is not an empty result. */
  requireData?: boolean;
  /** Explicit Sentry scope for runtimes where request scopes are not globally active. */
  sentryScope?: Scope;
  /** Optional abort signal to bound request duration. */
  signal?: AbortSignal;
}

interface PipeResponse {
  data?: unknown[];
}

function pipeParams(params: Record<string, PipeParam> = {}): URLSearchParams {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      search.set(key, String(value));
    }
  }
  return search;
}

async function fetchOnce<T>(opts: FetchPipeOptions<T>): Promise<T[]> {
  const span = startTinybirdQuerySpan({
    baseUrl: opts.baseUrl,
    pipe: opts.pipe,
    sentryScope: opts.sentryScope,
  });
  let succeeded = false;

  try {
    const url = new URL(`${opts.baseUrl}/v0/pipes/${opts.pipe}.json`);
    const params = pipeParams(opts.params);
    const post = opts.method === 'POST';
    if (!post) url.search = params.toString();
    const response = await fetch(url.toString(), {
      method: post ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${opts.token}` },
      ...(post ? { body: params } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    recordTinybirdResponse(span, response);

    if (!response.ok) {
      const errorText = await response.text();
      const message = `Tinybird pipe ${opts.pipe} failed: ${response.status} - ${errorText}`;
      if (response.status === 403) {
        throw new TinybirdAuthError(message);
      }
      throw new TinybirdQueryError(message, response.status);
    }

    const body: PipeResponse = await response.json();
    if (opts.requireData && !Array.isArray(body.data)) {
      throw new TinybirdQueryError(`Tinybird pipe ${opts.pipe} response has no data array`, 502);
    }
    recordTinybirdStatistics(span, body);
    const rows = body.data ?? [];
    const schema = opts.schema;
    const result = schema ? rows.map((row) => schema.parse(row)) : (rows as T[]);
    succeeded = true;
    return result;
  } finally {
    finishTinybirdQuerySpan(span, succeeded);
  }
}

/**
 * Bearer-token fetch against a Tinybird Pipe endpoint.
 *
 * Token minting is intentionally NOT handled here — admin secrets live in Convex.
 * Callers obtain a JWT (web via `useAction(api.integrations.tinybird.generateWebReadToken)`,
 * MCP via `ctx.runAction(internal.integrations.tinybird.generateTokenInternal)`),
 * then pass it in.
 *
 * `retry: true` (default) surfaces 403 as TinybirdAuthError so callers with a token
 * cache can evict and call again. `retry: false` collapses 403 into TinybirdQueryError.
 */
export async function fetchPipe<T = unknown>(opts: FetchPipeOptions<T>): Promise<T[]> {
  if (opts.retry === false) {
    try {
      return await fetchOnce(opts);
    } catch (err) {
      if (err instanceof TinybirdAuthError) {
        throw new TinybirdQueryError(err.message, 403);
      }
      throw err;
    }
  }
  return fetchOnce(opts);
}
