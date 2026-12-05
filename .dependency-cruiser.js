export const TEST_CODE =
  '(^|/)__tests__/|[.](test|spec)[.]tsx?$|(^|/)vitest[.]config[.]ts$|^fixtures/';

/**
 * Source rules, read with type-only imports included. `.dependency-cruiser.runtime.js` holds the
 * rules about what a bundle loads.
 * @type {import('dependency-cruiser').IConfiguration}
 */
export default {
  forbidden: [
    {
      name: 'no-runtime-cycle',
      comment:
        'Modules that import each other at runtime can read each other before initialization. Move the shared code into a module both import.',
      severity: 'error',
      from: {},
      to: { circular: true, viaOnly: { dependencyTypesNot: ['type-only'] } },
    },
    {
      name: 'no-type-cycle',
      comment:
        'Type-only cycles are harmless at runtime but tangle modules together. Move the shared type into a module both import. The known-violations file lists the cycles that predate this rule; after fixing one, remove it with `bunx depcruise apps packages --baseline`.',
      severity: 'error',
      from: {},
      to: { circular: true, via: { dependencyTypes: ['type-only'] } },
    },
    {
      name: 'no-cross-app-imports',
      comment: 'Apps deploy independently. Share code through a package in packages/.',
      severity: 'error',
      from: { path: '^apps/([^/]+)/' },
      to: { path: '^apps/([^/]+)/', pathNot: '^apps/$1/' },
    },
    {
      name: 'no-package-to-app-imports',
      comment: 'Packages are shared by apps, so they must not depend on one.',
      severity: 'error',
      from: { path: '^packages/' },
      to: { path: '^apps/' },
    },
    {
      name: 'no-production-to-test-imports',
      comment: 'Test helpers and fixtures must not ship in production bundles.',
      severity: 'error',
      from: { pathNot: TEST_CODE },
      to: { path: TEST_CODE },
    },
    {
      name: 'web-lib-not-to-ui',
      comment:
        'Web lib/ holds logic that UI builds on, so it must not import components or routes.',
      severity: 'error',
      from: { path: '^apps/web/src/lib/' },
      to: { path: '^apps/web/src/(app|components)/' },
    },
    {
      name: 'not-to-unresolvable',
      comment: 'Every other rule skips an import dependency-cruiser cannot resolve.',
      severity: 'error',
      from: {},
      // Web generates these at build time.
      to: { couldNotResolve: true, pathNot: '^@/generated/(agent-skills|docs-content)$' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)(node_modules|dist|[.]wrangler|[.]next|[.]open-next)/' },
    tsPreCompilationDeps: true,
    // Web is the only workspace with a path alias (`@/*`), and dependency-cruiser reads one tsconfig.
    tsConfig: { fileName: 'apps/web/tsconfig.json' },
    builtInModules: { add: ['cloudflare:test', 'cloudflare:workers'] },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default', 'types'],
      mainFields: ['module', 'main', 'types', 'typings'],
    },
    // A fixed cycle must leave the baseline, or the same cycle could return unnoticed.
    baseline: { mode: 'shrink-only', staleEntriesSeverity: 'error' },
  },
};
