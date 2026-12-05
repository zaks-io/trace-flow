import sourceConfig, { TEST_CODE } from './.dependency-cruiser.js';

const WORKER_ENTRY = '^apps/[^/]+/src/index[.]ts$';

/**
 * Rules about runtime cycles and what a bundle loads. They read the graph without type-only
 * imports, which load nothing at runtime.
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
      to: { circular: true },
    },
    {
      name: 'pipes-api-no-body-crypto',
      comment:
        'ADR 0020: the Pipes API holds no body credentials, so it must not load body encryption or delivery envelope code. Import narrow @trace-flow/utils subpaths, not the package root.',
      severity: 'error',
      from: { path: '^apps/pipes-api/src/index[.]ts$' },
      to: {
        path: '^packages/utils/src/(crypto|trace-delivery|agent-delivery)[.]ts$',
        reachable: true,
      },
    },
    {
      name: 'raw-api-no-tinybird',
      comment: 'ADR 0020: the Raw API must not contain Tinybird Pipe forwarding.',
      severity: 'error',
      from: { path: '^apps/api/src/index[.]ts$' },
      to: { path: '^packages/tinybird-client/', reachable: true },
    },
    {
      name: 'workers-no-convex-code',
      comment:
        'ADR 0020: Workers reach Convex over HTTP. Convex code holds the Tinybird admin token and must not load in a Worker.',
      severity: 'error',
      from: { path: WORKER_ENTRY },
      to: { path: '^packages/convex/', reachable: true },
    },
    {
      name: 'web-convex-generated-only',
      comment:
        'Web loads Convex only through its generated API. apiKeyPermissions.ts holds the permission validators both sides share.',
      severity: 'error',
      from: { path: '^apps/web/', pathNot: TEST_CODE },
      to: {
        path: '^packages/convex/',
        pathNot: '^packages/convex/(_generated/|apiKeyPermissions[.]ts$)',
        reachable: true,
      },
    },
  ],
  options: { ...sourceConfig.options, tsPreCompilationDeps: false },
};
