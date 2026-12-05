import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseJsonc, printParseErrorCode, type ParseError } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import { repoRoot, workspaceDirectories } from './source-scan';

interface DurableObjectSection {
  durable_objects?: { bindings?: { class_name: string }[] };
}

interface WranglerConfig extends DurableObjectSection {
  env?: Record<string, DurableObjectSection>;
}

const configNames = ['wrangler.toml', 'wrangler.jsonc', 'wrangler.json'];

function readConfig(file: string): WranglerConfig {
  const text = readFileSync(file, 'utf8');
  if (file.endsWith('.toml')) return parseToml(text) as WranglerConfig;
  const errors: ParseError[] = [];
  const config = parseJsonc(text, errors, { allowTrailingComma: true }) as WranglerConfig;
  if (errors.length > 0) {
    throw new Error(
      `${file}: ${errors.map((error) => printParseErrorCode(error.error)).join(', ')}`,
    );
  }
  return config;
}

/** The Durable Object classes that the apps' Wrangler configs bind, in any environment. */
export function durableObjectClasses(): string[] {
  const names = workspaceDirectories()
    .flatMap((dir) => configNames.map((name) => join(repoRoot, dir, name)))
    .filter((file) => existsSync(file))
    .map(readConfig)
    .flatMap((config) => [config, ...Object.values(config.env ?? {})])
    .flatMap((section) => section.durable_objects?.bindings ?? [])
    .map((binding) => binding.class_name);
  return [...new Set(names)].sort();
}
