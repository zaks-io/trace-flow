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
const UUID_PATTERN = /^[\da-f-]{36}$/;
const VERSION_READ_ATTEMPTS = 4;
const VERSION_READ_BACKOFF_MS = 1000;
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

function formatCodeSuffix(codes) {
  return codes.length ? ` (codes: ${codes.join(', ')})` : '';
}

function findRetiredBindings(version) {
  const bindings = version?.resources?.bindings ?? [];
  return RETIRED_PREVIEW_WEB_SECRETS.filter((retired) =>
    bindings.some(({ name }) => name === retired),
  );
}

function assertVersionCommitMarker(workerName, version, sha) {
  const marker = version?.resources?.bindings?.find(({ name }) => name === 'PREVIEW_COMMIT_SHA');
  if (marker?.type !== 'plain_text' || marker.text !== sha) {
    throw new Error(`Preview Worker ${workerName} is missing this run's commit SHA`);
  }
}

async function fetchWorkerVersionWithRetry(
  account,
  token,
  workerName,
  versionId,
  fetchImpl,
  sleepImpl,
) {
  const path = `/workers/scripts/${workerName}/versions/${versionId}`;
  const url = `${CLOUDFLARE_API}/accounts/${account}${path}`;
  const headers = { Authorization: `Bearer ${token}` };
  for (let attempt = 1; attempt <= VERSION_READ_ATTEMPTS; attempt++) {
    const response = await fetchImpl(url, { headers, redirect: 'error' });
    if (response.status === 404 && attempt < VERSION_READ_ATTEMPTS) {
      await sleepImpl(VERSION_READ_BACKOFF_MS * attempt);
      continue;
    }
    if (!response.ok) {
      const codes = await readCloudflareErrorCodes(response);
      throw new Error(
        `Cloudflare GET ${path} failed: HTTP ${response.status}${formatCodeSuffix(codes)}`,
      );
    }
    const body = await response.json();
    if (!body.success || !body.result) {
      const codes = extractCloudflareErrorCodes(body);
      throw new Error(`Cloudflare GET ${path} failed${formatCodeSuffix(codes)}`);
    }
    return body.result;
  }
  throw new Error(`Cloudflare GET ${path} failed: version remained unreadable`);
}

export async function checkPreviewWebWorkerState(env = process.env, fetchImpl = fetch) {
  const account = required(env, 'CLOUDFLARE_ACCOUNT_ID', /^[0-9a-f]{32}$/);
  const token = required(env, 'CLOUDFLARE_API_TOKEN');
  const workerName = previewWorkerName('web');
  const path = `/workers/scripts/${workerName}/secrets`;
  const response = await fetchImpl(`${CLOUDFLARE_API}/accounts/${account}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
  });
  if (response.status === 404) return 'missing';
  if (!response.ok) {
    const codes = await readCloudflareErrorCodes(response);
    throw new Error(
      `Cloudflare GET ${path} failed: HTTP ${response.status}${formatCodeSuffix(codes)}`,
    );
  }
  const body = await response.json();
  if (!body.success) {
    const codes = extractCloudflareErrorCodes(body);
    throw new Error(`Cloudflare GET ${path} failed${formatCodeSuffix(codes)}`);
  }
  return 'exists';
}

export async function preparePreviewWebVersion(
  uploadReceipts,
  sha,
  env = process.env,
  fetchImpl = fetch,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('Expected a full Preview commit SHA');
  const account = required(env, 'CLOUDFLARE_ACCOUNT_ID', /^[0-9a-f]{32}$/);
  const token = required(env, 'CLOUDFLARE_API_TOKEN');
  const workerName = previewWorkerName('web');

  const uploads = uploadReceipts.filter(({ type }) => type === 'version-upload');
  if (uploads.length !== 1) {
    throw new Error(`Expected one version-upload receipt for ${workerName}`);
  }
  const [upload] = uploads;
  if (
    upload.worker_name !== workerName ||
    upload.wrangler_environment !== 'preview' ||
    !UUID_PATTERN.test(upload.version_id ?? '')
  ) {
    throw new Error(`Invalid Preview version-upload receipt for ${workerName}`);
  }

  let candidateVersionId = upload.version_id;
  let version = await fetchWorkerVersionWithRetry(
    account,
    token,
    workerName,
    candidateVersionId,
    fetchImpl,
    sleepImpl,
  );
  assertVersionCommitMarker(workerName, version, sha);

  const retired = findRetiredBindings(version);
  if (retired.length > 0) {
    const patchPath = `/workers/workers/${workerName}/versions/latest`;
    const patchResponse = await fetchImpl(`${CLOUDFLARE_API}/accounts/${account}${patchPath}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/merge-patch+json',
      },
      body: JSON.stringify({
        env: Object.fromEntries(retired.map((name) => [name, null])),
        annotations: {
          'workers/message': `Remove retired Preview Web secrets: ${retired.join(', ')}`,
        },
      }),
      redirect: 'error',
    });
    if (!patchResponse.ok) {
      const codes = await readCloudflareErrorCodes(patchResponse);
      throw new Error(
        `Cloudflare PATCH ${patchPath} removing ${retired.join(', ')} failed: HTTP ${patchResponse.status}${formatCodeSuffix(codes)}`,
      );
    }
    const patchBody = await patchResponse.json();
    const patchedVersionId = patchBody.result?.id;
    if (!patchBody.success || !UUID_PATTERN.test(patchedVersionId ?? '')) {
      const codes = extractCloudflareErrorCodes(patchBody);
      throw new Error(
        `Cloudflare PATCH ${patchPath} removing ${retired.join(', ')} failed${formatCodeSuffix(codes)}`,
      );
    }

    candidateVersionId = patchedVersionId;
    version = await fetchWorkerVersionWithRetry(
      account,
      token,
      workerName,
      candidateVersionId,
      fetchImpl,
      sleepImpl,
    );
    assertVersionCommitMarker(workerName, version, sha);
    const remaining = findRetiredBindings(version);
    if (remaining.length > 0) {
      throw new Error(`Preview Worker ${workerName} must not bind ${remaining.join(', ')}`);
    }
  }

  return candidateVersionId;
}

function receiptVersionId(receipt, app, name) {
  if (receipt.worker_name !== name) return null;
  if (receipt.type === 'deploy') {
    if (receipt.wrangler_environment !== 'preview') return null;
    return UUID_PATTERN.test(receipt.version_id ?? '') ? receipt.version_id : null;
  }
  if (receipt.type === 'version-deploy' && app === 'web') {
    const entries = Object.entries(receipt.version_traffic ?? {});
    if (entries.length !== 1) return null;
    const [[versionId, percentage]] = entries;
    if (percentage !== 100 || !UUID_PATTERN.test(versionId)) return null;
    return versionId;
  }
  return null;
}

export async function checkPreviewVersions(receipts, sha, get) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('Expected a full Preview commit SHA');
  const deploys = receipts.filter(({ type }) => type === 'deploy' || type === 'version-deploy');
  if (deploys.length !== Object.keys(previewWorkers).length) {
    throw new Error('Expected one deploy receipt per Preview Worker');
  }
  for (const [index, app] of Object.keys(previewWorkers).entries()) {
    const name = previewWorkerName(app);
    const receipt = deploys[index];
    const versionId = receiptVersionId(receipt, app, name);
    if (!versionId) {
      throw new Error(`Missing or misordered Preview deployment receipt for ${name}`);
    }
    const result = await get(`/workers/scripts/${name}/deployments`);
    const versions = result.deployments?.[0]?.versions;
    if (
      versions?.length !== 1 ||
      versions[0].version_id !== versionId ||
      versions[0].percentage !== 100
    ) {
      throw new Error(`Preview Worker ${name} is not serving the version from this run`);
    }
    const version = await get(`/workers/scripts/${name}/versions/${versionId}`);
    assertVersionCommitMarker(name, version, sha);
    if (app === 'web') {
      const retired = findRetiredBindings(version);
      if (retired.length > 0) {
        throw new Error(`Preview Worker ${name} must not bind ${retired.join(', ')}`);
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
    case 'web-worker-state':
      console.log(await checkPreviewWebWorkerState(process.env));
      break;
    case 'prepare-web-version': {
      const lines = (await readFile(receiptPath, 'utf8')).trim().split('\n').filter(Boolean);
      const versionId = await preparePreviewWebVersion(
        lines.map((line) => JSON.parse(line)),
        process.env.PREVIEW_SHA,
        process.env,
      );
      console.log(versionId);
      break;
    }
    case 'versions': {
      const lines = (await readFile(receiptPath, 'utf8')).trim().split('\n').filter(Boolean);
      await checkPreviewVersions(
        lines.map((line) => JSON.parse(line)),
        process.env.PREVIEW_SHA,
        previewCloudflare(),
      );
      break;
    }
    default:
      throw new Error(
        'Expected cloudflare, convex, tinybird, web-worker-state, prepare-web-version or versions',
      );
  }
}
