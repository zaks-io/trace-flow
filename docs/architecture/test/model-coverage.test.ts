import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LikeC4 } from 'likec4';
import { beforeAll, describe, expect, it } from 'vitest';
import { convexTables, crossGroupReferences } from './convex-schema';
import { declaredRoutes } from './http-routes';
import { repoProgram } from './repo-program';
import {
  filesCreatingTables,
  isSource,
  repoRoot,
  sqliteTablesIn,
  workspaceDirectories,
} from './source-scan';
import { durableObjectBindings, runtimeWorkerConfigs } from './wrangler-config';
import {
  checkRuntimeDestinations,
  modelRuntimeEdges,
  wranglerRuntimeEdges,
} from './runtime-relationships';

// These rules keep the architecture map honest as the repository changes: a new app, package or
// table needs an element, a moved file breaks its link, and nothing deployable goes undocumented.

const projectDir = fileURLToPath(new URL('..', import.meta.url));
const sourcePrefix = 'https://github.com/zaks-io/trace-flow/';
const sourceLink = /^https:\/\/github\.com\/zaks-io\/trace-flow\/(?:tree|blob)\/main\/([^?#]+)/;

const containerKinds = new Set(['worker', 'webapp', 'backend', 'localApp']);
// packages/convex is the Convex backend; every other package is a library.
const ownerKinds: Record<string, Set<string>> = {
  apps: containerKinds,
  packages: new Set(['library', 'backend']),
};
const storeKinds = new Set(['queue', 'bucket', 'keyValue', 'database']);
const describedKinds = new Set([
  ...containerKinds,
  ...storeKinds,
  'library',
  'tables',
  'durableObject',
  'rateLimiter',
]);

type ComputedModel = Awaited<ReturnType<LikeC4['computedModel']>>;
let model: ComputedModel;

beforeAll(async () => {
  const likec4 = await LikeC4.fromWorkspace(projectDir, { throwIfInvalid: true, logger: false });
  model = await likec4.computedModel();
}, 60_000);

interface DurableObjectShape {
  title: string;
  sources: string[];
  sqliteTables: string[];
}

interface Linked {
  id: string;
  kind: string;
  links: ReadonlyArray<{ url: string }>;
}

function logicalElements(): Linked[] {
  return [...model.elements()].map(({ id, kind, links }) => ({ id, kind, links }));
}

const markdownRepoLink = /\]\((https:\/\/github\.com\/zaks-io\/trace-flow\/[^)\s]+)\)/g;

// Views carry their own links, and the decision and spec indexes link documents from Markdown tables.
function linkedViews(): Linked[] {
  return [...model.views()].map((view) => ({
    id: `view:${view.id}`,
    kind: 'view',
    links: [
      ...view.links,
      ...[...(view.description.md ?? '').matchAll(markdownRepoLink)].map(([, url]) => ({
        url: url!,
      })),
    ],
  }));
}

const indexRow =
  /^\|\s*\[[^\]]+\]\((https:\/\/github\.com\/zaks-io\/trace-flow\/[^)\s]+)\)\s*\|([^|]*)\|([^|]*)\|$/;
const reference = /\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;

// The decision and spec indexes are three-column tables: document link, governed elements, views.
function indexRows(viewId: string): Array<{ path: string; governs: string[]; views: string[] }> {
  const refs = (cell: string) => [...cell.matchAll(reference)].map(([, ref]) => ref!.trim());
  return (model.view(viewId).description.md ?? '').split('\n').flatMap((line) => {
    const [, url, governs, views] = indexRow.exec(line.trim()) ?? [];
    const path = url && sourceLink.exec(url)?.[1];
    return path
      ? [{ path: decodeURIComponent(path), governs: refs(governs!), views: refs(views!) }]
      : [];
  });
}

// Deployment instances inherit their element's links, so they only add links to check.
function allLinkedElements(): Linked[] {
  return [
    ...logicalElements(),
    ...linkedViews(),
    ...[...model.deployment.elements()].map(({ id, links }) => ({ id, kind: 'deployment', links })),
  ];
}

function linkedPaths(elements: Linked[]): Array<{ element: string; kind: string; path: string }> {
  return elements.flatMap((element) =>
    element.links.flatMap((link) => {
      const path = sourceLink.exec(link.url)?.[1];
      return path
        ? [{ element: element.id, kind: element.kind, path: decodeURIComponent(path) }]
        : [];
    }),
  );
}

function metadataList(
  element: { getMetadata(key: string): string | string[] | undefined },
  key: string,
): string[] {
  return [element.getMetadata(key) ?? []].flat();
}

function tinybirdDatasources(): string[] {
  return readdirSync(join(repoRoot, 'datasources'))
    .filter((file) => file.endsWith('.datasource'))
    .map((file) => file.replace(/\.datasource$/, ''));
}

// Limits views and the consumer Workers each must show with every queue they consume. Listed
// explicitly so excluding a queue from a view fails instead of shrinking what the test checks.
const limitViews: [string, string[]][] = [
  ['cloudflareLimits', ['traceflow.proxyConsumer', 'traceflow.agentConsumer']],
  ['llmCaptureLimits', ['traceflow.proxyConsumer']],
  ['agentAnalyticsLimits', ['traceflow.agentConsumer']],
];

const consumerLabel = /^batches of (\d+), (\d+) s wait, (\d+) concurrent consumers(?: of 250)?$/;

/** Resolves a production Worker or queue name to the logical element it deploys. */
function productionElementFor(): (name: string) => string {
  const elements = new Map(
    [...model.deployment.instances()]
      .filter((instance) => instance.id.startsWith('production.cloudflare.'))
      .map((instance) => [instance.title, instance.element.id]),
  );
  return (name) => {
    const element = elements.get(name);
    if (!element) throw new Error(`No production instance is titled ${name}`);
    return element;
  };
}

function tableGroupListing(store: string): string[] {
  return [...model.elements()]
    .filter((element) => element.kind === 'tables' && element.id.startsWith(`${store}.`))
    .flatMap((element) => metadataList(element, 'tables'));
}

describe('architecture model', () => {
  it('maps every app and package directory to exactly one element of the expected kind', () => {
    const owners = new Map<string, Map<string, string>>();
    for (const { element, kind, path } of linkedPaths(logicalElements())) {
      owners.set(path, (owners.get(path) ?? new Map()).set(element, kind));
    }

    const directories = workspaceDirectories();
    const unmapped = directories.filter((dir) => !owners.has(dir));
    const shared = directories.filter((dir) => (owners.get(dir)?.size ?? 0) > 1);
    const wrongKind = directories.flatMap((dir) => {
      const allowed = ownerKinds[dir.split('/')[0]!]!;
      return [...(owners.get(dir) ?? [])]
        .filter(([, kind]) => !allowed.has(kind))
        .map(([element, kind]) => `${dir}: ${element} is a ${kind}`);
    });

    expect(unmapped, 'Add an element that links to each new directory').toEqual([]);
    expect(shared, 'Each directory belongs to one element').toEqual([]);
    expect(wrongKind, 'Apps map to containers, packages to libraries or the backend').toEqual([]);
  });

  it.each([
    ['traceflow.convexDb', convexTables],
    ['traceflow.tinybird', tinybirdDatasources],
  ])('lists every %s table in exactly one table group', async (store, schemaTables) => {
    const actual = await schemaTables();
    const listed = tableGroupListing(store);
    const duplicated = listed.filter((table, index) => listed.indexOf(table) !== index);

    expect(actual.length, 'The schema parser found no tables').toBeGreaterThan(0);
    expect(
      actual.filter((table) => !listed.includes(table)),
      'Add each new table to a group',
    ).toEqual([]);
    expect(
      listed.filter((table) => !actual.includes(table)),
      'Remove tables that no longer exist',
    ).toEqual([]);
    expect(duplicated, 'Each table belongs to one group').toEqual([]);
  });

  it('links the field definitions of each Tinybird datasource from its own table group', () => {
    for (const group of model.elements()) {
      if (group.kind !== 'tables' || !group.id.startsWith('traceflow.tinybird.')) continue;
      const schemas = linkedPaths([group]).map(({ path }) => path);
      for (const table of metadataList(group, 'tables')) {
        expect(schemas, group.id).toContain(`datasources/${table}.datasource`);
      }
    }
  });

  it('models typed Convex document IDs that cross table groups', async () => {
    const groups = new Map<string, string>();
    for (const group of model.elements()) {
      if (!group.id.startsWith('traceflow.convexDb.')) continue;
      for (const table of metadataList(group, 'tables')) groups.set(table, group.id);
    }
    const actual = [...model.relationships()]
      .filter(({ kind }) => kind === 'references')
      .map(({ source, target }) => `${source.id} -> ${target.id}`);
    expect(new Set(actual)).toEqual(await crossGroupReferences(groups));
  });

  it.each([
    ['docs/adr', /\.md$/, 'decisions'],
    ['specs', /\.md$/, 'specs'],
    ['apps/web/src/app', /(?:^|\/)page\.(?:[jt]sx?|mdx)$/, 'pages'],
  ] as const)('links %s files from their logical owners', (directory, name, category) => {
    const elements = logicalElements().filter(
      ({ id }) => category !== 'pages' || id.startsWith('traceflow.web.'),
    );
    const linked = new Set(linkedPaths(elements).map(({ path }) => path));
    const files = readdirSync(join(repoRoot, directory), { recursive: true, encoding: 'utf8' })
      .filter((file) => name.test(file))
      .map((file) => `${directory}/${file}`);
    expect(files.length).toBeGreaterThan(0);
    expect(
      files.filter((file) => !linked.has(file)),
      'Link new files from their owning element',
    ).toEqual([]);
  });

  it.each([
    ['docs/adr', 'decisionRecords'],
    ['specs', 'specIndex'],
  ] as const)('indexes every %s file in the %s view', (directory, viewId) => {
    const rows = indexRows(viewId);
    const files = readdirSync(join(repoRoot, directory), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.md'))
      .map((file) => `${directory}/${file}`);
    expect(
      files.filter((file) => !rows.some(({ path }) => path === file)),
      `Add a row to ${viewId} in views/decisions.c4`,
    ).toEqual([]);

    const elementIds = new Set<string>([...model.elements()].map(({ id }) => id));
    const viewIds = new Set<string>([...model.views()].map(({ id }) => id));
    expect(
      rows.flatMap(({ path, governs, views }) => [
        ...(governs.length === 0 ? [`${path}: names no element`] : []),
        ...governs
          .filter((ref) => !elementIds.has(ref))
          .map((ref) => `${path}: ${ref} is not an element`),
        ...views
          .filter((ref) => !ref.startsWith('view:') || !viewIds.has(ref.slice('view:'.length)))
          .map((ref) => `${path}: ${ref} is not a view`),
      ]),
      'Each row links a document, names the elements it governs, then lists only views',
    ).toEqual([]);
  });

  it('maps each Durable Object class to one element that links its schema and lists its tables', () => {
    const bindings = durableObjectBindings();
    const program = repoProgram([...new Set(bindings.map(({ entry }) => entry))]);
    const classes = bindings.map((binding) => ({
      ...binding,
      file: program.exportedFrom(binding.entry, binding.className),
    }));
    const classFiles = new Set(classes.flatMap(({ file }) => (file ? [file] : [])));
    const creating = filesCreatingTables();
    const byIdentity = (a: DurableObjectShape, b: DurableObjectShape) =>
      `${a.title}#${a.sources.join()}`.localeCompare(`${b.title}#${b.sources.join()}`);

    // A Durable Object owns the tables that its class file and the code it loads create. Another
    // Durable Object's class file creates only that object's tables, so importing a value from it,
    // such as an instance name, adds none.
    const expected = classes
      .filter(({ file }) => file !== undefined)
      .map(({ className, file }): DurableObjectShape => {
        const sources = [file!, ...program.runtimeDependencies(file!, classFiles)]
          .filter((path) => path === file || creating.includes(path))
          .sort();
        return {
          title: className,
          sources,
          sqliteTables: [...new Set(sources.flatMap(sqliteTablesIn))].sort(),
        };
      })
      .sort(byIdentity);
    const actual = [...model.elements()]
      .filter((element) => element.kind === 'durableObject')
      .map(
        (element): DurableObjectShape => ({
          title: element.title,
          sources: linkedPaths([element])
            .map(({ path }) => path)
            .filter(isSource)
            .sort(),
          sqliteTables: metadataList(element, 'sqliteTables').sort(),
        }),
      )
      .sort(byIdentity);

    expect(
      classes
        .filter(({ file }) => file === undefined)
        .map(({ entry, className }) => ({ entry, className })),
      'Export each bound Durable Object class from its Worker entry point',
    ).toEqual([]);
    expect(creating.length, 'The source scan found no CREATE TABLE statements').toBeGreaterThan(0);
    expect(
      creating.filter((path) => !expected.some(({ sources }) => sources.includes(path))),
      'Create SQLite tables only in Durable Object code',
    ).toEqual([]);
    expect(
      actual,
      'Title one element per bound class, link its class file and each file in its code that creates tables, and list those tables',
    ).toEqual(expected);
  });

  it.each(['development', 'production', 'preview'] as const)(
    'matches runtime bindings and destinations in %s',
    (environment) => {
      const configs = runtimeWorkerConfigs(environment);
      const instances = [...model.deployment.instances()].filter((instance) =>
        instance.id.startsWith(`${environment}.cloudflare.`),
      );
      const workers = linkedPaths(logicalElements()).filter(({ path }) =>
        configs.some(({ directory }) => path === directory),
      );
      for (const { name, directory } of configs) {
        const owner = workers.find(({ path }) => path === directory)?.element;
        expect(instances.find((instance) => instance.element.id === owner)?.title, directory).toBe(
          name,
        );
      }
      expect(wranglerRuntimeEdges(configs)).toEqual(
        modelRuntimeEdges(instances, [...model.relationships()]),
      );
    },
  );

  it('isolates Worker, queue, bucket and KV destinations across environments', () => {
    checkRuntimeDestinations({
      development: runtimeWorkerConfigs('development'),
      preview: runtimeWorkerConfigs('preview'),
      production: runtimeWorkerConfigs('production'),
    });
  });

  it('models every production rate-limit binding with its limit and period', () => {
    const elementFor = productionElementFor();
    const expected = runtimeWorkerConfigs('production')
      .flatMap(({ name, section }) =>
        (section.ratelimits ?? []).map(
          ({ name: binding, simple }) =>
            `${elementFor(name)} ${binding}: ${simple.limit} per ${simple.period}`,
        ),
      )
      .sort();
    const limiters = [...model.elements()].filter((element) => element.kind === 'rateLimiter');
    const actual = limiters
      .map(
        (element) =>
          `${element.parent?.id} ${element.title}: ${element.getMetadata('limit')} per ${element.getMetadata('period')}`,
      )
      .sort();
    const misdescribed = limiters
      .filter(
        (element) =>
          !(element.summary.text ?? '').startsWith(
            `${element.getMetadata('limit')} requests per ${element.getMetadata('period')} seconds`,
          ),
      )
      .map((element) => element.id);

    expect(actual, 'Add a rateLimiter element under its Worker, titled with the binding').toEqual(
      expected,
    );
    expect(misdescribed, 'Start each summary with its limit and period').toEqual([]);
  });

  it('repeats each rate limit in its Worker summary on the overview', () => {
    const nodes = [...model.view('cloudflareLimits').nodes()];
    const stale = [...model.elements()]
      .filter((element) => element.kind === 'rateLimiter')
      .filter((limiter) => {
        const summary = nodes.find((node) => node.id === limiter.parent?.id)?.description.text;
        const period = limiter.getMetadata('period');
        const per = period === '60' ? 'a minute' : `per ${period} seconds`;
        return !new RegExp(`\\b${limiter.getMetadata('limit')} [^.;,]*?${per}`).test(summary ?? '');
      })
      .map((limiter) => limiter.id);

    expect(stale, 'State each limit and period in its Worker summary').toEqual([]);
  });

  it.each(limitViews)(
    'labels every %s queue consumer with its production settings',
    (viewId, consumers) => {
      const elementFor = productionElementFor();
      const expected = new Map<string, string>(
        runtimeWorkerConfigs('production')
          .filter(({ name }) => consumers.includes(elementFor(name)))
          .flatMap(({ name, section }) =>
            (section.queues?.consumers ?? []).map((consumer) => {
              const { max_batch_size, max_batch_timeout, max_concurrency } = consumer;
              // Cloudflare's defaults would make a label state a number nobody chose.
              if ([max_batch_size, max_batch_timeout, max_concurrency].includes(undefined)) {
                throw new Error(
                  `${name}: set max_batch_size, max_batch_timeout and max_concurrency for ${consumer.queue}`,
                );
              }
              return [
                `${elementFor(consumer.queue)} -> ${elementFor(name)}`,
                `${max_batch_size} ${max_batch_timeout} ${max_concurrency}`,
              ] as const;
            }),
          ),
      );
      const shown = new Map<string, string>(
        [...model.view(viewId).edges()].flatMap((edge) => {
          const source = edge.source.element;
          const target = edge.target.element;
          if (source?.kind !== 'queue' || !target) return [];
          const key = `${source.id} -> ${target.id.split('.').slice(0, 2).join('.')}`;
          if (!expected.has(key)) return [];
          const [, size, timeout, concurrency] = consumerLabel.exec(edge.label ?? '') ?? [];
          return [[key, `${size} ${timeout} ${concurrency}`] as const];
        }),
      );

      expect(
        Object.fromEntries(shown),
        'Label each consumer edge "batches of N, N s wait, N concurrent consumers"',
      ).toEqual(Object.fromEntries(expected));
    },
  );

  it('models every HTTP route the source declares as a route of its container', async () => {
    const containers = linkedPaths(logicalElements()).filter(
      ({ kind, path }) => containerKinds.has(kind) && workspaceDirectories().includes(path),
    );
    const declared = (
      await Promise.all(
        containers.map(async ({ element, path }) =>
          (await declaredRoutes(path)).map(
            ({ method, path: route }) => `${element} ${method} ${route}`,
          ),
        ),
      )
    ).flat();

    const routes = [...model.elements()].filter((element) => element.kind === 'route');
    const incomplete = routes
      .filter((route) => metadataList(route, 'schedule').length === 0)
      .filter((route) => metadataList(route, 'methods').length === 0 || !route.getMetadata('path'))
      .map((route) => route.id);
    const modeled = routes
      .filter((route) => !route.getMetadata('mountedBy'))
      .flatMap((route) => {
        const container = route.id.split('.').slice(0, 2).join('.');
        const path = route.getMetadata('path');
        return metadataList(route, 'methods').map((method) => `${container} ${method} ${path}`);
      });

    expect(declared.length, 'The route scan found no routes').toBeGreaterThan(0);
    expect(incomplete, 'Give each route methods and a path, or a trigger a schedule').toEqual([]);
    // Each occurrence counts, so a route modeled twice or registered twice fails too.
    const missingFrom = (from: string[], remove: string[]) => {
      const left = [...remove];
      return from.filter((route) => {
        const index = left.indexOf(route);
        if (index !== -1) left.splice(index, 1);
        return index === -1;
      });
    };
    expect(missingFrom(declared, modeled), 'Add a route element for each new route').toEqual([]);
    expect(
      missingFrom(modeled, declared),
      'Remove duplicates and routes the source no longer declares',
    ).toEqual([]);
  });

  it('opens every component that serves routes to a view that shows each route', () => {
    const missing = [...model.elements()].flatMap((element) => {
      const routes = [...element.children()].filter((child) => child.kind === 'route');
      if (routes.length === 0) return [];
      const shown = new Set(
        [...(element.defaultView?.nodes() ?? [])].flatMap((node) => node.element?.id ?? []),
      );
      return routes.filter((route) => !shown.has(route.id)).map((route) => route.id);
    });

    expect(missing, "Show each route in its component's view in views/routes.c4").toEqual([]);
  });

  it('links only to repository paths that exist on disk', () => {
    const repoLinks = allLinkedElements().flatMap((element) =>
      element.links
        .filter((link) => link.url.startsWith(sourcePrefix))
        .map((link) => ({ element: element.id, url: link.url })),
    );
    const malformed = repoLinks.filter(({ url }) => !sourceLink.test(url));
    const missing = linkedPaths(allLinkedElements()).filter(
      ({ path }) => !existsSync(join(repoRoot, path)),
    );

    expect(malformed, 'Link with /tree/main/ or /blob/main/').toEqual([]);
    expect(missing, 'Update links after moving or deleting files').toEqual([]);
  });

  it('describes every container, store and package', () => {
    // LikeC4 fills technology from the kind's default or tech icon, so that half only catches
    // kinds with neither. The summary is always the element's own.
    const undescribed = [...model.elements()]
      .filter((element) => describedKinds.has(element.kind))
      .filter((element) => element.summary.isEmpty || !element.technology)
      .map((element) => element.id);

    expect(undescribed, 'Give each one a summary and a technology').toEqual([]);
  });

  it('deploys every container and store to production', () => {
    const undeployed = [...model.elements()]
      .filter((element) => containerKinds.has(element.kind) || storeKinds.has(element.kind))
      .filter(
        (element) =>
          ![...element.deployments()].some((instance) => instance.id.startsWith('production.')),
      )
      .map((element) => element.id);

    expect(undeployed, 'Add an instanceOf to deployment/environments.c4').toEqual([]);
  });

  it('shows every element in at least one view', () => {
    const orphans = [...model.elements()]
      .filter((element) => [...element.views()].length === 0)
      .map((element) => element.id);

    expect(orphans, 'Include each element in a view').toEqual([]);
  });

  it('reaches every view from the system context through diagram navigation', () => {
    const viewRef = /\[\[view:([\w-]+)/g;
    // View links resolve only in Markdown, so plain-text sources are skipped.
    const referenced = (...texts: Array<{ md?: string | null } | null | undefined>) =>
      texts.flatMap((text) => [...(text?.md ?? '').matchAll(viewRef)].map(([, id]) => id!));
    // Clicking a node, an edge, a step or a [[view:...]] link in a description, summary or
    // note opens these views.
    const opens = (id: string): string[] => {
      const view = model.view(id);
      const nodes = [...view.nodes()].flatMap((node) => [
        node.navigateTo?.id,
        ...referenced(node.description, node.element?.summary, node.element?.description),
      ]);
      const edges = [...view.edges()].flatMap((edge) => [
        edge.navigateTo?.id,
        ...[...edge.relationships('model')].map((relationship) => relationship.navigateTo?.id),
        ...referenced(edge.description, edge.$edge.notes),
      ]);
      return [...referenced(view.description), ...nodes, ...edges].filter(
        (target): target is string => target !== undefined,
      );
    };

    const reached = new Set(['index']);
    const pending = ['index'];
    while (pending.length > 0) {
      for (const target of opens(pending.pop()!)) {
        if (reached.has(target)) continue;
        reached.add(target);
        pending.push(target);
      }
    }
    const unreachable = [...model.views()].map((view) => view.id).filter((id) => !reached.has(id));

    expect(
      unreachable,
      'Link each view from a description, a navigateTo or an element it details',
    ).toEqual([]);
  });

  it('renders every view with at least one element', () => {
    const empty = [...model.views()]
      .filter((view) => [...view.nodes()].length === 0)
      .map((view) => view.id);

    expect(empty).toEqual([]);
  });
});
