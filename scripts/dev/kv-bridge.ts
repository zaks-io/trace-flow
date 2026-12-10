/**
 * Stand-in for Cloudflare's KV REST API in the disposable local stack (local-stack.sh).
 *
 * Convex syncs API keys, subscriptions, Collector Credentials and model pricing to
 * Workers KV over Cloudflare's API. Local Workers read miniflare KV instead, so the
 * local Convex backend sends those writes here (CLOUDFLARE_API_BASE_URL). This Worker
 * binds each namespace as `KV_<namespace id>` and shares the Workers' persisted state.
 *
 * It implements only the value reads, writes and deletes Convex makes.
 */
interface KvNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

type Env = { KV_BRIDGE_TOKEN: string } & Record<string, unknown>;

const KV_PATH =
  /^\/accounts\/[^/]+\/storage\/kv\/namespaces\/([^/]+)\/(values\/(.+)|bulk(?:\/delete)?)$/;

function apiResponse(status: number, message?: string): Response {
  const errors = message ? [{ code: status, message }] : [];
  return Response.json({ success: status < 400, errors, messages: [], result: null }, { status });
}

async function bulkResponse<T extends { key: string }>(
  entries: T[],
  apply: (entry: T) => Promise<void>,
): Promise<Response> {
  const results = await Promise.allSettled(entries.map(apply));
  const unsuccessful = entries.filter((_, index) => results[index]?.status === 'rejected');
  return Response.json({
    success: true,
    errors: [],
    messages: [],
    result: {
      successful_key_count: entries.length - unsuccessful.length,
      unsuccessful_keys: unsuccessful.map(({ key }) => key),
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.headers.get('Authorization') !== `Bearer ${env.KV_BRIDGE_TOKEN}`) {
      return apiResponse(401, 'Authentication error');
    }
    const url = new URL(request.url);
    const match = KV_PATH.exec(url.pathname);
    const kv = match ? (env[`KV_${match[1]}`] as KvNamespace | undefined) : undefined;
    if (!match || !kv) return apiResponse(404, 'Unknown namespace or route');
    if (match[2] === 'bulk' && request.method === 'PUT') {
      const writes = (await request.json()) as {
        key: string;
        value: string;
        expiration_ttl?: number;
      }[];
      return bulkResponse(writes, ({ key, value, expiration_ttl }) =>
        kv.put(
          key,
          value,
          expiration_ttl === undefined ? undefined : { expirationTtl: expiration_ttl },
        ),
      );
    }
    if (match[2] === 'bulk/delete' && request.method === 'POST') {
      const keys = (await request.json()) as string[];
      return bulkResponse(
        keys.map((key) => ({ key })),
        ({ key }) => kv.delete(key),
      );
    }
    if (!match[3]) {
      console.warn('KV bridge rejected bulk request', { route: match[2], method: request.method });
      return apiResponse(405, 'Method not allowed');
    }
    const key = decodeURIComponent(match[3]);

    switch (request.method) {
      case 'GET': {
        const value = await kv.get(key);
        return value === null ? apiResponse(404, 'key not found') : new Response(value);
      }
      case 'PUT': {
        const ttl = url.searchParams.get('expiration_ttl');
        await kv.put(
          key,
          await request.text(),
          ttl === null ? undefined : { expirationTtl: Number(ttl) },
        );
        return apiResponse(200);
      }
      case 'DELETE':
        await kv.delete(key);
        return apiResponse(200);
      default:
        return apiResponse(405, 'Method not allowed');
    }
  },
};
