import { workspaceDependencies } from '../scan/workspace-dependencies';
import type { Family } from './family';
import type { ComputedModel } from './hand-written';
import { containerKinds, sourceOwners, workspaceOwnerKinds } from './ownership';

const kind = 'imports';
const importsKinds = new Set([...containerKinds, 'library']);

function derive(model: ComputedModel) {
  const owner = sourceOwners(model.elements());
  const dependencies = workspaceDependencies();
  const elements = new Map(
    [...dependencies.keys()].map((path) => [
      path,
      owner.require(path, 'workspace imports', workspaceOwnerKinds(path), true),
    ]),
  );
  return [...dependencies].flatMap(([path, targets]) =>
    [...targets].map((target) => ({
      source: elements.get(path)!,
      target: elements.get(target)!,
      kind,
      label: null,
    })),
  );
}

export const imports: Family = {
  name: 'imports',
  inputs: 'Workspace package.json and Cargo.toml files, and Source links in the model.',
  derive: (model) => ({ relationships: derive(model) }),
  includes: (relationship) =>
    relationship.kind === kind &&
    importsKinds.has(relationship.source.kind) &&
    importsKinds.has(relationship.target.kind),
};
