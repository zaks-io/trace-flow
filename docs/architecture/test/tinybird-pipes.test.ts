import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { pipeDatasources } from '../scan/tinybird-pipes';

describe('Tinybird pipe datasource access', () => {
  const pipe = readFileSync(new URL('fixtures/tinybird-access.pipe', import.meta.url), 'utf8');
  const datasources = new Set(['events', 'accounts', 'rollup', 'snapshot', 'ignored']);

  it('reads from SQL nodes and records both kinds of write targets', () => {
    expect(pipeDatasources('fixtures/tinybird-access.pipe', pipe, datasources)).toEqual({
      path: 'fixtures/tinybird-access.pipe',
      reads: new Set(['events', 'accounts', 'rollup']),
      writes: new Set(['rollup', 'snapshot']),
    });
  });

  it.each([
    ['MATERIALIZED', 'DATASOURCE rollup', 'DATASOURCE'],
    ['COPY', 'TARGET_DATASOURCE snapshot', 'TARGET_DATASOURCE'],
  ])('rejects a %s node without its own target', (type, directive, field) => {
    expect(() =>
      pipeDatasources('fixtures/tinybird-access.pipe', pipe.replace(directive, ''), datasources),
    ).toThrow(new RegExp(`fixtures/tinybird-access.pipe: ${type} node .+ is missing ${field}`));
  });
});
