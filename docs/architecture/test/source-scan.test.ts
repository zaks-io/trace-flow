import { describe, expect, it } from 'vitest';
import { repoProgram } from '../scan/repo-program';
import { createdTables } from '../scan/source-scan';

describe('createdTables', () => {
  it('reads SQL from string and template literals with escapes decoded', () => {
    const code = [
      "sql.exec('CREATE\\nTABLE IF NOT EXISTS audit_events (id)');",
      'sql.exec(`create table if not exists "audit-log" (id)`);',
      'sql.exec("CREATE TEMP TABLE [scratch rows] (id)");',
      'sql.exec(`CREATE VIRTUAL TABLE \\`search\\` USING fts5(body)`);',
    ].join('\n');

    expect(createdTables(code)).toEqual(['audit_events', 'audit-log', 'scratch rows', 'search']);
  });

  it('ignores comments and SQL whose table name is interpolated', () => {
    const code = [
      '// CREATE TABLE statements run on first use',
      '/* create table legacy (id) */',
      'sql.exec(`CREATE TABLE IF NOT EXISTS ${table} (id)`);',
      "sql.exec('-- CREATE TABLE retired (id)\\nSELECT 1');",
    ].join('\n');

    expect(createdTables(code)).toEqual([]);
  });

  it('reads through SQL comments without breaking quoted names', () => {
    const code = [
      'sql.exec(`CREATE /* migration */ TABLE current_rows (id)`);',
      'sql.exec(`CREATE TABLE "with--dashes" (id) -- trailing note`);',
    ].join('\n');

    expect(createdTables(code)).toEqual(['current_rows', 'with--dashes']);
  });

  it('ignores prose and string values that mention CREATE TABLE', () => {
    const code = [
      "console.warn('CREATE TABLE failed');",
      "console.warn('Run CREATE TABLE later (see the runbook)');",
      `sql.exec("INSERT INTO notes VALUES ('x; CREATE TABLE phantom (id)')");`,
      `sql.exec("INSERT INTO notes VALUES ('CREATE TABLE phantom (id)')");`,
      "sql.exec('SELECT 1; CREATE TABLE after_select (id)');",
    ].join('\n');

    expect(createdTables(code)).toEqual(['after_select']);
  });
});

describe('repoProgram', () => {
  const fixtures = 'docs/architecture/test/fixtures/imports';
  const consumer = `${fixtures}/consumer.ts`;
  const adapter = `${fixtures}/adapter.ts`;
  const program = repoProgram([consumer, `${fixtures}/worker.ts`, `${fixtures}/barrel.ts`]);

  it('lists the files that declare imported values, skipping type-only imports and exports', () => {
    expect(program.importedFiles(consumer).sort()).toEqual([adapter, `${fixtures}/toolkit.ts`]);
  });

  it('follows imports through local adapters and re-exports, stopping at boundaries', () => {
    expect(program.runtimeDependencies(consumer, new Set()).sort()).toEqual([
      adapter,
      `${fixtures}/schema.ts`,
      `${fixtures}/toolkit.ts`,
    ]);
    expect(program.runtimeDependencies(consumer, new Set([adapter]))).toEqual([
      `${fixtures}/toolkit.ts`,
    ]);
  });

  it('finds the file that declares an export, however it is exported', () => {
    expect(program.exportedFrom(`${fixtures}/worker.ts`, 'Sweep')).toBe(`${fixtures}/worker.ts`);
    expect(program.exportedFrom(`${fixtures}/barrel.ts`, 'Store')).toBe(`${fixtures}/schema.ts`);
    expect(program.exportedFrom(`${fixtures}/barrel.ts`, 'Missing')).toBeUndefined();
  });
});
