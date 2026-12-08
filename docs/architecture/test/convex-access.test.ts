import ts from 'typescript';
import { expect, it } from 'vitest';
import { anyTable, convexAccess, convexComponentPackages } from '../scan/convex-access';

const entry = '/convex-fixture/access.ts';

function scan(code: string, schemaTables = new Set(['members', 'documents'])) {
  const sources = new Map([
    [
      '/convex-fixture/node_modules/convex/dist/esm-types/server/database.d.ts',
      `export type Id<T extends string> = string & { __tableName: T };
       interface BaseDatabaseReader {
         query(table: string): void;
         get(id: Id<string>): void;
         get<T extends string>(table: T, id: Id<T>): void;
       }
       export interface GenericDatabaseReader extends BaseDatabaseReader {
         system: BaseDatabaseReader;
       }
       export interface GenericDatabaseWriter extends GenericDatabaseReader {
         insert(table: string, value: object): void;
         patch(id: Id<string>, value: object): void;
         replace(id: Id<string>, value: object): void;
         delete(id: Id<string>): void;
       }`,
    ],
    [
      '/convex-fixture/_generated/server.d.ts',
      `import type { GenericDatabaseReader, GenericDatabaseWriter } from '../node_modules/convex/dist/esm-types/server/database';
       export type DatabaseReader = GenericDatabaseReader;
       export type DatabaseWriter = GenericDatabaseWriter;
       export type { Id } from '../node_modules/convex/dist/esm-types/server/database';`,
    ],
    ['/convex-fixture/_generated/api.d.ts', 'export declare const components: { limiter: {} };'],
    [entry, code],
  ]);
  const options: ts.CompilerOptions = {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noLib: true,
    strict: true,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const program = ts.createProgram([...sources.keys()], options, {
    ...host,
    fileExists: (path) => sources.has(path),
    directoryExists: (path) => [...sources.keys()].some((file) => file.startsWith(`${path}/`)),
    getSourceFile: (path, languageVersion) => {
      const contents = sources.get(path);
      return contents === undefined
        ? undefined
        : ts.createSourceFile(path, contents, languageVersion);
    },
  });
  return convexAccess(program.getSourceFile(entry)!, program.getTypeChecker(), schemaTables);
}

it('reads database access and installed component references from TypeScript', () => {
  const { reads, writes, components } = scan(`
    import { components as installed } from './_generated/api';
    import type { DatabaseReader, DatabaseWriter, Id } from './_generated/server';
    declare const reader: DatabaseReader;
    declare const db: DatabaseWriter;
    declare const id: Id<'documents'>;
    declare const eitherId: Id<'jobs'> | Id<'runs'>;
    declare const table: 'drafts' | 'posts';
    reader.query('members');
    db.query(table);
    db.get(id);
    db.get('attachments', 'file' as Id<'attachments'>);
    db.insert('events', {});
    db.patch(id, {});
    db.replace('job' as Id<'schedules'>, {});
    db.delete(eitherId);
    db.system.query('_storage');
    const system = reader.system;
    system.get('_scheduled_functions', 'id' as Id<'_scheduled_functions'>);
    const unrelated = { get: (key: string) => key, components: { search: 1 } };
    unrelated.get('cache');
    unrelated.components.search;
    function shadow(installed: { other: number }) { return installed.other; }
    void installed.limiter;
  `);

  expect(reads).toEqual(new Set(['members', 'drafts', 'posts', 'documents', 'attachments']));
  expect(writes).toEqual(new Set(['events', 'documents', 'schedules', 'jobs', 'runs']));
  expect(components).toEqual(new Set(['limiter']));
});

it('reports the source location when a database call has no resolvable table', () => {
  expect(() =>
    scan(`import type { DatabaseWriter, Id } from './_generated/server';
declare const db: DatabaseWriter;
declare const id: Id<string>;
db.get(id);`),
  ).toThrow('/convex-fixture/access.ts:4: cannot resolve table for db.get');
});

it('counts a call that can reach every schema table as access to the whole database', () => {
  const { reads, writes } = scan(
    `import type { DatabaseWriter, Id } from './_generated/server';
declare const db: DatabaseWriter;
type TableNames = 'members' | 'documents';
function deleteOne<T extends { _id: Id<TableNames> }>(item: T) {
  db.delete(item._id);
}
declare const member: Id<'members'>;
db.get(member);`,
  );

  expect(reads).toEqual(new Set(['members']));
  expect(writes).toEqual(new Set([anyTable]));
});

it('reads installed component names and packages from the generated API', () => {
  const api = ts.createSourceFile(
    '/convex-fixture/_generated/api.d.ts',
    `export declare const components: {
  limiter: import("@convex-dev/rate-limiter/_generated/component.js").ComponentApi<"limiter">;
  flags: import("flags/_generated/component.js").ComponentApi<"flags">;
};`,
    ts.ScriptTarget.Latest,
    true,
  );

  expect(convexComponentPackages(api)).toEqual(
    new Map([
      ['limiter', '@convex-dev/rate-limiter'],
      ['flags', 'flags'],
    ]),
  );
});
