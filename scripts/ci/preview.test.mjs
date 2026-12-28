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
  webRunWorkerFirst,
} from './preview-workers.mjs';
import {
  RETIRED_PREVIEW_WEB_SECRETS,
  checkPreviewCloudflare,
  checkPreviewConvex,
  checkPreviewTinybird,
  checkPreviewVersions,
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
  const fullResolved = Object.fromEntries(
    await Promise.all(
      apps.map(async (app) => [app, resolveWorker(app, await readConfig(root, app), environment)]),
    ),
  );
  const resolved = Object.fromEntries(
    Object.entries(fullResolved).map(([app, config]) => [app, config.env.preview]),
  );
  for (const [app, config] of Object.entries(resolved)) {
    const effectiveObservability = config.observability ?? fullResolved[app].observability;
    expect(effectiveObservability?.redact_query_string).toBe(true);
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
  expect(fullResolved.web.assets.html_handling).toBe('none');
  expect(fullResolved.web.assets.not_found_handling).toBe('none');
  expect(fullResolved.web.assets.run_worker_first).toEqual(webRunWorkerFirst);
});

test('enforces observability.redact_query_string even when previewing older PR configs', async () => {
  const legacyProxy = structuredClone(await readConfig(root, 'proxy'));
  delete legacyProxy.observability.redact_query_string;

  const resolvedProxy = resolveWorker('proxy', legacyProxy, environment);
  expect(resolvedProxy.observability.redact_query_string).toBe(true);
  expect(legacyProxy.observability.redact_query_string).toBeUndefined();

  const legacyIngest = structuredClone(await readConfig(root, 'agent-ingest'));
  legacyIngest.observability.redact_query_string = false;
  delete legacyIngest.env.preview.observability.redact_query_string;

  const resolvedIngest = resolveWorker('agent-ingest', legacyIngest, environment);
  expect(resolvedIngest.observability.redact_query_string).toBe(true);
  expect(resolvedIngest.env.preview.observability.redact_query_string).toBe(true);
  expect(legacyIngest.observability.redact_query_string).toBe(false);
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
  const webConfig = structuredClone(await readConfig(root, 'web'));
  webConfig.assets.run_worker_first = [];
  expect(() => resolveWorker('web', webConfig, environment)).toThrow('assets run_worker_first');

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
  expect(RETIRED_PREVIEW_WEB_SECRETS).toEqual(['BODY_ACCESS_JWT_SECRET']);
  await expect(
    checkPreviewVersions(
      receipts,
      environment.PREVIEW_SHA,
      getWithBodySecret(previewWorkerName('web')),
    ),
  ).rejects.toThrow(
    'must not bind BODY_ACCESS_JWT_SECRET; remove the stale binding per docs/adr/0020-read-side-secret-boundaries.md',
  );
});

test('checks the persistent Convex field key before configuring Preview', () => {
  const run = (names) =>
    Bun.spawnSync({
      cmd: [
        'bash',
        '-ec',
        `bun() {
           case "$*" in
             '--no-env-file x convex env list --names-only --env-file /dev/null') echo "$MOCK_NAMES" ;;
             *'env set'*) echo write >&2; cat >/dev/null ;;
             '--no-env-file -e '*) echo fixture-namespace ;;
             *) return 1 ;;
           esac
         }
         export -f bun
         export PREVIEW_SHA="$(git rev-parse HEAD)"
         exec bash scripts/ci/deploy-preview-convex.sh configure`,
      ],
      cwd: root,
      env: {
        PATH: process.env.PATH,
        NEXT_PUBLIC_CONVEX_URL: environment.PREVIEW_CONVEX_URL,
        PREVIEW_CONVEX_URL: environment.PREVIEW_CONVEX_URL,
        MOCK_NAMES: names,
        ...Object.fromEntries(
          (
            'AUTH0_DOMAIN AUTH0_CLIENT_ID AUTH0_CLIENT_SECRET BODY_ACCESS_JWT_SECRET PIPES_API_SHARED_SECRET ' +
            'USAGE_SYNC_SECRET AGENT_INGEST_SHARED_SECRET SENTRY_DSN MCP_JWT_SECRET MCP_JWT_PUBLIC_KEY ' +
            'MCP_JWT_PRIVATE_KEY MCP_BACKEND_SHARED_SECRET SPLITCH_API_KEY OPENROUTER_API_KEY PREVIEW_CONVEX_KV_TOKEN ' +
            'PREVIEW_CLOUDFLARE_ANALYTICS_TOKEN TB_TOKEN CLOUDFLARE_ACCOUNT_ID PREVIEW_API_KEYS_NAMESPACE_ID ' +
            'PREVIEW_MODEL_PRICING_NAMESPACE_ID TB_HOST PREVIEW_TINYBIRD_WORKSPACE_ID'
          )
            .split(' ')
            .map((name) => [name, 'fixture']),
        ),
      },
    });

  const missing = run('SENTRY_DSN');
  expect(missing.exitCode).toBe(1);
  expect(missing.stderr.toString()).toContain('CONVEX_FIELD_ENCRYPTION_KEY');
  expect(missing.stderr.toString()).not.toContain('write');
  expect(run('SENTRY_DSN\nCONVEX_FIELD_ENCRYPTION_KEY').exitCode).toBe(0);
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
          '  [[ "$app" != "$MOCK_FAIL_APP" ]]',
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
    const run = (MOCK_FAIL_APP, PREVIEW_SHA = head) =>
      Bun.spawnSync({
        cmd: ['bash', script],
        cwd: root,
        env: { ...env, MOCK_FAIL_APP, PREVIEW_SHA },
      });
    const commands = () => readFileSync(log, 'utf8').trim().split('\n');

    expect(run('').exitCode).toBe(0);
    const sent = commands();
    expect(sent.map((line) => line.split(' ')[0])).toEqual(apps);
    for (const line of sent)
      expect(line).toContain('deploy --env preview --config .wrangler/preview.json');
    expect(sent.at(-1)).toContain('opennextjs-cloudflare deploy');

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

    writeFileSync(log, '');
    writeFileSync(secretKeysLog, '');
    expect(run('agent-consumer').exitCode).not.toBe(0);
    expect(commands().map((line) => line.split(' ')[0])).toEqual([
      'proxy-consumer',
      'agent-consumer',
    ]);
    writeFileSync(log, '');
    expect(run('', 'b'.repeat(40)).exitCode).not.toBe(0);
    expect(readFileSync(log, 'utf8')).toBe('');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
