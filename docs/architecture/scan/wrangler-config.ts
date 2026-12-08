import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseJsonc, printParseErrorCode, type ParseError } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import { repoRoot, workspaceDirectories } from './source-scan';

export interface QueueConsumer {
  queue: string;
  dead_letter_queue?: string;
  max_batch_size?: number;
  max_batch_timeout?: number;
  max_concurrency?: number;
}

interface WorkerSection {
  name?: string;
  services?: { binding: string; service: string; entrypoint?: string }[];
  r2_buckets?: { bucket_name: string }[];
  kv_namespaces?: { binding: string; id?: string }[];
  queues?: {
    producers?: { queue: string }[];
    consumers?: QueueConsumer[];
  };
  ratelimits?: { name: string; simple: { limit: number; period: number } }[];
  main?: string;
  durable_objects?: { bindings?: { class_name: string; script_name?: string }[] };
}

interface WranglerConfig extends WorkerSection {
  env?: Record<string, WorkerSection>;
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

/** A Durable Object class that a Worker binds, with the Worker entry point that exports it. */
export interface DurableObjectBinding {
  className: string;
  entry: string;
}

/** The Durable Object classes that the apps' Wrangler configs bind, in any environment. */
export function durableObjectBindings(): DurableObjectBinding[] {
  const bindings = workspaceDirectories().flatMap((dir) =>
    configNames
      .filter((name) => existsSync(join(repoRoot, dir, name)))
      .flatMap((name) => {
        const config = readConfig(join(repoRoot, dir, name));
        return [config, ...Object.values(config.env ?? {})].flatMap((section) =>
          (section.durable_objects?.bindings ?? []).map((binding) => {
            // A binding to another Worker's class says nothing about which file exports it.
            if (binding.script_name) {
              throw new Error(
                `${dir}/${name}: resolve ${binding.class_name} in ${binding.script_name}`,
              );
            }
            const main = section.main ?? config.main;
            if (!main) throw new Error(`${dir}/${name} binds ${binding.class_name} without a main`);
            return { className: binding.class_name, entry: join(dir, main) };
          }),
        );
      }),
  );
  return [
    ...new Map(
      bindings.map((binding) => [`${binding.entry}#${binding.className}`, binding]),
    ).values(),
  ];
}

export type WorkerEnvironment = 'development' | 'preview' | 'production';

export function runtimeWorkerConfigs(environment: WorkerEnvironment) {
  return workspaceDirectories().flatMap((directory) => {
    const name = configNames.find((file) => existsSync(join(repoRoot, directory, file)));
    if (!name) return [];
    const config = readConfig(join(repoRoot, directory, name));
    const section =
      config.env?.[environment] ?? (environment === 'development' ? config : undefined);
    if (!section?.name) throw new Error(`Missing ${environment} Worker in ${directory}/${name}`);
    return [{ directory, name: section.name, section }];
  });
}
