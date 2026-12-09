import { internalTraceHeaders } from '@trace-flow/utils/sentry-tracing';

type PipesAuthorizationUnavailableReason =
  'timeout' | 'network_error' | 'http_error' | 'malformed_response';

export type PipesAuthorization =
  | { kind: 'allowed'; token: string; expiresAt: number }
  | { kind: 'denied' }
  | { kind: 'unavailable'; reason: PipesAuthorizationUnavailableReason; status?: number };

/**
 * Every Pipes API request waits on Convex authorization, so a stalled control plane
 * must fail fast into the 503 + Retry-After path instead of hanging Worker connections.
 */
const AUTHORIZE_TIMEOUT_MS = 5_000;

export async function authorizePipesQuery(
  env: { CONVEX_SITE_URL: string; PIPES_API_SHARED_SECRET: string },
  grant: string,
  pipe: string,
): Promise<PipesAuthorization> {
  const signal = AbortSignal.timeout(AUTHORIZE_TIMEOUT_MS);
  try {
    const response = await fetch(`${env.CONVEX_SITE_URL}/worker/authorize-pipes-query`, {
      method: 'POST',
      headers: internalTraceHeaders({
        Authorization: `Bearer ${env.PIPES_API_SHARED_SECRET}`,
        'Content-Type': 'application/json',
      }),
      body: JSON.stringify({ grant, pipe }),
      signal,
    });
    if (!response.ok) {
      return { kind: 'unavailable', reason: 'http_error', status: response.status };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      // The timeout also covers a body that stalls after response headers arrive.
      return {
        kind: 'unavailable',
        reason: signal.aborted ? 'timeout' : 'malformed_response',
      };
    }
    if (!body || typeof body !== 'object' || !('authorized' in body)) {
      return { kind: 'unavailable', reason: 'malformed_response' };
    }
    if (body.authorized === false) return { kind: 'denied' };
    if (
      body.authorized === true &&
      'token' in body &&
      typeof body.token === 'string' &&
      'expiresAt' in body &&
      typeof body.expiresAt === 'number'
    ) {
      return { kind: 'allowed', token: body.token, expiresAt: body.expiresAt };
    }
    return { kind: 'unavailable', reason: 'malformed_response' };
  } catch (error) {
    const timedOut =
      signal.aborted || (error instanceof DOMException && error.name === 'TimeoutError');
    return { kind: 'unavailable', reason: timedOut ? 'timeout' : 'network_error' };
  }
}
