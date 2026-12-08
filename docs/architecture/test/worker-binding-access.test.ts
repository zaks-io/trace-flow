import { join } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { repoRoot } from '../scan/source-scan';
import { resolveBindingUse, workerBindingAccess } from '../scan/worker-binding-access';
import type { WorkerBinding } from '../scan/wrangler-config';

const entry = 'apps/fixture/src/index.ts';
const helper = 'apps/fixture/src/helper.ts';
const workspaceHelper = 'packages/fixture/src/index.ts';
const platform = 'node_modules/@cloudflare/workers-types/index.d.ts';
const bindings: WorkerBinding[] = [
  { name: 'STORAGE', kind: 'bucket', target: 'objects' },
  { name: 'CACHE', kind: 'keyValue', target: 'CACHE' },
  { name: 'LIMITER', kind: 'rateLimiter', target: 'LIMITER' },
  { name: 'REGISTRATION_LIMITER', kind: 'rateLimiter', target: 'REGISTRATION_LIMITER' },
  { name: 'COUNTER', kind: 'durableObject', target: 'Counter' },
  { name: 'OTHER', kind: 'durableObject', target: 'Other' },
  { name: 'EVENTS', kind: 'queue', target: 'events' },
  { name: 'JOBS', kind: 'queue', target: 'jobs' },
  { name: 'SERVICE', kind: 'service', target: 'service' },
];

function scan(code: string, helpers: Record<string, string> = {}) {
  const source = {
    [platform]: `
      interface R2Bucket { get(key: string): object; put(key: string, content: string): void; }
      interface KVNamespace { get(key: string): string; }
      interface RateLimit { limit(options: { key: string }): void; }
      interface Queue<T> { send(message: T): void; }
      type DurableObjectStub<T> = { fetch(): void } & T;
      interface DurableObjectNamespace<T> { getByName(name: string): DurableObjectStub<T>; }
    `,
    'node_modules/library/index.d.ts': 'export function use(value: unknown): void;',
    ...helpers,
    [entry]: code,
  };
  const files = new Map(
    Object.entries(source).map(([path, content]) => [join(repoRoot, path), content]),
  );
  const options: ts.CompilerOptions = {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noLib: true,
    strict: true,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const program = ts.createProgram([...files.keys()], options, {
    ...host,
    fileExists: (path) => files.has(path),
    directoryExists: (path) => [...files.keys()].some((file) => file.startsWith(`${path}/`)),
    getSourceFile: (path, version) => {
      const content = files.get(path);
      return content === undefined ? undefined : ts.createSourceFile(path, content, version);
    },
  });
  const sources = new Map(
    [entry, ...Object.keys(helpers)].map((path) => [
      path,
      program.getSourceFile(join(repoRoot, path))!,
    ]),
  );
  const accesses = workerBindingAccess(sources, program.getTypeChecker(), bindings);
  const names = new Set([...accesses.values()].flatMap((file) => [...file.names]));
  return Object.fromEntries(
    [...accesses].map(([path, { uses }]) => [
      path,
      uses.flatMap((use) =>
        resolveBindingUse(use, names).map(({ binding, label, kind }) => [
          binding.name,
          kind,
          label,
        ]),
      ),
    ]),
  );
}

it('recognizes a direct call by binding name regardless of the receiver type', () => {
  expect(
    scan(`declare const env: { STORAGE: { get(key: string): object } }; env.STORAGE.get('key');`)[
      entry
    ],
  ).toEqual([['STORAGE', null, 'reads']]);
});

it('counts a binding call inside an app helper and follows a cast binding alias', () => {
  const accesses = scan(
    `import { store } from './helper';
     declare const env: { STORAGE: R2Bucket };
     store(env.STORAGE);
     const limiter = (env as Record<string, unknown>).LIMITER as { limit(): void };
     limiter.limit();`,
    { [helper]: "export function store(storage: R2Bucket) { storage.put('key', 'value'); }" },
  );
  expect(accesses).toEqual({
    [entry]: [['LIMITER', null, 'checks the rate limit']],
    [helper]: [['STORAGE', null, 'writes']],
  });
});

it('follows a binding through a contextual property and two repository interfaces', () => {
  const accesses = scan(
    `import { load } from '../../../packages/fixture/src/index';
     declare const env: { STORAGE: R2Bucket };
     load({ store: env.STORAGE });`,
    {
      [workspaceHelper]: `
        interface Reader { get(key: string): object; }
        interface Store { get(key: string): object; }
        function read(reader: Reader) { return reader.get('key'); }
        export function load(options: { store: Store }) { return read(options.store); }
      `,
    },
  );
  expect(accesses).toEqual({ [entry]: [], [workspaceHelper]: [['STORAGE', null, 'reads']] });
});

it('reports R2 passed to a library and counts a library call for a rate limiter', () => {
  expect(() =>
    scan(`import { use } from 'library';
declare const env: { STORAGE: R2Bucket };
use(env.STORAGE);`),
  ).toThrow(`${entry}:3: cannot classify STORAGE.library call as a read or write`);
  expect(
    scan(`import { use } from 'library';
declare const env: { LIMITER: RateLimit };
use(env.LIMITER);`)[entry],
  ).toEqual([['LIMITER', null, 'checks the rate limit']]);
});

it('narrows a generic Durable Object stub and distinguishes RPC from fetch', () => {
  expect(
    scan(`
      class Counter { increment() {} }
      declare const env: { COUNTER: DurableObjectNamespace<Counter> };
      env.COUNTER.getByName('id');
      const stub = env.COUNTER.getByName('id');
      stub.increment();
      stub.fetch();
    `)[entry],
  ).toEqual([
    ['COUNTER', 'rpc', 'calls'],
    ['COUNTER', null, 'calls fetch'],
  ]);
});

it('uses every named match when a type can refer to multiple bindings', () => {
  expect(
    scan(`
      declare const env: { LIMITER: RateLimit; REGISTRATION_LIMITER: RateLimit };
      function check(rate: RateLimit) { rate.limit({ key: 'ip' }); }
      check(env.LIMITER);
      check(env.REGISTRATION_LIMITER);
    `)[entry],
  ).toEqual([
    ['LIMITER', null, 'checks the rate limit'],
    ['REGISTRATION_LIMITER', null, 'checks the rate limit'],
  ]);
});

it('reports the location of an unresolved typed call', () => {
  expect(() =>
    scan(`declare const limiter: RateLimit;
limiter.limit({ key: 'ip' });`),
  ).toThrow(`${entry}:2: cannot resolve a Worker binding for RateLimit.limit`);
});

it('narrows a queue by its message type and counts service fetch as RPC', () => {
  expect(
    scan(`
      type EventMessage = { event: string };
      type JobMessage = { job: string };
      declare const env: {
        EVENTS: Queue<EventMessage>;
        JOBS: Queue<JobMessage>;
        SERVICE: { fetch(): void };
      };
      function send(queue: Queue<EventMessage>) { queue.send({ event: 'start' }); }
      send(env.EVENTS);
      void env.JOBS;
      env.SERVICE.fetch();
    `)[entry],
  ).toEqual([
    ['EVENTS', 'async', 'sends messages'],
    ['SERVICE', 'rpc', 'calls'],
  ]);
});

it('reports both wiring sites when an interface gets bindings of different kinds', () => {
  expect(() =>
    scan(`interface Reader { get(key: string): unknown; }
function read(reader: Reader) { return reader.get('key'); }
declare const env: { STORAGE: R2Bucket };
declare const kv: KVNamespace;
read(env.STORAGE);
read(kv);`),
  ).toThrow(`Reader receives both bucket at ${entry}:5 and keyValue at ${entry}:6`);
});
