import { resolveBindingUse, workerBindingAccess } from '../scan/worker-binding-access';
import { workerProgram } from '../scan/worker-program';
import { productionWorkerBindings, type WorkerBinding } from '../scan/wrangler-config';
import type { Family, Relationship, RelationshipChoice } from './family';
import type { ComputedModel } from './hand-written';
import { sourceOwners } from './ownership';

type Element = ReturnType<ComputedModel['element']>;
const workerKinds = new Set(['worker', 'webapp']);
const bindingSourceKinds = new Set(['component', 'durableObject']);
const bindingTargetKinds = new Set(['bucket', 'keyValue', 'queue', 'durableObject', 'rateLimiter']);

function workerOwner(element: Element) {
  for (let parent = element.parent; parent; parent = parent.parent) {
    if (workerKinds.has(parent.kind)) return parent;
  }
  return undefined;
}

const datasets = (element: Element) => [element.getMetadata('datasets') ?? []].flat();

function unique(matches: Element[], description: string): Element {
  if (matches.length !== 1)
    throw new Error(`Expected one model element for ${description}, found ${matches.length}`);
  return matches[0]!;
}

function bindingTarget(
  binding: WorkerBinding,
  worker: Element,
  elements: Element[],
  deployed: (title: string, kinds: ReadonlySet<string>) => Element,
) {
  switch (binding.kind) {
    case 'queue':
    case 'bucket':
      return deployed(binding.target, new Set([binding.kind]));
    case 'service': {
      const service = deployed(binding.target, workerKinds);
      if (!binding.entrypoint) return service;
      return unique(
        elements.filter(
          (element) =>
            element.kind === 'component' &&
            workerOwner(element)?.id === service.id &&
            element.title === `${binding.entrypoint} entrypoint`,
        ),
        `${service.title} entrypoint ${binding.entrypoint}`,
      );
    }
    case 'analytics':
      return unique(
        elements.filter((element) => datasets(element).includes(binding.target)),
        `Analytics Engine dataset ${binding.target}`,
      );
    case 'rateLimiter':
    case 'keyValue':
    case 'durableObject':
      return unique(
        elements.filter(
          (element) =>
            element.kind === binding.kind &&
            element.title === binding.target &&
            (binding.kind !== 'rateLimiter' || workerOwner(element)?.id === worker.id),
        ),
        `${worker.title} binding ${binding.name} (${binding.target})`,
      );
  }
}

function derive(model: ComputedModel) {
  const elements = [...model.elements()];
  const production = [...model.deployment.instances()].filter((instance) =>
    instance.id.startsWith('production.cloudflare.'),
  );
  const deployed = (title: string, kinds: ReadonlySet<string>) =>
    unique(
      production
        .filter((instance) => instance.title === title && kinds.has(instance.element.kind))
        .map((instance) => instance.element),
      `production instance titled ${title}`,
    );

  const relationships = new Map<
    string,
    { pair: Omit<Relationship, 'label'>; labels: Set<string> }
  >();
  const choices: RelationshipChoice[] = [];
  for (const { directory, name, bindings } of productionWorkerBindings()) {
    const worker = deployed(name, workerKinds);
    const owner = sourceOwners(
      elements.filter((element) => workerOwner(element)?.id === worker.id),
    );
    const targets = new Map(
      bindings.map((binding) => [binding, bindingTarget(binding, worker, elements, deployed).id]),
    );
    const program = workerProgram(directory);
    const sources = new Map(program.paths.map((path) => [path, program.sourceFile(path)]));
    const accesses = workerBindingAccess(sources, program.checker, bindings);
    const owned = new Map<string, string[]>();
    for (const path of program.paths) {
      const claimants = owner.claimants(path, bindingSourceKinds);
      if (claimants.length) owned.set(path, claimants);
    }

    const boundaries = new Set(owned.keys());
    const reached = new Map<string, Set<string[]>>();
    const namesByComponent = new Map<string, Set<string>>();
    for (const [path, claimants] of owned) {
      for (const file of [path, ...program.runtimeDependencies(path, boundaries)]) {
        const access = accesses.get(file);
        if (!access) continue;
        const routes = reached.get(file) ?? new Set<string[]>();
        routes.add(claimants);
        reached.set(file, routes);
        for (const claimant of claimants) {
          const names = namesByComponent.get(claimant) ?? new Set<string>();
          for (const binding of access.names) names.add(binding);
          namesByComponent.set(claimant, names);
        }
      }
    }

    for (const [path, { uses }] of accesses) {
      if (!uses.length) continue;
      const routes = [...(reached.get(path) ?? [])];
      if (!routes.length)
        throw new Error(
          `No ${worker.title} component owns or imports ${path} (Worker binding use)`,
        );
      const individual = new Set(routes.filter((sources) => sources.length === 1).flat());
      const shared = new Set(routes.filter((sources) => sources.length > 1).flat());

      for (const use of uses) {
        const ordinary = new Set<WorkerBinding>();
        for (const source of individual) {
          for (const { binding, kind, label } of resolveBindingUse(
            use,
            namesByComponent.get(source)!,
          )) {
            ordinary.add(binding);
            const target = targets.get(binding)!;
            const key = JSON.stringify([source, kind, target]);
            const relationship = relationships.get(key) ?? {
              pair: { source, kind, target },
              labels: new Set(),
            };
            relationship.labels.add(label);
            relationships.set(key, relationship);
          }
        }
        if (!shared.size) continue;
        const names = new Set([...shared].flatMap((source) => [...namesByComponent.get(source)!]));
        for (const { binding, kind } of resolveBindingUse(use, names)) {
          if (ordinary.has(binding)) continue;
          choices.push({
            sources: [...shared].sort(),
            kind,
            target: targets.get(binding)!,
            context: `${use.location}: shared Worker binding ${binding.name}`,
          });
        }
      }
    }
  }
  return {
    relationships: [...relationships.values()].map(({ pair, labels }) => ({
      ...pair,
      label: [...labels].sort().join(' and '),
    })),
    choices,
  };
}

export const workerBindings: Family = {
  name: 'worker-bindings',
  inputs:
    'Production Wrangler bindings, Worker and workspace source, and Source links in the model.',
  derive,
  includes: ({ source, target, kind }) => {
    if (!bindingSourceKinds.has(source.kind)) return false;
    const worker = workerOwner(source);
    if (!worker) return false;
    if (bindingTargetKinds.has(target.kind) || datasets(target).length) return true;
    const destination = workerKinds.has(target.kind) ? target : workerOwner(target);
    return (
      !!destination &&
      destination.id !== worker.id &&
      (kind === 'rpc' || target.title.endsWith(' entrypoint'))
    );
  },
};
