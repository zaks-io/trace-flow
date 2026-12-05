import { describe, expect, it } from 'vitest';
import { createdTables, importedDeclarations } from './source-scan';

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
});

describe('importedDeclarations', () => {
  it('finds the file that declares an import renamed through a re-export, skipping type imports', () => {
    const fixtures = 'docs/architecture/test/fixtures/imports';
    const consumer = `${fixtures}/consumer.ts`;

    expect(importedDeclarations([consumer]).get(consumer)).toEqual([`${fixtures}/schema.ts`]);
  });
});
