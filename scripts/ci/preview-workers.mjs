import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PREVIEW_CONFIG = '.wrangler/preview.json';
export const TINYBIRD_HOST = 'https://api.us-west-2.aws.tinybird.co';
export const COLLECTOR_CREDS_NAMESPACE_ID = '422b54e456c7446ea5ba4f9ef9a8c84e';
export const webRunWorkerFirst = [
  '/agents.md',
  '/docs/quick-start.md',
  '/docs/sdk-reference.md',
  '/docs/opentelemetry.md',
];

export const previewBuckets = ['trace-flow-storage-preview', 'trace-flow-agent-deliveries-preview'];
export const previewQueues = [
  'trace-flow-requests-preview',
  'trace-flow-requests-dlq-preview',
  'agent-ingest-preview',
  'agent-ingest-dlq-preview',
  'agent-snapshot-preview',
];
const [storage, deliveries] = previewBuckets;
const [requests, requestsDlq, agents, agentsDlq, snapshots] = previewQueues;
const kvIds = {
  API_KEYS: 'PREVIEW_API_KEYS_NAMESPACE_ID',
  MODEL_PRICING: 'PREVIEW_MODEL_PRICING_NAMESPACE_ID',
};
const bindingKeys = ['kv_namespaces', 'r2_buckets', 'analytics_engine_datasets', 'services'];
const previewOnlyKeys = [
  ...bindingKeys,
  'ai',
  'durable_objects',
  'migrations',
  'name',
  'observability',
  'preview_urls',
  'queues',
  'ratelimits',
  'routes',
  'triggers',
  'vars',
  'version_metadata',
  'workers_dev',
];
const inheritedKeys = [
  'compatibility_date',
  'compatibility_flags',
  'logpush',
  'main',
  'migrations',
  'observability',
  'placement',
  'upload_source_maps',
];

// Consumers precede queue publishers and RPC callers. Web is the last public deployment.
export const previewWorkers = {
  'proxy-consumer': {
    name: 'trace-flow-consumer-preview',
    kv: ['MODEL_PRICING'],
    r2: { STORAGE: storage },
    analytics: 'trace-flow-consumer-preview',
    consumers: { [requests]: requestsDlq, [requestsDlq]: null },
    objects: { TRACE_BATCHER: 'TraceBatcher' },
    vars: { TINYBIRD_HOST, TINYBIRD_TRACE_WRITE_MODE: 'clean' },
  },
  'agent-consumer': {
    kv: ['MODEL_PRICING'],
    r2: { AGENT_DELIVERIES: deliveries },
    producers: { AGENT_QUEUE: agents, AGENT_SNAPSHOT_QUEUE: snapshots },
    consumers: { [agents]: agentsDlq, [agentsDlq]: null, [snapshots]: null },
    objects: {
      AGENT_DEAD_LETTERS: 'AgentDeadLetters',
      AGENT_DELIVERY: 'AgentDelivery',
      AGENT_DELIVERY_COORDINATOR: 'AgentDeliveryCoordinator',
      AGENT_SNAPSHOT_CAPACITY: 'SnapshotCapacity',
    },
    vars: { TINYBIRD_HOST, BODY_ENCRYPTION_KEY_ID: 'v1' },
  },
  api: {
    name: 'trace-flow-raw-api-preview',
    domain: 'raw.preview.trace-flow.dev',
    r2: { STORAGE: storage },
    vars: { BODY_ENCRYPTION_KEY_ID: 'v1' },
    convex: 'CONVEX_SITE_URL',
  },
  'pipes-api': {
    domain: 'pipes.preview.trace-flow.dev',
    vars: { TINYBIRD_API_URL: TINYBIRD_HOST },
    convex: 'CONVEX_SITE_URL',
  },
  mcp: {
    domain: 'mcp.preview.trace-flow.dev',
    vars: { TINYBIRD_API_URL: TINYBIRD_HOST },
    convex: 'CONNECT_BASE_URL',
  },
  proxy: {
    domain: 'gateway.preview.trace-flow.dev',
    kv: ['API_KEYS'],
    r2: { STORAGE: storage },
    analytics: 'trace-flow-proxy-preview',
    producers: { REQUEST_QUEUE: requests },
    objects: { USAGE_TRACKER: 'UsageTracker', TRACE_DELIVERY_SWEEP: 'TraceDeliverySweep' },
    vars: { BODY_ENCRYPTION_KEY_ID: 'v1', TRACE_DELIVERY_NAMESPACE: 'preview' },
    convex: 'CONVEX_SITE_URL',
  },
  'agent-ingest': {
    domain: 'collector.preview.trace-flow.dev',
    kv: ['COLLECTOR_CREDS'],
    r2: { AGENT_DELIVERIES: deliveries },
    services: [
      {
        binding: 'AGENT_CONSUMER',
        service: 'trace-flow-agent-consumer-preview',
        entrypoint: 'AgentIngestion',
      },
    ],
    convex: 'CONVEX_SITE_URL',
  },
  web: {
    domain: 'preview.trace-flow.dev',
    vars: {
      APP_BASE_URL: 'https://preview.trace-flow.dev',
      NEXT_PUBLIC_SITE_URL: 'https://preview.trace-flow.dev',
      NEXT_PUBLIC_GATEWAY_URL: 'https://gateway.preview.trace-flow.dev',
    },
  },
};

export function previewWorkerName(app) {
  return previewWorkers[app].name ?? `trace-flow-${app}-preview`;
}

export function previewConvexSite(url) {
  if (
    !/^https:\/\/[a-z0-9]+(?:-[a-z0-9]+)+\.convex\.cloud$/.test(url ?? '') ||
    ['https://hardy-iguana-812.convex.cloud', 'https://laudable-bison-427.convex.cloud'].includes(
      url,
    )
  ) {
    throw new Error('PREVIEW_CONVEX_URL must be the dedicated Preview Convex origin');
  }
  return url.replace(/\.cloud$/, '.site');
}

function exact(actual, expected, context) {
  if (!Bun.deepEquals(actual, expected)) throw new Error(`Unexpected Preview ${context}`);
}

function pairs(items, key, validate) {
  const entries = (items ?? []).map((item) => [item[key], validate(item)]);
  if (new Set(entries.map(([name]) => name)).size !== entries.length) {
    throw new Error(`Duplicate Preview binding or route field: ${key}`);
  }
  return Object.fromEntries(entries);
}

export async function readConfig(root, app) {
  const directory = join(root, 'apps', app);
  const paths = ['wrangler.toml', 'wrangler.jsonc', 'wrangler.json'].map((name) =>
    join(directory, name),
  );
  const found = (
    await Promise.all(paths.map(async (path) => [path, await Bun.file(path).exists()]))
  ).filter(([, exists]) => exists);
  if (found.length !== 1) throw new Error(`Expected one Wrangler config for ${app}`);
  const [[path]] = found;
  if (path.endsWith('.toml')) return Bun.TOML.parse(await readFile(path, 'utf8'));
  return (await import(pathToFileURL(resolve(path)).href)).default;
}

export function checkWorker(app, config) {
  const expected = previewWorkers[app];
  const preview = config.env?.preview ?? {};
  const check = (actual, wanted, key) => exact(actual, wanted, `${app} ${key}`);

  check(preview.name, previewWorkerName(app), 'name');
  check(preview.workers_dev, false, 'workers.dev setting');
  check(preview.preview_urls, false, 'version preview URLs');
  check(
    preview.routes ?? [],
    expected.domain ? [{ pattern: expected.domain, custom_domain: true }] : [],
    'routes',
  );
  check(preview.version_metadata, { binding: 'CF_VERSION_METADATA' }, 'version metadata');
  check(preview.services ?? [], expected.services ?? [], 'services');
  check(preview.ai, app === 'web' ? { binding: 'AI' } : undefined, 'AI binding');
  if (app === 'web') {
    check(config.assets?.html_handling, 'none', 'assets html_handling');
    check(config.assets?.not_found_handling, 'none', 'assets not_found_handling');
    check(config.assets?.run_worker_first ?? [], webRunWorkerFirst, 'assets run_worker_first');
  }
  check(
    preview.vars,
    {
      SENTRY_ENVIRONMENT: 'preview',
      AXIOM_DATASET: 'cloudflare',
      ...expected.vars,
    },
    'variables',
  );

  const kv = Object.fromEntries((expected.kv ?? []).map((name) => [name, { binding: name }]));
  if (app === 'agent-ingest') kv.COLLECTOR_CREDS.id = COLLECTOR_CREDS_NAMESPACE_ID;
  check(
    pairs(preview.kv_namespaces, 'binding', (item) => item),
    kv,
    'KV bindings',
  );
  check(
    pairs(preview.r2_buckets, 'binding', (item) => {
      check(item, { binding: item.binding, bucket_name: item.bucket_name }, 'R2 binding fields');
      return item.bucket_name;
    }),
    expected.r2 ?? {},
    'buckets',
  );
  check(
    preview.analytics_engine_datasets ?? [],
    expected.analytics ? [{ binding: 'ANALYTICS', dataset: expected.analytics }] : [],
    'Analytics Engine datasets',
  );
  check(
    Object.keys(preview.queues ?? {}).filter((key) => !['producers', 'consumers'].includes(key)),
    [],
    'queue fields',
  );
  check(
    pairs(preview.queues?.producers, 'binding', (item) => {
      check(item, { binding: item.binding, queue: item.queue }, 'queue producer fields');
      return item.queue;
    }),
    expected.producers ?? {},
    'producer queues',
  );
  check(
    pairs(preview.queues?.consumers, 'queue', (item) => item.dead_letter_queue ?? null),
    expected.consumers ?? {},
    'consumer queues and DLQs',
  );
  check(
    Object.keys(preview.durable_objects ?? {}).filter((key) => key !== 'bindings'),
    [],
    'Durable Object fields',
  );
  check(
    pairs(preview.durable_objects?.bindings, 'name', (item) => {
      check(
        item,
        { name: item.name, class_name: item.class_name },
        'Durable Object binding fields',
      );
      return item.class_name;
    }),
    expected.objects ?? {},
    'Durable Object classes',
  );
  const migrations = preview.migrations ?? config.migrations ?? [];
  for (const migration of migrations) {
    if (migration.transferred_classes?.length) {
      throw new Error(`Preview ${app} cannot transfer Durable Objects from another Worker`);
    }
  }

  check(
    Object.keys(preview).filter((key) => !previewOnlyKeys.includes(key)),
    [],
    'configuration fields',
  );
  const nonPreviewLimits = [
    config,
    ...Object.entries(config.env ?? {})
      .filter(([env]) => env !== 'preview')
      .map(([, env]) => env),
  ].flatMap((env) => (env.ratelimits ?? []).map((limit) => String(limit.namespace_id)));
  if (
    preview.ratelimits?.some(({ namespace_id }) => nonPreviewLimits.includes(String(namespace_id)))
  ) {
    throw new Error(`Preview ${app} reuses a rate-limit namespace`);
  }
  return preview;
}

export function resolveWorker(app, config, env = process.env) {
  const preview = structuredClone(checkWorker(app, config));
  const inherited = Object.fromEntries(
    inheritedKeys.map((name) => [name, structuredClone(config[name])]),
  );
  // Trusted preview policy: enforce query-string redaction even when previewing older PR branches
  // whose Wrangler configs predate `redact_query_string = true`.
  if (inherited.observability && typeof inherited.observability === 'object') {
    inherited.observability.redact_query_string = true;
  }
  if (preview.observability && typeof preview.observability === 'object') {
    preview.observability.redact_query_string = true;
  }
  const sha = env.PREVIEW_SHA;
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('Expected a full Preview commit SHA');
  preview.vars.PREVIEW_COMMIT_SHA = sha;
  const convexSite = previewConvexSite(env.PREVIEW_CONVEX_URL);
  if (previewWorkers[app].convex) preview.vars[previewWorkers[app].convex] = convexSite;

  for (const binding of preview.kv_namespaces ?? []) {
    if (binding.id) continue;
    const variable = kvIds[binding.binding];
    const id = env[variable];
    if (!/^[a-f0-9]{32}$/.test(id ?? ''))
      throw new Error(`${variable} must be a real namespace ID`);
    binding.id = id;
  }

  return {
    ...inherited,
    main: `../${config.main ?? ''}`,
    ...(app === 'web'
      ? {
          assets: {
            binding: 'ASSETS',
            directory: '../.open-next/assets',
            html_handling: 'none',
            not_found_handling: 'none',
            run_worker_first: structuredClone(webRunWorkerFirst),
          },
        }
      : {}),
    name: preview.name,
    env: { preview },
  };
}

if (import.meta.main) {
  const [command, root = '.'] = process.argv.slice(2);
  if (!['check', 'resolve'].includes(command)) throw new Error('Expected check or resolve');
  for (const app of Object.keys(previewWorkers)) {
    const config = await readConfig(root, app);
    checkWorker(app, config);
    if (command === 'resolve') {
      const file = join(root, 'apps', app, PREVIEW_CONFIG);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(resolveWorker(app, config), null, 2));
    }
  }
}
