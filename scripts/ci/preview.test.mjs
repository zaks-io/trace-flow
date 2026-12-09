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
  deleteRetiredPreviewWebSecrets,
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
});

test('prunes retired BODY_ACCESS_JWT_SECRET from existing preview Web Worker idempotently', async () => {
  expect(RETIRED_PREVIEW_WEB_SECRETS).toEqual(['BODY_ACCESS_JWT_SECRET']);
  const cfEnv = {
    CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32),
    CLOUDFLARE_API_TOKEN: 'test-cf-token',
  };
  const workerName = previewWorkerName('web');
  const expectedBase = `https://api.cloudflare.com/client/v4/accounts/${cfEnv.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${workerName}/secrets`;

  const calls = [];
  const fetchPresent = async (url, init = {}) => {
    calls.push({ method: init.method ?? 'GET', url });
    if ((init.method ?? 'GET') === 'GET') {
      return Response.json({
        success: true,
        result: [
          { name: 'AUTH0_SECRET', type: 'secret_text' },
          { name: 'BODY_ACCESS_JWT_SECRET', type: 'secret_text' },
        ],
      });
    }
    return Response.json({ success: true, result: null });
  };
  await expect(deleteRetiredPreviewWebSecrets(cfEnv, fetchPresent)).resolves.toEqual([
    'BODY_ACCESS_JWT_SECRET',
  ]);
  expect(calls).toEqual([
    { method: 'GET', url: expectedBase },
    { method: 'DELETE', url: `${expectedBase}/BODY_ACCESS_JWT_SECRET?url_encoded=true` },
  ]);

  const absentCalls = [];
  const fetchAbsent = async (url, init = {}) => {
    absentCalls.push({ method: init.method ?? 'GET', url });
    return Response.json({
      success: true,
      result: [{ name: 'AUTH0_SECRET', type: 'secret_text' }],
    });
  };
  await expect(deleteRetiredPreviewWebSecrets(cfEnv, fetchAbsent)).resolves.toEqual([]);
  expect(absentCalls).toEqual([{ method: 'GET', url: expectedBase }]);

  const notFoundCalls = [];
  const fetchNotFound = async (url, init = {}) => {
    notFoundCalls.push({ method: init.method ?? 'GET', url });
    return new Response(null, { status: 404 });
  };
  await expect(deleteRetiredPreviewWebSecrets(cfEnv, fetchNotFound)).resolves.toEqual([]);
  expect(notFoundCalls).toEqual([{ method: 'GET', url: expectedBase }]);

  const fetchDeleteRace404 = async (_url, init = {}) => {
    if ((init.method ?? 'GET') === 'GET') {
      return Response.json({
        success: true,
        result: [{ name: 'BODY_ACCESS_JWT_SECRET', type: 'secret_text' }],
      });
    }
    return new Response(null, { status: 404 });
  };
  await expect(deleteRetiredPreviewWebSecrets(cfEnv, fetchDeleteRace404)).resolves.toEqual([]);

  const fetchAuthError = async () => new Response(null, { status: 403 });
  await expect(deleteRetiredPreviewWebSecrets(cfEnv, fetchAuthError)).rejects.toThrow('HTTP 403');

  const fetchDeleteError = async (_url, init = {}) => {
    if ((init.method ?? 'GET') === 'GET') {
      return Response.json({
        success: true,
        result: [{ name: 'BODY_ACCESS_JWT_SECRET', type: 'secret_text' }],
      });
    }
    return new Response(null, { status: 500 });
  };
  await expect(deleteRetiredPreviewWebSecrets(cfEnv, fetchDeleteError)).rejects.toThrow(
    'BODY_ACCESS_JWT_SECRET failed: HTTP 500',
  );

  for (const code of [10214, 10215]) {
    const fetchVersionNotDeployed = async (_url, init = {}) => {
      if ((init.method ?? 'GET') === 'GET') {
        return Response.json({
          success: true,
          result: [{ name: 'BODY_ACCESS_JWT_SECRET', type: 'secret_text' }],
        });
      }
      return Response.json(
        { success: false, errors: [{ code, message: 'latest version not deployed' }] },
        { status: 400 },
      );
    };
    await expect(deleteRetiredPreviewWebSecrets(cfEnv, fetchVersionNotDeployed)).rejects.toThrow(
      new RegExp(
        `HTTP 400 \\(codes: ${code}\\): latest Worker version is not deployed; deploy the reviewed Web Worker first`,
      ),
    );
  }

  const fetchSuccessFalse10215 = async (_url, init = {}) => {
    if ((init.method ?? 'GET') === 'GET') {
      return Response.json({
        success: true,
        result: [{ name: 'BODY_ACCESS_JWT_SECRET', type: 'secret_text' }],
      });
    }
    return Response.json({ success: false, errors: [{ code: 10215 }] }, { status: 200 });
  };
  await expect(deleteRetiredPreviewWebSecrets(cfEnv, fetchSuccessFalse10215)).rejects.toThrow(
    'API error (codes: 10215): latest Worker version is not deployed; deploy the reviewed Web Worker first',
  );

  const fetchOtherCode = async (_url, init = {}) => {
    if ((init.method ?? 'GET') === 'GET') {
      return Response.json({
        success: true,
        result: [{ name: 'BODY_ACCESS_JWT_SECRET', type: 'secret_text' }],
      });
    }
    return Response.json({ success: false, errors: [{ code: 10000 }] }, { status: 403 });
  };
  await expect(deleteRetiredPreviewWebSecrets(cfEnv, fetchOtherCode)).rejects.toThrow(
    'BODY_ACCESS_JWT_SECRET failed: HTTP 403 (codes: 10000)',
  );
});

test('deploys both consumers before publishers and fails without advancing after an error', () => {
  mkdirSync(join(root, '.wrangler'), { recursive: true });
  const scratch = mkdtempSync(join(root, '.wrangler', 'preview-test-'));
  try {
    const program = join(scratch, 'bun');
    const prefix = '#!/usr/bin/env bash\nset -euo pipefail\n';
    writeFileSync(
      program,
      prefix +
        [
          'shift',
          'if [[ "$1" == "-e" ]]; then exec "$MOCK_REAL_BUN" --no-env-file "$@"; fi',
          'if [[ "$1" == */preview-cloud.mjs && "${2:-}" == "prune-web-secrets" ]]; then',
          '  app="$(basename "$PWD")"',
          '  printf "%s prune-web-secrets\\n" "$app" >> "$MOCK_LOG"',
          '  if [[ -n "${MOCK_PRUNED_SECRETS:-}" ]]; then printf "%s\\n" "$MOCK_PRUNED_SECRETS"; fi',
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
          '    seq_num="$(wc -l < "$MOCK_LOG" | tr -d " ")";',
          '    printf "{\\"type\\":\\"deploy\\",\\"app\\":\\"%s\\",\\"seq\\":%s}\\n" "$app" "$seq_num" >> "$WRANGLER_OUTPUT_FILE_PATH"',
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
    const run = (MOCK_FAIL_APP, PREVIEW_SHA = head, MOCK_PRUNED_SECRETS = '') =>
      Bun.spawnSync({
        cmd: ['bash', script],
        cwd: root,
        env: { ...env, MOCK_FAIL_APP, PREVIEW_SHA, MOCK_PRUNED_SECRETS },
      });
    const commands = () => readFileSync(log, 'utf8').trim().split('\n');
    const receipts = () =>
      readFileSync(receiptsFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));

    // Normal deploy (no stale secret present): deploys Web once before pruning, then records receipt.
    expect(run('').exitCode).toBe(0);
    const sent = commands();
    const deployCommands = sent.filter((line) => line.includes('deploy --env preview'));
    expect(deployCommands.map((line) => line.split(' ')[0])).toEqual(apps);
    for (const line of deployCommands)
      expect(line).toContain('deploy --env preview --config .wrangler/preview.json');
    expect(deployCommands.at(-1)).toContain('opennextjs-cloudflare');
    const webDeployIdx = sent.findIndex((line) => line.startsWith('web x opennextjs-cloudflare'));
    expect(webDeployIdx).toBe(sent.length - 2);
    expect(sent.indexOf('web prune-web-secrets')).toBe(sent.length - 1);
    expect(receipts().map(({ app }) => app)).toEqual(apps);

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

    // Stale binding + undeployed-version recovery path: deploys Web first (clearing 10214/10215),
    // prunes BODY_ACCESS_JWT_SECRET, then re-deploys Web so the single recorded receipt is post-prune.
    writeFileSync(log, '');
    writeFileSync(secretKeysLog, '');
    expect(run('', head, 'BODY_ACCESS_JWT_SECRET').exitCode).toBe(0);
    const recoverySent = commands();
    const firstWebDeploy = recoverySent.findIndex((line) =>
      line.startsWith('web x opennextjs-cloudflare'),
    );
    const pruneIdx = recoverySent.indexOf('web prune-web-secrets');
    const secondWebDeploy = recoverySent.findLastIndex((line) =>
      line.startsWith('web x opennextjs-cloudflare'),
    );
    expect(firstWebDeploy).toBe(apps.length - 1);
    expect(pruneIdx).toBe(firstWebDeploy + 1);
    expect(secondWebDeploy).toBe(pruneIdx + 1);
    const recoveryReceipts = receipts();
    expect(recoveryReceipts.map(({ app }) => app)).toEqual(apps);
    expect(recoveryReceipts.at(-1).seq).toBe(secondWebDeploy + 1);

    writeFileSync(log, '');
    writeFileSync(secretKeysLog, '');
    expect(run('agent-consumer').exitCode).not.toBe(0);
    expect(commands().map((line) => line.split(' ')[0])).toEqual([
      'proxy-consumer',
      'agent-consumer',
    ]);
    expect(commands()).not.toContain('web prune-web-secrets');

    writeFileSync(log, '');
    expect(run('web').exitCode).not.toBe(0);
    expect(commands()).not.toContain('web prune-web-secrets');

    writeFileSync(log, '');
    expect(run('', 'b'.repeat(40)).exitCode).not.toBe(0);
    expect(readFileSync(log, 'utf8')).toBe('');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
