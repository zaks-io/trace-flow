import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { workspaceDependencies } from '../scan/workspace-dependencies';

describe('workspace dependencies', () => {
  const fixture = fileURLToPath(new URL('fixtures/workspace-dependencies', import.meta.url));
  const dependencies = workspaceDependencies(fixture);

  it('uses package names from runtime, development and peer dependencies', () => {
    expect(dependencies.get('apps/web')).toEqual(
      new Set(['packages/core', 'packages/testing', 'packages/peer']),
    );
  });

  it('resolves direct and inherited Cargo paths relative to their declaring manifests', () => {
    expect(dependencies.get('apps/desktop')).toEqual(
      new Set(['packages/core', 'packages/testing', 'packages/peer']),
    );
    expect(dependencies.get('packages/core')).toEqual(new Set());
  });
});
