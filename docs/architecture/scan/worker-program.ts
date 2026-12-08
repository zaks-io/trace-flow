import { globSync } from 'node:fs';
import { repoProgram } from './repo-program';
import { repoRoot } from './source-scan';

const sourcePattern = /\.[cm]?[jt]sx?$/;
const excluded = /(?:^|\/)(?:__tests__|node_modules)\/|\.(?:test|spec|d)\.[cm]?[jt]sx?$/;
const isSource = (path: string) => sourcePattern.test(path) && !excluded.test(path);

export function workerProgram(directory: string) {
  const entries = globSync(`${directory}/src/**/*`, { cwd: repoRoot }).filter(isSource).sort();
  const program = repoProgram(entries, `${directory}/tsconfig.json`);
  const paths = new Set(entries);
  const boundaries = new Set<string>();
  for (const entry of entries) {
    for (const dependency of program.runtimeDependencies(entry, boundaries)) {
      if (isSource(dependency)) paths.add(dependency);
    }
  }
  return { ...program, paths: [...paths].sort() };
}
