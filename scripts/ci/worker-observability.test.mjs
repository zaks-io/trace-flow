import { describe, expect, test } from 'bun:test';
import { TOML } from 'bun';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../', import.meta.url));
const configPattern = /^apps\/[^/]+\/wrangler\.(toml|jsonc?)$/;

const expectedWorkers = [
  'agent-consumer',
  'agent-ingest',
  'api',
  'mcp',
  'pipes-api',
  'proxy',
  'proxy-consumer',
  'web',
];

const configPaths = readdirSync(`${root}/apps`, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .flatMap(({ name: worker }) =>
    readdirSync(`${root}/apps/${worker}`)
      .map((file) => `apps/${worker}/${file}`)
      .filter((path) => configPattern.test(path)),
  )
  .sort();

function parseConfig(path) {
  const source = readFileSync(`${root}/${path}`, 'utf8');
  const parsed = path.endsWith('.toml')
    ? { config: TOML.parse(source) }
    : ts.parseConfigFileTextToJson(path, source);
  if (parsed.error) throw new Error(`Invalid Wrangler config: ${path}`);
  return parsed.config;
}

function isObservabilityEnabled(observability) {
  if (!observability || typeof observability !== 'object') return false;
  if (observability.enabled === true) return true;
  if (observability.logs?.enabled === true) return true;
  if (observability.traces?.enabled === true) return true;
  return false;
}

const workerConfigs = configPaths.map((path) => ({
  path,
  worker: path.split('/')[1],
  config: parseConfig(path),
}));

describe('Worker observability query-string redaction', () => {
  test('covers all eight runtime Workers', () => {
    const discovered = workerConfigs.map(({ worker }) => worker);
    for (const worker of expectedWorkers) {
      expect(discovered).toContain(worker);
    }
  });

  test('enables redact_query_string on top-level observability for every observability-enabled Worker', () => {
    for (const { worker, path, config } of workerConfigs) {
      if (expectedWorkers.includes(worker)) {
        expect(
          isObservabilityEnabled(config.observability),
          `${path} must have top-level observability enabled`,
        ).toBe(true);
      }
      if (isObservabilityEnabled(config.observability)) {
        expect(
          config.observability.redact_query_string,
          `${path} top-level observability must set redact_query_string = true`,
        ).toBe(true);
      }
    }
  });

  test('enables redact_query_string on every env observability block that overrides top-level observability', () => {
    for (const { path, config } of workerConfigs) {
      for (const [envName, envConfig] of Object.entries(config.env ?? {})) {
        if (!envConfig || typeof envConfig !== 'object') continue;
        // Wrangler treats `observability` as inheritable-as-a-whole: any env block that declares
        // `observability` replaces the top-level block completely, so it must also set
        // `redact_query_string = true`.
        const effective = envConfig.observability ?? config.observability;
        if (isObservabilityEnabled(effective)) {
          expect(
            effective.redact_query_string,
            `${path} [env.${envName}] effective observability must set redact_query_string = true`,
          ).toBe(true);
        }
      }
    }
  });
});
