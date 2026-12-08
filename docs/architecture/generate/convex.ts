import {
  anyTable,
  convexAccess,
  convexApiPath,
  convexComponentPackages,
  convexProgram,
} from '../scan/convex-access';
import type { Family } from './family';
import type { ComputedModel } from './hand-written';
import { sourceOwners } from './ownership';

const backendId = 'traceflow.convex';
const storeId = 'traceflow.convexDb';
const componentKinds = new Set(['component']);

function tableGroups(model: ComputedModel, metadata: 'tables' | 'components') {
  const groups = new Map<string, string>();
  for (const element of model.element(storeId).children()) {
    if (element.kind !== 'tables') continue;
    for (const name of [element.getMetadata(metadata) ?? []].flat()) {
      if (groups.has(name)) throw new Error(`Multiple Convex table groups list ${name}`);
      groups.set(name, element.id);
    }
  }
  return groups;
}

function derive(model: ComputedModel) {
  const program = convexProgram();
  const components = convexComponentPackages(program.sourceFile(convexApiPath));
  const owner = sourceOwners(model.element(backendId).children());
  const tables = tableGroups(model, 'tables');
  const schemaTables = new Set(tables.keys());
  const installed = tableGroups(model, 'components');
  const owned = new Map<string, string>();
  const accesses = new Map<string, Map<string, Set<string>>>();

  for (const path of program.paths) {
    const source = owner.find(path, 'Convex table access', componentKinds);
    if (source) owned.set(path, source);
    const {
      reads,
      writes,
      components: references,
    } = convexAccess(program.sourceFile(path), program.checker, schemaTables);
    const groups = new Map<string, Set<string>>();
    function record(target: string, access: string) {
      const modes = groups.get(target) ?? new Set<string>();
      modes.add(access);
      groups.set(target, modes);
    }
    for (const [access, names] of [
      ['reads', reads],
      ['writes', writes],
    ] as const) {
      for (const name of names) {
        const target = name === anyTable ? storeId : tables.get(name);
        if (!target) throw new Error(`No Convex table group lists ${name} (${path} ${access} it)`);
        record(target, access);
      }
    }
    for (const reference of references) {
      const packageName = components.get(reference);
      if (!packageName)
        throw new Error(`No installed Convex component named ${reference} (${path})`);
      const target = installed.get(packageName);
      if (!target)
        throw new Error(`No Convex table group lists component ${packageName} (${path})`);
      record(target, 'reads');
      record(target, 'writes');
    }
    if (groups.size) accesses.set(path, groups);
  }

  const boundaries = new Set(owned.keys());
  const reached = new Set<string>();
  const facts = new Map<string, Map<string, Set<string>>>();
  for (const [path, source] of owned) {
    const targets = facts.get(source) ?? new Map<string, Set<string>>();
    facts.set(source, targets);
    for (const file of [path, ...program.runtimeDependencies(path, boundaries)]) {
      const groups = accesses.get(file);
      if (!groups) continue;
      reached.add(file);
      for (const [target, modes] of groups) {
        const access = targets.get(target) ?? new Set<string>();
        for (const mode of modes) access.add(mode);
        targets.set(target, access);
      }
    }
  }
  const unowned = [...accesses.keys()].filter((path) => !reached.has(path));
  if (unowned.length) {
    throw new Error(
      `No Convex component owns or imports these files with table access:\n${unowned.join('\n')}`,
    );
  }

  return [...facts].flatMap(([source, targets]) =>
    [...targets].map(([target, access]) => ({
      source,
      target,
      kind: null,
      label: [...access].sort().join(' and '),
    })),
  );
}

export const convex: Family = {
  name: 'convex',
  inputs: 'Convex database and component access, Source links and table metadata in the model.',
  derive: (model) => ({ relationships: derive(model) }),
  includes: ({ source, target }) =>
    source.kind === 'component' &&
    source.parent?.id === backendId &&
    (target.id === storeId || (target.kind === 'tables' && target.parent?.id === storeId)),
  coversDescendants: true,
};
