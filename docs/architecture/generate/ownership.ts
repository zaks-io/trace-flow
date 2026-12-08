export const containerKinds = new Set(['worker', 'webapp', 'backend', 'localApp']);
const packageKinds = new Set(['library', 'backend']);

export function workspaceOwnerKinds(directory: string): ReadonlySet<string> {
  return directory.startsWith('apps/') ? containerKinds : packageKinds;
}

const sourceLink = /^https:\/\/github\.com\/zaks-io\/trace-flow\/(?:tree|blob)\/main\/([^?#]+)/;

export function repoPath(url: string): string | undefined {
  const path = sourceLink.exec(url)?.[1];
  return path && decodeURIComponent(path).replace(/\/$/, '');
}

interface SourceOwner {
  id: string;
  kind: string;
  links: ReadonlyArray<{ url: string; title?: string | null }>;
}

export function sourcePaths(element: SourceOwner): string[] {
  return element.links.flatMap(({ title, url }) => {
    const path = title === 'Source' && repoPath(url);
    return path ? [path] : [];
  });
}

export function sourceOwners(elements: Iterable<SourceOwner>) {
  const owners = [...elements].flatMap((element) =>
    sourcePaths(element).map((path) => ({ element, path })),
  );

  function claimants(path: string, kinds: ReadonlySet<string>, exact = false) {
    const matches = owners.filter(
      (owner) =>
        kinds.has(owner.element.kind) &&
        (path === owner.path || (!exact && path.startsWith(`${owner.path}/`))),
    );
    const longest = Math.max(...matches.map((owner) => owner.path.length));
    return [
      ...new Set(
        matches.filter((owner) => owner.path.length === longest).map((owner) => owner.element.id),
      ),
    ].sort();
  }

  function find(path: string, fact: string, kinds: ReadonlySet<string>, exact = false) {
    const ids = claimants(path, kinds, exact);
    if (ids.length > 1)
      throw new Error(`Multiple Source owners for ${path} (${fact}): ${ids.join(', ')}`);
    return ids[0];
  }

  return {
    claimants,
    find,
    require(path: string, fact: string, kinds: ReadonlySet<string>, exact = false): string {
      const owner = find(path, fact, kinds, exact);
      if (!owner) throw new Error(`No Source owner for ${path} (${fact})`);
      return owner;
    },
  };
}
