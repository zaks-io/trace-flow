import { readFile } from 'node:fs/promises';
import {
  COLLECTOR_CREDS_NAMESPACE_ID,
  TINYBIRD_HOST,
  previewBuckets,
  previewConvexSite,
  previewQueues,
  previewWorkerName,
  previewWorkers,
} from './preview-workers.mjs';

const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4';
const TINYBIRD_WORKSPACE = 'trace_flow_preview';
const FOUR_DAYS_SECONDS = 4 * 24 * 60 * 60;
const CLOUDFLARE_VERSION_NOT_DEPLOYED_CODES = new Set([10214, 10215]);
export const RETIRED_PREVIEW_WEB_SECRETS = ['BODY_ACCESS_JWT_SECRET'];
const namespaceVariables = {
  PREVIEW_API_KEYS_NAMESPACE_ID: 'trace-flow-api-keys-preview',
  PREVIEW_MODEL_PRICING_NAMESPACE_ID: 'trace-flow-model-pricing-preview',
};

function required(env, key, pattern = /\S/) {
  const value = env[key];
  if (!pattern.test(value ?? '')) throw new Error(`${key} is missing or invalid`);
  return value;
}

export function previewCloudflare(env = process.env, fetchImpl = fetch) {
  const account = required(env, 'CLOUDFLARE_ACCOUNT_ID', /^[0-9a-f]{32}$/);
  const token = required(env, 'CLOUDFLARE_API_TOKEN');
  return async function get(path) {
    const response = await fetchImpl(`${CLOUDFLARE_API}/accounts/${account}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
    });
    if (!response.ok) throw new Error(`Cloudflare GET ${path} failed: HTTP ${response.status}`);
    const body = await response.json();
    if (!body.success) throw new Error(`Cloudflare GET ${path} failed`);
    return body.result;
  };
}

export async function checkPreviewCloudflare(env, get = previewCloudflare(env)) {
  const namespaces = Object.entries(namespaceVariables).map(([variable, title]) => ({
    id: required(env, variable, /^[0-9a-f]{32}$/),
    title,
  }));
  namespaces.push({ id: COLLECTOR_CREDS_NAMESPACE_ID });
  if (new Set(namespaces.map(({ id }) => id)).size !== namespaces.length) {
    throw new Error('Preview KV bindings require distinct namespaces');
  }
  for (const { id, title } of namespaces) {
    const actual = await get(`/storage/kv/namespaces/${id}`);
    if (actual?.id !== id || (title && actual.title !== title)) {
      throw new Error(`Missing Preview KV namespace ${title ?? 'COLLECTOR_CREDS'}`);
    }
  }

  for (const bucket of previewBuckets) {
    if ((await get(`/r2/buckets/${bucket}`))?.name !== bucket) {
      throw new Error(`Missing Preview R2 bucket ${bucket}`);
    }
  }

  for (const name of previewQueues) {
    // Wrangler also resolves queues via the Cloudflare name filter.
    const listing = await get(`/queues?name=${name}`);
    const matches = listing.filter((queue) => queue.queue_name === name);
    if (matches.length !== 1) throw new Error(`Expected one Preview queue ${name}`);
    const [queue] = matches;
    const producers = Object.entries(previewWorkers)
      .filter(([, worker]) => Object.values(worker.producers ?? {}).includes(name))
      .map(([app]) => previewWorkerName(app));
    const consumer = Object.entries(previewWorkers).find(([, worker]) =>
      Object.hasOwn(worker.consumers ?? {}, name),
    );
    const [consumerApp] = consumer;
    function checkOwners(endpoints, count, allowed) {
      if (count !== undefined && count !== (endpoints?.length ?? 0)) {
        throw new Error(`Cloudflare returned an incomplete endpoint list for ${name}`);
      }
      for (const endpoint of endpoints ?? []) {
        if (endpoint.type !== 'worker' || !allowed.includes(endpoint.script ?? endpoint.service)) {
          throw new Error(`Preview queue ${name} has a non-Preview endpoint`);
        }
      }
    }
    checkOwners(queue.producers, queue.producers_total_count, producers);
    checkOwners(queue.consumers, queue.consumers_total_count, [previewWorkerName(consumerApp)]);
    if (
      name === 'agent-snapshot-preview' &&
      queue.settings?.message_retention_period !== FOUR_DAYS_SECONDS
    ) {
      throw new Error('agent-snapshot-preview requires four-day message retention');
    }
  }
}

export async function checkPreviewTinybird(env, fetchImpl = fetch) {
  const workspaceId = required(env, 'PREVIEW_TINYBIRD_WORKSPACE_ID', /^[0-9a-f-]{36}$/);
  const token = required(env, 'TB_TOKEN');
  const response = await fetchImpl(new URL('/v1/workspace', TINYBIRD_HOST), {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Tinybird workspace lookup failed: HTTP ${response.status}`);
  const workspace = await response.json();
  if (workspace.name !== TINYBIRD_WORKSPACE || workspace.id !== workspaceId) {
    throw new Error(`Preview requires the registered ${TINYBIRD_WORKSPACE} Tinybird workspace`);
  }
  return workspace.id;
}

export function checkPreviewConvex(env) {
  previewConvexSite(env.PREVIEW_CONVEX_URL);
  const [target, credential] = (env.CONVEX_DEPLOY_KEY ?? '').split('|', 2);
  const deployment = new URL(env.PREVIEW_CONVEX_URL).hostname.split('.')[0];
  if (target !== `preview:${deployment}` || !credential) {
    throw new Error('Use a deploy key for the specific Preview Convex deployment');
  }
}

function extractCloudflareErrorCodes(body) {
  return Array.isArray(body?.errors)
    ? body.errors
        .map((entry) => entry?.code)
        .filter((code) => typeof code === 'number' || typeof code === 'string')
    : [];
}

async function readCloudflareErrorCodes(response) {
  try {
    return extractCloudflareErrorCodes(await response.json());
  } catch {
    return [];
  }
}

function formatCloudflareSecretDeleteError(workerName, name, status, codes) {
  const statusPart = status ? `HTTP ${status}` : 'API error';
  const codeSuffix = codes.length ? ` (codes: ${codes.join(', ')})` : '';
  if (codes.some((code) => CLOUDFLARE_VERSION_NOT_DEPLOYED_CODES.has(Number(code)))) {
    return `Cloudflare DELETE /workers/scripts/${workerName}/secrets/${name} failed: ${statusPart}${codeSuffix}: latest Worker version is not deployed; deploy the reviewed Web Worker first, then retry secret deletion`;
  }
  return `Cloudflare DELETE /workers/scripts/${workerName}/secrets/${name} failed: ${statusPart}${codeSuffix}`;
}

export async function deleteRetiredPreviewWebSecrets(env = process.env, fetchImpl = fetch) {
  const account = required(env, 'CLOUDFLARE_ACCOUNT_ID', /^[0-9a-f]{32}$/);
  const token = required(env, 'CLOUDFLARE_API_TOKEN');
  const workerName = previewWorkerName('web');
  const baseUrl = `${CLOUDFLARE_API}/accounts/${account}/workers/scripts/${workerName}/secrets`;
  const headers = { Authorization: `Bearer ${token}` };

  const listResponse = await fetchImpl(baseUrl, { headers, redirect: 'error' });
  if (listResponse.status === 404) return [];
  if (!listResponse.ok) {
    const codes = await readCloudflareErrorCodes(listResponse);
    const codeSuffix = codes.length ? ` (codes: ${codes.join(', ')})` : '';
    throw new Error(
      `Cloudflare GET /workers/scripts/${workerName}/secrets failed: HTTP ${listResponse.status}${codeSuffix}`,
    );
  }
  const listBody = await listResponse.json();
  if (!listBody.success || !Array.isArray(listBody.result)) {
    const codes = extractCloudflareErrorCodes(listBody);
    const codeSuffix = codes.length ? ` (codes: ${codes.join(', ')})` : '';
    throw new Error(`Cloudflare GET /workers/scripts/${workerName}/secrets failed${codeSuffix}`);
  }

  const present = new Set(listBody.result.map((entry) => entry?.name));
  const deleted = [];
  for (const name of RETIRED_PREVIEW_WEB_SECRETS) {
    if (!present.has(name)) continue;
    const deleteResponse = await fetchImpl(
      `${baseUrl}/${encodeURIComponent(name)}?url_encoded=true`,
      { method: 'DELETE', headers, redirect: 'error' },
    );
    if (deleteResponse.status === 404) continue;
    if (deleteResponse.status === 204) {
      deleted.push(name);
      continue;
    }
    if (!deleteResponse.ok) {
      const codes = await readCloudflareErrorCodes(deleteResponse);
      throw new Error(
        formatCloudflareSecretDeleteError(workerName, name, deleteResponse.status, codes),
      );
    }
    const deleteBody = await deleteResponse.json();
    if (!deleteBody.success) {
      const codes = extractCloudflareErrorCodes(deleteBody);
      throw new Error(formatCloudflareSecretDeleteError(workerName, name, undefined, codes));
    }
    deleted.push(name);
  }
  return deleted;
}

export async function checkPreviewVersions(receipts, sha, get) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('Expected a full Preview commit SHA');
  const deploys = receipts.filter(({ type }) => type === 'deploy');
  if (deploys.length !== Object.keys(previewWorkers).length) {
    throw new Error('Expected one deploy receipt per Preview Worker');
  }
  for (const [index, app] of Object.keys(previewWorkers).entries()) {
    const name = previewWorkerName(app);
    const receipt = deploys[index];
    if (
      receipt.worker_name !== name ||
      receipt.wrangler_environment !== 'preview' ||
      !/^[\da-f-]{36}$/.test(receipt.version_id ?? '')
    ) {
      throw new Error(`Missing or misordered Preview deployment receipt for ${name}`);
    }
    const result = await get(`/workers/scripts/${name}/deployments`);
    const versions = result.deployments?.[0]?.versions;
    if (
      versions?.length !== 1 ||
      versions[0].version_id !== receipt.version_id ||
      versions[0].percentage !== 100
    ) {
      throw new Error(`Preview Worker ${name} is not serving the version from this run`);
    }
    const version = await get(`/workers/scripts/${name}/versions/${receipt.version_id}`);
    const marker = version.resources?.bindings?.find(({ name }) => name === 'PREVIEW_COMMIT_SHA');
    if (marker?.type !== 'plain_text' || marker.text !== sha) {
      throw new Error(`Preview Worker ${name} is missing this run's commit SHA`);
    }
    if (app === 'web') {
      for (const retired of RETIRED_PREVIEW_WEB_SECRETS) {
        if (version.resources?.bindings?.some(({ name }) => name === retired)) {
          throw new Error(`Preview Worker ${name} must not bind ${retired}`);
        }
      }
    }
  }
}

if (import.meta.main) {
  const [command, receiptPath] = process.argv.slice(2);
  switch (command) {
    case 'cloudflare':
      await checkPreviewCloudflare(process.env);
      break;
    case 'convex':
      checkPreviewConvex(process.env);
      break;
    case 'tinybird':
      await checkPreviewTinybird(process.env);
      break;
    case 'prune-web-secrets': {
      const deleted = await deleteRetiredPreviewWebSecrets(process.env);
      if (deleted.length > 0) console.log(deleted.join('\n'));
      break;
    }
    case 'versions': {
      const lines = (await readFile(receiptPath, 'utf8')).trim().split('\n');
      await checkPreviewVersions(
        lines.map((line) => JSON.parse(line)),
        process.env.PREVIEW_SHA,
        previewCloudflare(),
      );
      break;
    }
    default:
      throw new Error('Expected cloudflare, convex, tinybird, prune-web-secrets or versions');
  }
}
