import { internalTraceHeaders } from '@trace-flow/utils/sentry-tracing';

/**
 * Queries the org's UsageTracker Durable Object for which provisional OTLP delivery keys were
 * atomically accepted during quota evaluation. Throws on transport, HTTP, or schema errors so
 * callers fail closed instead of misclassifying pending envelopes.
 */
export async function checkProvisionalDeliveriesAccepted(
  usageTracker: DurableObjectNamespace,
  orgId: string,
  keys: string[],
): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const doId = usageTracker.idFromName(orgId);
  const stub = usageTracker.get(doId);
  const response = await stub.fetch(
    new Request('http://do/provisional-status', {
      method: 'POST',
      headers: internalTraceHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ orgId, keys }),
    }),
  );
  if (!response.ok) {
    throw new Error(`Provisional delivery status check failed: HTTP ${response.status}`);
  }
  const body: unknown = await response.json();
  if (
    !body ||
    typeof body !== 'object' ||
    !('acceptedKeys' in body) ||
    !Array.isArray(body.acceptedKeys) ||
    !body.acceptedKeys.every((key): key is string => typeof key === 'string')
  ) {
    throw new Error('Malformed provisional delivery status response');
  }
  return new Set(body.acceptedKeys);
}

/**
 * Removes an accepted provisional OTLP delivery key from the org's UsageTracker Durable Object
 * when the export was not durably acknowledged (for example, an ambiguous R2 write or DO RPC error).
 */
export async function revokeProvisionalDelivery(
  usageTracker: DurableObjectNamespace,
  orgId: string,
  key: string,
): Promise<void> {
  const doId = usageTracker.idFromName(orgId);
  const stub = usageTracker.get(doId);
  const response = await stub.fetch(
    new Request('http://do/provisional-revoke', {
      method: 'POST',
      headers: internalTraceHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ orgId, key }),
    }),
  );
  if (!response.ok) {
    throw new Error(`Provisional delivery revoke failed: HTTP ${response.status}`);
  }
  await response.arrayBuffer();
}
