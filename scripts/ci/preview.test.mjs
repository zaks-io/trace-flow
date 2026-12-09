import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  COLLECTOR_CREDS_NAMESPACE_ID,
  previewBuckets,
  previewQueues,
  previewWorkerName,
  previewWorkers,
  readConfig,
  resolveWorker,
} from './preview-workers.mjs';
import {
  RETIRED_PREVIEW_WEB_SECRETS,
  checkPreviewCloudflare,
  checkPreviewConvex,
  checkPreviewTinybird,
  checkPreviewVersions,
  checkPreviewWebWorkerState,
  preparePreviewWebVersion,
} from './preview-cloud.mjs';

const root = new URL('../../', import.meta.url).pathname;
const environment = {
  PREVIEW_SHA: 'a'.repeat(40),
  PREVIEW_CONVEX_URL: 'https://test-preview-123.convex.cloud',
  PREVIEW_API_KEYS_NAMESPACE_ID: '1'.repeat(32),
  PREVIEW_MODEL_PRICING_NAMESPACE_ID: '2'.repeat(32),
  PREVIEW_TINYBIRD_WORKSPACE_ID: '11111111-2222-3333-4444-555555555555',
  CONVEX_DEPLOY_KEY: 'preview:test-preview-123|test-key',
  TB_TOKEN: 'test-token',
};
const apps = [
  'proxy-consumer',
  'agent-consumer',
  'api',
  'pipes-api',
  'mcp',
  'proxy',
  'agent-ingest',
  'web',
];

test('resolves all eight workers to isolated runtime bindings at the reviewed SHA', async () => {
  expect(Object.keys(previewWorkers)).toEqual(apps);
  const resolved = Object.fromEntries(
    await Promise.all(
      apps.map(async (app) => [
        app,
        resolveWorker(app, await readConfig(root, app), environment).env.preview,
      ]),
    ),
  );
  for (const [app, config] of Object.entries(resolved)) {
    expect(config.name).toBe(previewWorkerName(app));
    expect(config.workers_dev).toBe(false);
    expect(config.preview_urls).toBe(false);
    expect(config.vars.PREVIEW_COMMIT_SHA).toBe(environment.PREVIEW_SHA);
  }
  expect(resolved.proxy.kv_namespaces).toEqual([
    { binding: 'API_KEYS', id: environment.PREVIEW_API_KEYS_NAMESPACE_ID },
  ]);
  for (const app of ['proxy-consumer', 'agent-consumer']) {
    expect(resolved[app].kv_namespaces).toEqual([
      { binding: 'MODEL_PRICING', id: environment.PREVIEW_MODEL_PRICING_NAMESPACE_ID },
    ]);
  }
  expect(resolved.api.kv_namespaces).toBeUndefined();
  expect(resolved['agent-ingest'].queues).toBeUndefined();
  expect(resolved['agent-ingest'].services[0].service).toBe(resolved['agent-consumer'].name);
  expect(resolved['agent-ingest'].r2_buckets).toEqual(resolved['agent-consumer'].r2_buckets);
  expect(resolved.proxy.r2_buckets).toEqual(resolved['proxy-consumer'].r2_buckets);
  expect(resolved.proxy.r2_buckets).toEqual(resolved.api.r2_buckets);
  expect(resolved.mcp.vars.CONNECT_BASE_URL).toBe('https://test-preview-123.convex.site');
  expect(resolved.proxy.vars.CONVEX_SITE_URL).toBe(resolved.mcp.vars.CONNECT_BASE_URL);
});

test('rejects accidental bindings and arbitrary deployment targets before Wrangler runs', async () => {
  const config = await readConfig(root, 'proxy');
  for (const [override, message] of [
    [{ name: 'trace-flow-proxy-dev' }, 'name'],
    [{ kv_namespaces: config.kv_namespaces }, 'KV bindings'],
    [{ r2_buckets: config.r2_buckets }, 'buckets'],
    [{ queues: config.queues }, 'producer queues'],
    [{ analytics_engine_datasets: config.analytics_engine_datasets }, 'Analytics Engine'],
    [{ d1_databases: [] }, 'configuration fields'],
    [
      {
        durable_objects: {
          bindings: [
            {
              name: 'USAGE_TRACKER',
              class_name: 'UsageTracker',
              script_name: 'trace-flow-proxy-dev',
            },
          ],
        },
      },
      'Durable Object binding fields',
    ],
    [
      {
        migrations: [
          { tag: 'cross-env', transferred_classes: [{ from_script: 'trace-flow-proxy-dev' }] },
        ],
      },
      'cannot transfer Durable Objects',
    ],
  ]) {
    const modified = structuredClone(config);
    Object.assign(modified.env.preview, override);
    expect(() => resolveWorker('proxy', modified, environment)).toThrow(message);
  }
  expect(() =>
    resolveWorker('proxy', config, { ...environment, PREVIEW_API_KEYS_NAMESPACE_ID: '' }),
  ).toThrow('PREVIEW_API_KEYS_NAMESPACE_ID');
  expect(() => resolveWorker('proxy', config, { ...environment, PREVIEW_SHA: 'main' })).toThrow(
    'full Preview commit SHA',
  );
  expect(() => checkPreviewConvex(environment)).not.toThrow();
  for (const key of [
    'prod:test-preview-123|key',
    'preview:team:project|key',
    'preview:other-preview-456|key',
  ]) {
    expect(() => checkPreviewConvex({ ...environment, CONVEX_DEPLOY_KEY: key })).toThrow(
      'specific Preview Convex deployment',
    );
  }
  expect(() =>
    checkPreviewConvex({
      ...environment,
      PREVIEW_CONVEX_URL: 'https://hardy-iguana-812.convex.cloud',
      CONVEX_DEPLOY_KEY: 'preview:hardy-iguana-812|key',
    }),
  ).toThrow('dedicated Preview Convex origin');
});

test('requires the named Preview Tinybird workspace and its registered ID', async () => {
  const fetchWorkspace =
    (name, id = environment.PREVIEW_TINYBIRD_WORKSPACE_ID) =>
    async (url, init) => {
      expect(url.href).toBe('https://api.us-west-2.aws.tinybird.co/v1/workspace');
      expect(init.headers.Authorization).toBe('Bearer test-token');
      return Response.json({ name, id });
    };
  await expect(
    checkPreviewTinybird(environment, fetchWorkspace('trace_flow_preview')),
  ).resolves.toBe(environment.PREVIEW_TINYBIRD_WORKSPACE_ID);
  for (const name of ['trace_flow_dev', 'trace_flow_prod']) {
    await expect(checkPreviewTinybird(environment, fetchWorkspace(name))).rejects.toThrow(
      'trace_flow_preview',
    );
  }
  await expect(
    checkPreviewTinybird(environment, fetchWorkspace('trace_flow_preview', 'wrong')),
  ).rejects.toThrow('trace_flow_preview');
});

test('verifies hosted KV titles, storage and queue ownership', async () => {
  const inventory = new Map([
    [
      `/storage/kv/namespaces/${environment.PREVIEW_API_KEYS_NAMESPACE_ID}`,
      {
        id: environment.PREVIEW_API_KEYS_NAMESPACE_ID,
        title: 'trace-flow-api-keys-preview',
      },
    ],
    [
      `/storage/kv/namespaces/${environment.PREVIEW_MODEL_PRICING_NAMESPACE_ID}`,
      {
        id: environment.PREVIEW_MODEL_PRICING_NAMESPACE_ID,
        title: 'trace-flow-model-pricing-preview',
      },
    ],
    [
      `/storage/kv/namespaces/${COLLECTOR_CREDS_NAMESPACE_ID}`,
      { id: COLLECTOR_CREDS_NAMESPACE_ID },
    ],
    ...previewBuckets.map((name) => [`/r2/buckets/${name}`, { name }]),
    ...previewQueues.map((queue_name) => [
      `/queues?name=${queue_name}`,
      [
        {
          queue_name,
          settings: { message_retention_period: 345600 },
        },
      ],
    ]),
  ]);
  const get = async (path) => inventory.get(path);
  await checkPreviewCloudflare(environment, get);
  const [queue] = inventory.get('/queues?name=agent-ingest-preview');
  queue.consumers = [{ type: 'worker', script: 'trace-flow-agent-consumer-dev' }];
  await expect(checkPreviewCloudflare(environment, get)).rejects.toThrow('non-Preview endpoint');
  queue.consumers[0].script = 'trace-flow-agent-consumer-preview';
  await checkPreviewCloudflare(environment, get);
  inventory.get(`/storage/kv/namespaces/${environment.PREVIEW_MODEL_PRICING_NAMESPACE_ID}`).title =
    'MODEL_PRICING';
  await expect(checkPreviewCloudflare(environment, get)).rejects.toThrow(
    'trace-flow-model-pricing-preview',
  );
});

test('fails verification if any worker serves an older version or a different commit', async () => {
  const version_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const receipts = apps.map((app) => ({
    type: 'deploy',
    worker_name: previewWorkerName(app),
    version_id,
    wrangler_environment: 'preview',
  }));
  const deployments = { deployments: [{ versions: [{ version_id, percentage: 100 }] }] };
  const bindings = {
    resources: {
      bindings: [{ type: 'plain_text', name: 'PREVIEW_COMMIT_SHA', text: environment.PREVIEW_SHA }],
    },
  };
  const get = async (path) => (path.endsWith('/deployments') ? deployments : bindings);
  await checkPreviewVersions(receipts, environment.PREVIEW_SHA, get);
  await expect(
    checkPreviewVersions(receipts.slice(1), environment.PREVIEW_SHA, get),
  ).rejects.toThrow('one deploy receipt per Preview Worker');
  await expect(
    checkPreviewVersions(receipts.toReversed(), environment.PREVIEW_SHA, get),
  ).rejects.toThrow('misordered Preview deployment receipt');
  await expect(checkPreviewVersions(receipts, 'b'.repeat(40), get)).rejects.toThrow('commit SHA');
  deployments.deployments[0].versions[0].version_id = 'older-version';
  await expect(checkPreviewVersions(receipts, environment.PREVIEW_SHA, get)).rejects.toThrow(
    'not serving the version from this run',
  );

  deployments.deployments[0].versions[0].version_id = version_id;
  const getWithBodySecret = (targetWorker) => async (path) => {
    if (path.endsWith('/deployments')) return deployments;
    const isTarget = path.includes(`/workers/scripts/${targetWorker}/versions/`);
    return {
      resources: {
        bindings: [
          { type: 'plain_text', name: 'PREVIEW_COMMIT_SHA', text: environment.PREVIEW_SHA },
          ...(isTarget ? [{ type: 'secret_text', name: 'BODY_ACCESS_JWT_SECRET' }] : []),
        ],
      },
    };
  };
  await expect(
    checkPreviewVersions(
      receipts,
      environment.PREVIEW_SHA,
      getWithBodySecret(previewWorkerName('api')),
    ),
  ).resolves.toBeUndefined();
  await expect(
    checkPreviewVersions(
      receipts,
      environment.PREVIEW_SHA,
      getWithBodySecret(previewWorkerName('web')),
    ),
  ).rejects.toThrow('must not bind BODY_ACCESS_JWT_SECRET');

  const stagedReceipts = [
    ...receipts.slice(0, -1),
    {
      type: 'version-deploy',
      worker_name: previewWorkerName('web'),
      version_traffic: { [version_id]: 100 },
    },
  ];
  await expect(
    checkPreviewVersions(stagedReceipts, environment.PREVIEW_SHA, get),
  ).resolves.toBeUndefined();
  await expect(
    checkPreviewVersions(
      [
        ...receipts.slice(0, -1),
        {
          type: 'version-deploy',
          worker_name: previewWorkerName('web'),
          version_traffic: { [version_id]: 50, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb': 50 },
        },
      ],
      environment.PREVIEW_SHA,
      get,
    ),
  ).rejects.toThrow('Missing or misordered Preview deployment receipt');
});

test('detects existing vs missing preview Web Worker state', async () => {
  const cfEnv = {
    CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32),
    CLOUDFLARE_API_TOKEN: 'test-cf-token',
  };
  await expect(
    checkPreviewWebWorkerState(cfEnv, async () =>
      Response.json({ success: true, result: [{ name: 'AUTH0_SECRET', type: 'secret_text' }] }),
    ),
  ).resolves.toBe('exists');
  await expect(
    checkPreviewWebWorkerState(cfEnv, async () => new Response(null, { status: 404 })),
  ).resolves.toBe('missing');
  await expect(
    checkPreviewWebWorkerState(cfEnv, async () =>
      Response.json({ success: false, errors: [{ code: 10000 }] }, { status: 403 }),
    ),
  ).rejects.toThrow('HTTP 403 (codes: 10000)');
});

test('stages undeployed Web version, strips retired BODY_ACCESS_JWT_SECRET, and verifies clean before routing traffic', async () => {
  expect(RETIRED_PREVIEW_WEB_SECRETS).toEqual(['BODY_ACCESS_JWT_SECRET']);
  const cfEnv = {
    CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32),
    CLOUDFLARE_API_TOKEN: 'test-cf-token',
  };
  const workerName = previewWorkerName('web');
  const uploadedId = '11111111-1111-1111-1111-111111111111';
  const cleanedId = '22222222-2222-2222-2222-222222222222';
  const uploadReceipts = [
    {
      type: 'version-upload',
      worker_name: workerName,
      version_id: uploadedId,
      wrangler_environment: 'preview',
    },
  ];
  const noSleep = async () => {};

  // Stale binding + newer undeployed version: PATCH removes BODY_ACCESS_JWT_SECRET on the
  // undeployed latest version, retries transient 404 while readable, and verifies clean bindings.
  const calls = [];
  let cleanReadAttempts = 0;
  const fetchWithStaleSecret = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({
      method,
      url,
      contentType: init.headers?.['Content-Type'],
      body: init.body ? JSON.parse(init.body) : undefined,
    });
    if (method === 'GET' && url.endsWith(`/versions/${uploadedId}`)) {
      return Response.json({
        success: true,
        result: {
          id: uploadedId,
          resources: {
            bindings: [
              { type: 'plain_text', name: 'PREVIEW_COMMIT_SHA', text: environment.PREVIEW_SHA },
              { type: 'secret_text', name: 'AUTH0_SECRET' },
              { type: 'secret_text', name: 'BODY_ACCESS_JWT_SECRET' },
            ],
          },
        },
      });
    }
    if (method === 'PATCH' && url.endsWith(`/workers/workers/${workerName}/versions/latest`)) {
      return Response.json({ success: true, result: { id: cleanedId } });
    }
    if (method === 'GET' && url.endsWith(`/versions/${cleanedId}`)) {
      cleanReadAttempts++;
      if (cleanReadAttempts === 1) return new Response(null, { status: 404 });
      return Response.json({
        success: true,
        result: {
          id: cleanedId,
          resources: {
            bindings: [
              { type: 'plain_text', name: 'PREVIEW_COMMIT_SHA', text: environment.PREVIEW_SHA },
              { type: 'secret_text', name: 'AUTH0_SECRET' },
            ],
          },
        },
      });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };
  await expect(
    preparePreviewWebVersion(
      uploadReceipts,
      environment.PREVIEW_SHA,
      cfEnv,
      fetchWithStaleSecret,
      noSleep,
    ),
  ).resolves.toBe(cleanedId);
  expect(calls.map(({ method, url }) => `${method} ${new URL(url).pathname}`)).toEqual([
    `GET /client/v4/accounts/${cfEnv.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${workerName}/versions/${uploadedId}`,
    `PATCH /client/v4/accounts/${cfEnv.CLOUDFLARE_ACCOUNT_ID}/workers/workers/${workerName}/versions/latest`,
    `GET /client/v4/accounts/${cfEnv.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${workerName}/versions/${cleanedId}`,
    `GET /client/v4/accounts/${cfEnv.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${workerName}/versions/${cleanedId}`,
  ]);
  expect(calls[1].contentType).toBe('application/merge-patch+json');
  expect(calls[1].body.env).toEqual({ BODY_ACCESS_JWT_SECRET: null });

  // Steady state: no retired binding present -> no PATCH call, returns uploaded version directly.
  const steadyCalls = [];
  const fetchSteady = async (url, init = {}) => {
    steadyCalls.push(init.method ?? 'GET');
    return Response.json({
      success: true,
      result: {
        id: uploadedId,
        resources: {
          bindings: [
            { type: 'plain_text', name: 'PREVIEW_COMMIT_SHA', text: environment.PREVIEW_SHA },
            { type: 'secret_text', name: 'AUTH0_SECRET' },
          ],
        },
      },
    });
  };
  await expect(
    preparePreviewWebVersion(uploadReceipts, environment.PREVIEW_SHA, cfEnv, fetchSteady, noSleep),
  ).resolves.toBe(uploadedId);
  expect(steadyCalls).toEqual(['GET']);

  // Fail closed when PATCH fails: surfaces HTTP status and Cloudflare code without routing traffic.
  const fetchPatchFails = async (url, init = {}) => {
    if ((init.method ?? 'GET') === 'PATCH') {
      return Response.json({ success: false, errors: [{ code: 10222 }] }, { status: 500 });
    }
    return Response.json({
      success: true,
      result: {
        id: uploadedId,
        resources: {
          bindings: [
            { type: 'plain_text', name: 'PREVIEW_COMMIT_SHA', text: environment.PREVIEW_SHA },
            { type: 'secret_text', name: 'BODY_ACCESS_JWT_SECRET' },
          ],
        },
      },
    });
  };
  await expect(
    preparePreviewWebVersion(
      uploadReceipts,
      environment.PREVIEW_SHA,
      cfEnv,
      fetchPatchFails,
      noSleep,
    ),
  ).rejects.toThrow('removing BODY_ACCESS_JWT_SECRET failed: HTTP 500 (codes: 10222)');

  // Fail closed when patched version still binds BODY_ACCESS_JWT_SECRET.
  const fetchStillBound = async (url, init = {}) => {
    if ((init.method ?? 'GET') === 'PATCH') {
      return Response.json({ success: true, result: { id: cleanedId } });
    }
    return Response.json({
      success: true,
      result: {
        id: url.endsWith(cleanedId) ? cleanedId : uploadedId,
        resources: {
          bindings: [
            { type: 'plain_text', name: 'PREVIEW_COMMIT_SHA', text: environment.PREVIEW_SHA },
            { type: 'secret_text', name: 'BODY_ACCESS_JWT_SECRET' },
          ],
        },
      },
    });
  };
  await expect(
    preparePreviewWebVersion(
      uploadReceipts,
      environment.PREVIEW_SHA,
      cfEnv,
      fetchStillBound,
      noSleep,
    ),
  ).rejects.toThrow('must not bind BODY_ACCESS_JWT_SECRET');

  // Fail closed on commit SHA mismatch.
  await expect(
    preparePreviewWebVersion(uploadReceipts, 'b'.repeat(40), cfEnv, fetchSteady, noSleep),
  ).rejects.toThrow('commit SHA');
});

test('deploys both consumers before publishers and fails without advancing after an error', async () => {
  mkdirSync(join(root, '.wrangler'), { recursive: true });
  const scratch = mkdtempSync(join(root, '.wrangler', 'preview-test-'));
  try {
    const program = join(scratch, 'bun');
    const prefix = '#!/usr/bin/env bash\nset -euo pipefail\n';
    const uploadedWebVersion = '11111111-1111-1111-1111-111111111111';
    const cleanedWebVersion = '22222222-2222-2222-2222-222222222222';
    const defaultVersion = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    writeFileSync(
      program,
      prefix +
        [
          'shift',
          'if [[ "$1" == "-e" ]]; then exec "$MOCK_REAL_BUN" --no-env-file "$@"; fi',
          'if [[ "$1" == */preview-cloud.mjs && "${2:-}" == "web-worker-state" ]]; then',
          '  app="$(basename "$PWD")"',
          '  printf "%s web-worker-state\\n" "$app" >> "$MOCK_LOG"',
          '  printf "%s\\n" "${MOCK_WEB_STATE:-exists}"',
          '  exit 0',
          'fi',
          'if [[ "$1" == */preview-cloud.mjs && "${2:-}" == "prepare-web-version" ]]; then',
          '  app="$(basename "$PWD")"',
          '  printf "%s prepare-web-version\\n" "$app" >> "$MOCK_LOG"',
          '  if [[ "${MOCK_FAIL_PREPARE:-}" == "1" ]]; then exit 1; fi',
          `  printf "%s\\n" "\${MOCK_PREPARED_VERSION:-${cleanedWebVersion}}"`,
          '  exit 0',
          'fi',
          'if [[ "$1" == "x" ]]; then',
          '  app="$(basename "$PWD")"',
          '  printf "%s %s\\n" "$app" "$*" >> "$MOCK_LOG"',
          '  prev=""',
          '  for arg in "$@"; do',
          '    if [[ "$prev" == "--secrets-file" && -f "$arg" ]]; then',
          '      keys="$(cut -d= -f1 "$arg" | paste -sd, -)"',
          '      printf "%s %s\\n" "$app" "$keys" >> "$MOCK_SECRET_KEYS"',
          '    fi',
          '    prev="$arg"',
          '  done',
          '  if [[ "$app" == "$MOCK_FAIL_APP" ]]; then exit 1; fi',
          '  if [[ -n "${WRANGLER_OUTPUT_FILE_PATH:-}" ]]; then',
          '    worker_name="trace-flow-${app}-preview"',
          '    if [[ "$app" == "proxy-consumer" ]]; then worker_name="trace-flow-consumer-preview"; fi',
          '    if [[ "$app" == "api" ]]; then worker_name="trace-flow-raw-api-preview"; fi',
          '    if [[ "$2" == "opennextjs-cloudflare" && "$3" == "upload" ]]; then',
          `      printf '{"type":"version-upload","worker_name":"%s","version_id":"${uploadedWebVersion}","wrangler_environment":"preview"}\\n' "$worker_name" >> "$WRANGLER_OUTPUT_FILE_PATH"`,
          '    elif [[ "$2" == "wrangler" && "$3" == "versions" && "$4" == "deploy" ]]; then',
          '      spec="${5%@100%}"',
          '      printf \'{"type":"version-deploy","worker_name":"%s","version_traffic":{"%s":100}}\\n\' "$worker_name" "$spec" >> "$WRANGLER_OUTPUT_FILE_PATH"',
          '    else',
          `      printf '{"type":"deploy","worker_name":"%s","version_id":"${defaultVersion}","wrangler_environment":"preview"}\\n' "$worker_name" >> "$WRANGLER_OUTPUT_FILE_PATH"`,
          '    fi',
          '  fi',
          'fi',
          '',
        ].join('\n'),
      { mode: 0o700 },
    );
    writeFileSync(join(scratch, 'node'), prefix + 'exit 0\n', { mode: 0o700 });

    const secrets = [
      'SENTRY_DSN',
      'AGENT_INGEST_SHARED_SECRET',
      'AGENT_DELIVERY_ENCRYPTION_ROOT_KEY',
      'USAGE_SYNC_SECRET',
      'BODY_ENCRYPTION_ROOT_KEY',
      'BODY_ACCESS_JWT_SECRET',
      'PIPES_API_SHARED_SECRET',
      'MCP_BACKEND_SHARED_SECRET',
      'MCP_SESSION_SECRET',
      'AUTH0_DOMAIN',
      'AUTH0_CLIENT_ID',
      'AUTH0_CLIENT_SECRET',
      'AUTH0_SECRET',
    ];
    const script = join(root, 'scripts/ci/deploy-preview-workers.sh');
    const log = join(scratch, 'commands');
    const secretKeysLog = join(scratch, 'secret-keys');
    const receiptsFile = join(scratch, 'preview-deployments.jsonl');
    const head = Bun.spawnSync({ cmd: ['git', 'rev-parse', 'HEAD'], cwd: root })
      .stdout.toString()
      .trim();
    const env = {
      PATH: `${scratch}:${process.env.PATH}`,
      PREVIEW_POLICY: join(root, 'scripts/ci'),
      RUNNER_TEMP: scratch,
      MOCK_LOG: log,
      MOCK_SECRET_KEYS: secretKeysLog,
      MOCK_REAL_BUN: process.execPath,
      PREVIEW_SHA: head,
      ...Object.fromEntries(secrets.map((name) => [name, 'test-placeholder'])),
    };
    const run = (MOCK_FAIL_APP, PREVIEW_SHA = head, extraEnv = {}) =>
      Bun.spawnSync({
        cmd: ['bash', script],
        cwd: root,
        env: { ...env, MOCK_FAIL_APP, PREVIEW_SHA, ...extraEnv },
      });
    const commands = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
    const receipts = () =>
      readFileSync(receiptsFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));

    // Existing Web Worker (stale binding + undeployed version happy path): uploads undeployed
    // version, prepares/verifies clean candidate version, then routes 100% traffic to that version.
    expect(run('').exitCode).toBe(0);
    const sent = commands();
    const nonWebDeploys = sent.filter((line) => line.includes('wrangler deploy --env preview'));
    expect(nonWebDeploys.map((line) => line.split(' ')[0])).toEqual(apps.slice(0, -1));
    expect(sent.slice(-4)).toEqual([
      'web web-worker-state',
      expect.stringContaining('web x opennextjs-cloudflare upload --env preview'),
      'web prepare-web-version',
      `web x wrangler versions deploy ${cleanedWebVersion}@100% --env preview --config .wrangler/preview.json --yes`,
    ]);
    const stagedReceipts = receipts();
    expect(stagedReceipts.map(({ worker_name }) => worker_name)).toEqual(
      apps.map((app) => previewWorkerName(app)),
    );
    expect(stagedReceipts.at(-1)).toEqual({
      type: 'version-deploy',
      worker_name: previewWorkerName('web'),
      version_traffic: { [cleanedWebVersion]: 100 },
    });
    await checkPreviewVersions(stagedReceipts, head, async (path) => {
      const isWeb = path.includes(`/workers/scripts/${previewWorkerName('web')}/`);
      const activeId = isWeb ? cleanedWebVersion : defaultVersion;
      if (path.endsWith('/deployments')) {
        return { deployments: [{ versions: [{ version_id: activeId, percentage: 100 }] }] };
      }
      return {
        resources: {
          bindings: [
            { type: 'plain_text', name: 'PREVIEW_COMMIT_SHA', text: head },
            ...(isWeb ? [{ type: 'secret_text', name: 'AUTH0_SECRET' }] : []),
          ],
        },
      };
    });

    const provisionedSecretKeys = Object.fromEntries(
      readFileSync(secretKeysLog, 'utf8')
        .trim()
        .split('\n')
        .map((line) => {
          const [app, keys = ''] = line.split(' ');
          return [app, keys.split(',').filter(Boolean)];
        }),
    );
    expect(provisionedSecretKeys.web).toEqual([
      'SENTRY_DSN',
      'AUTH0_DOMAIN',
      'AUTH0_CLIENT_ID',
      'AUTH0_CLIENT_SECRET',
      'AUTH0_SECRET',
    ]);
    expect(provisionedSecretKeys.web).not.toContain('BODY_ACCESS_JWT_SECRET');
    expect(provisionedSecretKeys.api).toContain('BODY_ACCESS_JWT_SECRET');
    expect(provisionedSecretKeys['pipes-api']).not.toContain('BODY_ACCESS_JWT_SECRET');

    // Regression: when stale-binding cleanup/verification fails on an existing Web Worker (e.g.,
    // stale BODY_ACCESS_JWT_SECRET + newer undeployed version), ZERO traffic is routed to Web.
    writeFileSync(log, '');
    writeFileSync(secretKeysLog, '');
    expect(run('', head, { MOCK_WEB_STATE: 'exists', MOCK_FAIL_PREPARE: '1' }).exitCode).not.toBe(
      0,
    );
    const failedPrepareCommands = commands();
    expect(failedPrepareCommands).toContain('web prepare-web-version');
    expect(
      failedPrepareCommands.some(
        (line) =>
          line.startsWith('web x wrangler versions deploy') ||
          line.startsWith('web x opennextjs-cloudflare deploy'),
      ),
    ).toBe(false);
    expect(receipts().some(({ worker_name }) => worker_name === previewWorkerName('web'))).toBe(
      false,
    );

    // First-time Preview creation (missing Web Worker): creates directly via deploy without stale bindings.
    writeFileSync(log, '');
    writeFileSync(secretKeysLog, '');
    expect(run('', head, { MOCK_WEB_STATE: 'missing' }).exitCode).toBe(0);
    const firstCreateCommands = commands();
    expect(firstCreateCommands.slice(-2)).toEqual([
      'web web-worker-state',
      expect.stringContaining('web x opennextjs-cloudflare deploy --env preview'),
    ]);
    expect(firstCreateCommands.some((line) => line.includes('prepare-web-version'))).toBe(false);
    expect(receipts().at(-1)).toEqual({
      type: 'deploy',
      worker_name: previewWorkerName('web'),
      version_id: defaultVersion,
      wrangler_environment: 'preview',
    });

    writeFileSync(log, '');
    writeFileSync(secretKeysLog, '');
    expect(run('agent-consumer').exitCode).not.toBe(0);
    expect(commands().map((line) => line.split(' ')[0])).toEqual([
      'proxy-consumer',
      'agent-consumer',
    ]);
    expect(commands()).not.toContain('web web-worker-state');

    writeFileSync(log, '');
    expect(run('web').exitCode).not.toBe(0);
    expect(commands()).not.toContain('web prepare-web-version');

    writeFileSync(log, '');
    expect(run('', 'b'.repeat(40)).exitCode).not.toBe(0);
    expect(readFileSync(log, 'utf8')).toBe('');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
