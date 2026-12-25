import { axiomConfigFromEnv, createConvexLogger } from '@trace-flow/logging';

export interface KvConfig {
  accountId: string;
  apiToken: string;
  namespaceId: string;
}

function namespaceUrl(accountId: string, namespaceId: string): string {
  // The disposable local stack points this at scripts/dev/kv-bridge.ts.
  const apiBaseUrl = process.env.CLOUDFLARE_API_BASE_URL ?? 'https://api.cloudflare.com/client/v4';
  return `${apiBaseUrl}/accounts/${accountId}/storage/kv/namespaces/${namespaceId}`;
}

export function cloudflareKvValuesUrl(accountId: string, namespaceId: string): string {
  return `${namespaceUrl(accountId, namespaceId)}/values`;
}

export interface KvEntry {
  key: string;
  value: string;
  expiration_ttl?: number;
}

export const KV_BATCH_SIZE = 200;
const MAX_BULK_BYTES = 4 * 1024 * 1024;
const RETRY_DELAYS_MS = [30_000, 120_000, 360_000, 600_000];

class KvError extends Error {
  bulkDeletesConfirmed = false;

  constructor(
    readonly httpStatus: number | null,
    readonly retryable: boolean,
    readonly retryAfterMs = 0,
    message = httpStatus === null
      ? 'Cloudflare KV request did not complete'
      : `Cloudflare KV returned HTTP ${httpStatus}`,
  ) {
    super(message);
  }
}

export class CollectorCleanupError extends KvError {
  constructor(retryAfterMs = 0) {
    super(null, true, retryAfterMs, 'Cloudflare KV collector cleanup scheduling failed');
  }
}

// A partially applied write still needs a race check. If both operations fail, preserve
// Cloudflare's retry delay; a failed race check alone also requires a fresh reconciliation.
export async function reconcileKvWrite(
  write: Promise<unknown>,
  repair: (succeeded: boolean) => Promise<unknown>,
) {
  const [result] = await Promise.allSettled([write]);
  try {
    await repair(result.status === 'fulfilled');
  } catch (cause) {
    const retryable =
      result.status === 'rejected' && result.reason instanceof KvError && result.reason.retryable
        ? result.reason
        : undefined;
    if (cause instanceof CollectorCleanupError)
      throw new CollectorCleanupError(retryable?.retryAfterMs);
    if (retryable) throw retryable;
    const error = new KvError(null, true, 0, 'Cloudflare KV reconciliation check failed');
    // A failed race check doesn't undo deletions already confirmed by KV.
    error.bulkDeletesConfirmed =
      result.status === 'fulfilled' ||
      (result.reason instanceof KvError && result.reason.bulkDeletesConfirmed);
    throw error;
  }
  if (result.status === 'rejected') throw result.reason;
}

function retryAfterMs(response: Response): number {
  const header = response.headers.get('Retry-After')?.trim();
  if (!header || !/^\d+$/.test(header)) return 0;
  const ms = Number(header) * 1_000;
  return Number.isSafeInteger(ms) ? ms : 0;
}

interface KvRequest {
  method: 'GET' | 'PUT' | 'DELETE' | 'POST';
  body?: string;
  contentType?: string;
  allowNotFound?: boolean;
}

interface KvEntryBatch {
  count: number;
  body: string;
}

function* bulkBatches<T extends KvEntry | string>(entries: T[]): Generator<KvEntryBatch> {
  // Cloudflare permits 10,000 entries and 100 MB. Use smaller batches within Convex memory limits.
  // https://developers.cloudflare.com/api/kv/keys/methods/bulk-put/
  const encoder = new TextEncoder();
  let encoded: string[] = [];
  let bytes = 2;
  for (const entry of entries) {
    const json = JSON.stringify(entry);
    const size = encoder.encode(json).byteLength;
    if (size + 2 > MAX_BULK_BYTES) throw new Error('Cloudflare KV bulk entry is too large');
    if (encoded.length === KV_BATCH_SIZE || bytes + 1 + size > MAX_BULK_BYTES) {
      yield { count: encoded.length, body: `[${encoded.join(',')}]` };
      encoded = [];
      bytes = 2;
    }
    bytes += size + (encoded.length ? 1 : 0);
    encoded.push(json);
  }
  if (encoded.length) yield { count: encoded.length, body: `[${encoded.join(',')}]` };
}

export class CloudflareKvClient {
  calls = 0;
  httpStatus: number | null = null;

  private async request(config: KvConfig, url: URL, request: KvRequest): Promise<Response> {
    this.calls++;
    this.httpStatus = null;
    let response: Response;
    try {
      response = await fetch(url, {
        method: request.method,
        headers: {
          Authorization: `Bearer ${config.apiToken}`,
          ...(request.contentType ? { 'Content-Type': request.contentType } : {}),
        },
        body: request.body,
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      // Fetch errors can contain the key URL. Report only safe request metadata.
      throw new KvError(null, true);
    }
    const { status } = response;
    this.httpStatus = status;
    if (!response.ok && !(request.allowNotFound && status === 404)) {
      await response.body?.cancel().catch(() => undefined);
      throw new KvError(status, status === 429 || status >= 500, retryAfterMs(response));
    }
    return response;
  }

  async value(
    config: KvConfig,
    key: string,
    method: 'GET' | 'PUT' | 'DELETE',
    body?: string,
    expirationTtl?: number,
  ): Promise<Response> {
    const url = new URL(
      `${cloudflareKvValuesUrl(config.accountId, config.namespaceId)}/${encodeURIComponent(key)}`,
    );
    if (expirationTtl !== undefined) url.searchParams.set('expiration_ttl', String(expirationTtl));
    const response = await this.request(config, url, {
      method,
      body,
      contentType: method === 'PUT' ? 'text/plain' : undefined,
      allowNotFound: method !== 'PUT',
    });
    if (method !== 'GET') await response.body?.cancel().catch(() => undefined);
    return response;
  }

  async hasValue(config: KvConfig, key: string): Promise<boolean> {
    try {
      const response = await this.value(config, key, 'GET');
      await response.body?.cancel().catch(() => undefined);
      return response.ok;
    } catch (error) {
      if (error instanceof KvError && error.httpStatus !== null) return false;
      throw error;
    }
  }

  async bulkWrite(config: KvConfig, entries: KvEntry[]): Promise<void> {
    for (const { count, body } of bulkBatches(entries)) {
      await this.bulk(config, 'PUT', '/bulk', body, count);
    }
  }

  async bulkDelete(config: KvConfig, keys: string[]): Promise<void> {
    for (const { count, body } of bulkBatches(keys)) {
      await this.bulk(config, 'POST', '/bulk/delete', body, count);
    }
  }

  async reconcilePage(config: KvConfig, writes: KvEntry[], deletes: string[]): Promise<void> {
    // Each key has only one desired state. Attempt both sets before retrying the page.
    const results = await Promise.allSettled([
      this.bulkDelete(config, deletes),
      this.bulkWrite(config, writes),
    ]);
    const errors = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason as unknown] : [],
    );
    if (!errors.length) return;

    // Retrying rereads both sets. Respect the longest delay either operation requested.
    const retryable = errors.filter(
      (error): error is KvError => error instanceof KvError && error.retryable,
    );
    const error = retryable.sort((a, b) => b.retryAfterMs - a.retryAfterMs)[0] ?? errors[0];
    if (error instanceof KvError) {
      this.httpStatus = error.httpStatus;
      error.bulkDeletesConfirmed = results[0].status === 'fulfilled';
    }
    throw error;
  }

  private async bulk(
    config: KvConfig,
    method: 'PUT' | 'POST',
    path: string,
    body: string,
    count: number,
  ) {
    const response = await this.request(
      config,
      new URL(`${namespaceUrl(config.accountId, config.namespaceId)}${path}`),
      { method, body, contentType: 'application/json' },
    );
    const envelope = (await response.json().catch(() => null)) as {
      success?: boolean;
      result?: {
        successful_key_count?: number;
        unsuccessful_keys?: string[];
      };
    } | null;
    if (
      envelope?.success !== true ||
      (envelope.result?.successful_key_count !== undefined &&
        envelope.result.successful_key_count !== count) ||
      Boolean(envelope.result?.unsuccessful_keys?.length)
    ) {
      throw new KvError(
        response.status,
        true,
        retryAfterMs(response),
        'Cloudflare KV did not confirm all bulk operations',
      );
    }
  }
}

interface KvSyncRun {
  functionName: string;
  orgId?: string;
  keyKind: 'collector_credential' | 'subscription' | 'pricing' | 'openrouter_catalog';
  operation: 'write' | 'delete' | 'reconcile';
  includesRevocation?: boolean;
  retryCount?: number;
  scheduleRetry?: (delayMs: number, retryCount: number) => Promise<unknown>;
  client?: CloudflareKvClient;
}

export async function runCloudflareKvSync<T>(
  run: KvSyncRun,
  sync: (kv: CloudflareKvClient) => Promise<T>,
) {
  const kv = run.client ?? new CloudflareKvClient();
  const logger = createConvexLogger({
    service: 'convex',
    component: 'cloudflare-sync',
    convexFunction: run.functionName,
    axiom: axiomConfigFromEnv({
      AXIOM_TOKEN: process.env.AXIOM_TOKEN,
      AXIOM_DATASET: process.env.AXIOM_DATASET,
      AXIOM_DOMAIN: process.env.AXIOM_DOMAIN,
    }),
  });
  const retries = run.retryCount ?? 0;
  const fields = () => ({
    ...(run.orgId ? { orgId: run.orgId } : {}),
    keyKind: run.keyKind,
    operation: run.operation,
    attempt: retries + 1,
    httpStatus: kv.httpStatus,
    cloudflareApiCalls: kv.calls,
  });
  try {
    const result = await sync(kv);
    logger.info('convex.cloudflare_kv_sync_completed', fields());
    return result;
  } catch (error) {
    const baseDelay = RETRY_DELAYS_MS[retries];
    if (
      error instanceof KvError &&
      error.retryable &&
      baseDelay !== undefined &&
      run.scheduleRetry
    ) {
      const delayMs =
        Math.max(error.retryAfterMs, baseDelay) + Math.floor(Math.random() * baseDelay * 0.2);
      logger.warn('convex.cloudflare_kv_sync_retry', { ...fields(), delayMs });
      try {
        await run.scheduleRetry(delayMs, retries + 1);
        return undefined;
      } catch {
        logger.error('convex.cloudflare_kv_retry_schedule_failed', undefined, fields());
        throw new Error('Failed to schedule Cloudflare KV retry');
      }
    }
    const revocation =
      run.keyKind === 'collector_credential' &&
      (error instanceof CollectorCleanupError ||
        ((run.operation === 'delete' || run.includesRevocation === true) &&
          !(error instanceof KvError && error.bulkDeletesConfirmed)));
    logger.error(
      revocation
        ? 'convex.cloudflare_collector_revocation_failed'
        : 'convex.cloudflare_kv_sync_failed',
      undefined,
      {
        ...fields(),
        retryExhausted: error instanceof KvError && error.retryable && baseDelay === undefined,
      },
    );
    throw error;
  } finally {
    await logger.flush();
  }
}
