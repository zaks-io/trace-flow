import { internalTraceHeaders } from '@trace-flow/utils/sentry-tracing';
import { RETENTION_DAYS } from '@trace-flow/types';
import type { VerifiedBodyAccessToken } from './body-access-token';

type BodyAuthorizationUnavailableReason =
  'timeout' | 'network_error' | 'http_error' | 'malformed_response';

export type BodyAuthorizationResult =
  | { retentionDays: number }
  | 'denied'
  | { unavailable: BodyAuthorizationUnavailableReason; status?: number };

/**
 * Every body read rechecks access with Convex, so a stalled control plane must
 * fail fast into the 503 + Retry-After path instead of hanging Worker connections.
 */
const AUTHORIZE_TIMEOUT_MS = 5_000;

export async function authorizeBodyAccess(
  env: { CONVEX_SITE_URL: string; BODY_ACCESS_JWT_SECRET: string },
  claims: VerifiedBodyAccessToken,
): Promise<BodyAuthorizationResult> {
  const signal = AbortSignal.timeout(AUTHORIZE_TIMEOUT_MS);
  try {
    const response = await fetch(`${env.CONVEX_SITE_URL}/worker/authorize-body-access`, {
      method: 'POST',
      headers: internalTraceHeaders({
        Authorization: `Bearer ${env.BODY_ACCESS_JWT_SECRET}`,
        'Content-Type': 'application/json',
      }),
      body: JSON.stringify({
        sub: claims.sub,
        userId: claims.userId,
        orgId: claims.orgId,
      }),
      signal,
    });
    if (!response.ok) return { unavailable: 'http_error', status: response.status };
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      // The timeout also covers a body that stalls after response headers arrive.
      return { unavailable: signal.aborted ? 'timeout' : 'malformed_response' };
    }
    if (!body || typeof body !== 'object' || !('authorized' in body)) {
      return { unavailable: 'malformed_response' };
    }
    if (
      body.authorized === true &&
      'retentionDays' in body &&
      typeof body.retentionDays === 'number' &&
      Object.values<number>(RETENTION_DAYS).includes(body.retentionDays)
    ) {
      return { retentionDays: body.retentionDays };
    }
    if (body.authorized === false) return 'denied';
    return { unavailable: 'malformed_response' };
  } catch (error) {
    const timedOut =
      signal.aborted || (error instanceof DOMException && error.name === 'TimeoutError');
    return { unavailable: timedOut ? 'timeout' : 'network_error' };
  }
}
