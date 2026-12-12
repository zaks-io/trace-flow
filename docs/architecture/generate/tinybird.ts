import { tinybirdPipes } from '../scan/tinybird-pipes';
import type { Family } from './family';
import type { ComputedModel } from './hand-written';
import { sourceOwners } from './ownership';

const pipeKinds = new Set(['pipeSet']);
const storeId = 'traceflow.tinybird';

function datasourceGroups(model: ComputedModel) {
  const groups = new Map<string, string>();
  for (const element of model.element(storeId).children()) {
    if (element.kind !== 'tables') continue;
    for (const datasource of [element.getMetadata('tables') ?? []].flat()) {
      if (groups.has(datasource))
        throw new Error(`Multiple Tinybird table groups list ${datasource}`);
      groups.set(datasource, element.id);
    }
  }
  return groups;
}

function derive(model: ComputedModel) {
  const owner = sourceOwners(model.elements());
  const groups = datasourceGroups(model);
  const facts = new Map<string, { source: string; target: string; access: Set<string> }>();
  for (const { path, reads, writes } of tinybirdPipes()) {
    const source = owner.require(path, 'Tinybird pipe datasource access', pipeKinds);
    for (const [access, datasources] of [
      ['reads', reads],
      ['writes', writes],
    ] as const) {
      for (const datasource of datasources) {
        const target = groups.get(datasource);
        if (!target)
          throw new Error(`No Tinybird table group lists ${datasource} (${path} ${access} it)`);
        const key = `${source} -> ${target}`;
        const fact = facts.get(key) ?? { source, target, access: new Set<string>() };
        fact.access.add(access);
        facts.set(key, fact);
      }
    }
  }

  return [...facts.values()].map(({ source, target, access }) => ({
    source,
    target,
    kind: null,
    label: [...access].sort().join(' and '),
  }));
}

export const tinybird: Family = {
  name: 'tinybird',
  inputs: 'Tinybird pipes, datasource files, Source links and table metadata in the model.',
  derive: (model) => ({ relationships: derive(model) }),
  includes: ({ source, target }) => source.kind === 'pipeSet' && target.kind === 'tables',
};
