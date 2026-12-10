import { describe, expect, test } from 'bun:test';
import { Glob, YAML } from 'bun';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

function workflow(name) {
  return YAML.parse(
    readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'),
  );
}

const claude = workflow('claude');
const ci = workflow('ci');
const preview = workflow('preview');
const deploy = workflow('deploy');
const desktopRelease = workflow('desktop-release');
const cliRelease = workflow('cli-release');
const setup = YAML.parse(
  readFileSync(new URL('../../.github/actions/setup/action.yml', import.meta.url), 'utf8'),
);

function setupSteps(job) {
  return job.steps.flatMap((step) =>
    step.uses === './.github/actions/setup' ? setup.runs.steps : [step],
  );
}

describe('direct Convex Analyst delivery', () => {
  test('workflows have no Analyst execution job, filter, URL, or credential', () => {
    for (const delivery of [ci, preview, deploy]) {
      expect(Object.keys(delivery.jobs).some((name) => /analyst/i.test(name))).toBe(false);
      expect(Object.keys(delivery.env ?? {}).some((name) => /analyst/i.test(name))).toBe(false);
      for (const job of Object.values(delivery.jobs)) {
        expect((job.needs ?? []).some((name) => /analyst/i.test(name))).toBe(false);
        for (const step of job.steps ?? []) {
          expect(Object.keys(step.env ?? {}).some((name) => /analyst/i.test(name))).toBe(false);
        }
      }
    }
    expect(Object.keys(ci.jobs.changes.outputs).some((name) => /analyst/i.test(name))).toBe(false);
    const filters = YAML.parse(
      ci.jobs.changes.steps.find((step) => step.id === 'filter').with.filters,
    );
    expect(Object.keys(filters).some((name) => /analyst/i.test(name))).toBe(false);
  });

  test('no workflow step references retired Analyst backup buckets', () => {
    const directory = new URL('../../.github/workflows/', import.meta.url).pathname;
    const paths = [...new Glob('*.{yml,yaml}').scanSync({ cwd: directory, absolute: true })];
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) {
      const delivery = YAML.parse(readFileSync(path, 'utf8'));
      for (const job of Object.values(delivery.jobs)) {
        for (const step of job.steps ?? []) {
          expect(JSON.stringify(step)).not.toContain('trace-flow-analyst-sandbox-backups-');
        }
      }
    }
  });
});

const authorize = new Function(
  'github',
  'context',
  'core',
  `return (async () => { ${claude.jobs.authorize.steps[0].with.script} })()`,
);

const resolvePreview = new Function(
  'github',
  'context',
  'core',
  'process',
  `return (async () => { ${preview.jobs.prepare.steps[0].with.script} })()`,
);

async function checkCaller(permission, actor = 'contributor', eventName = 'issues', pull = {}) {
  const outputs = {};
  const run = authorize(
    {
      rest: {
        pulls: {
          get: async ({ pull_number }) => {
            expect(pull_number).toBe(123);
            if (pull.error) throw { status: pull.error };
            return { data: { head: { repo: pull.repo } } };
          },
        },
        repos: {
          getCollaboratorPermissionLevel: async ({ username }) => {
            expect(username).toBe(actor);
            if (typeof permission === 'number') throw { status: permission };
            return { data: { permission } };
          },
        },
      },
    },
    {
      actor,
      eventName,
      repo: { owner: 'zaks-io', repo: 'trace-flow' },
      payload: {
        sender: { type: actor.endsWith('[bot]') ? 'Bot' : 'User' },
        ...pull.payload,
      },
    },
    { setOutput: (key, value) => (outputs[key] = value), notice: () => {} },
  );
  return { outputs, run };
}

describe('automation caller authorization', () => {
  const pullEvents = [
    ['issue_comment', { issue: { number: 123, pull_request: {} } }],
    ['pull_request_review', { pull_request: { number: 123 } }],
    ['pull_request_review_comment', { pull_request: { number: 123 } }],
  ];

  test.each(pullEvents)('%s refuses forks even for trusted callers', async (event, payload) => {
    for (const actor of ['maintainer', 'useotto[bot]']) {
      for (const repo of [{ full_name: 'contributor/trace-flow' }, null]) {
        const { outputs, run } = await checkCaller('admin', actor, event, { payload, repo });
        await run;
        expect(outputs.allowed).toBe('false');
      }
    }
  });

  test.each(pullEvents)('%s retains same-repo authorization', async (event, payload) => {
    for (const permission of ['admin', 'write', 'read']) {
      const { outputs, run } = await checkCaller(permission, 'maintainer', event, {
        payload,
        repo: { full_name: 'zaks-io/trace-flow' },
      });
      await run;
      expect(outputs.allowed).toBe(String(permission !== 'read'));
    }
  });

  test.each([404, 403, 500])('PR lookup failure %s fails closed', async (error) => {
    const { outputs, run } = await checkCaller('admin', 'maintainer', 'issue_comment', {
      payload: pullEvents[0][1],
      error,
    });
    await expect(run).rejects.toEqual({ status: error });
    expect(outputs.allowed).toBe('false');
  });

  test.each(['admin', 'write', 'read', 'none', 404])('permission %s', async (permission) => {
    const { outputs, run } = await checkCaller(permission);
    await run;
    expect(outputs.allowed).toBe(String(permission === 'admin' || permission === 'write'));
  });

  test.each([403, 500])('lookup failure %s fails closed', async (status) => {
    const { outputs, run } = await checkCaller(status);
    await expect(run).rejects.toEqual({ status });
    expect(outputs.allowed).toBe('false');
  });

  test.each([
    ['useotto[bot]', 'issues', true],
    ['useotto-dev[bot]', 'issues', false],
    ['useotto-dev[bot]', 'issue_comment', true],
    ['untrusted[bot]', 'issue_comment', false],
  ])('%s on %s', async (actor, event, allowed) => {
    const { outputs, run } = await checkCaller(404, actor, event);
    await run;
    expect(outputs.allowed).toBe(String(allowed));
  });

  test('every privileged reusable workflow depends on authorization', () => {
    for (const job of Object.values(claude.jobs)) {
      if (!job.uses) continue;
      expect(job.needs).toContain('authorize');
      expect(job.if).toContain("needs.authorize.outputs.allowed == 'true'");
    }
  });
});

describe('preview credential boundary', () => {
  const sha = 'a'.repeat(40);
  const repository = 'zaks-io/trace-flow';

  test('accepts owner dispatches on main and serializes the single slot', () => {
    expect(Object.keys(preview.on)).toEqual(['workflow_dispatch']);
    expect(preview.on.workflow_dispatch.inputs.commit_sha.required).toBe(false);
    expect(preview.jobs.preview.concurrency).toEqual({
      group: 'trace-flow-preview',
      'cancel-in-progress': false,
    });
    const ownerGate = new Function('github', `return (${preview.jobs.prepare.if});`);
    const event = { actor: 'isuttell', triggering_actor: 'isuttell', ref: 'refs/heads/main' };
    expect(ownerGate(event)).toBe(true);
    expect(ownerGate({ ...event, actor: 'maintainer' })).toBe(false);
    expect(ownerGate({ ...event, triggering_actor: 'maintainer' })).toBe(false);
    expect(ownerGate({ ...event, ref: 'refs/heads/feature' })).toBe(false);
  });

  async function resolveRequest(pull, reviewedSha) {
    const outputs = {};
    const failures = [];
    await resolvePreview(
      {
        rest: {
          pulls: {
            get: async ({ pull_number }) => {
              expect(pull_number).toBe(123);
              return { data: pull };
            },
          },
        },
      },
      { repo: { owner: 'zaks-io', repo: 'trace-flow' } },
      {
        setFailed: (message) => failures.push(message),
        setOutput: (key, value) => (outputs[key] = value),
      },
      { env: { PR_NUMBER: '123', REVIEWED_SHA: reviewedSha } },
    );
    return { outputs, failures };
  }

  const open = {
    state: 'open',
    base: { ref: 'main' },
    head: { sha, repo: { full_name: repository } },
  };

  test('deploys exactly the reviewed head from an open same-repository pull request', async () => {
    expect(await resolveRequest(open, sha)).toEqual({ outputs: { head_sha: sha }, failures: [] });
    expect(await resolveRequest({ ...open, base: { ref: 'feature' } }, '')).toEqual({
      outputs: { head_sha: sha },
      failures: [],
    });
    for (const [pr, commit] of [
      [open, 'a'.repeat(7)],
      [open, 'b'.repeat(40)],
      [{ ...open, state: 'closed' }, sha],
      [{ ...open, head: { ...open.head, repo: { full_name: 'contributor/fork' } } }, sha],
    ]) {
      const result = await resolveRequest(pr, commit);
      expect(result.outputs).toEqual({});
      expect(result.failures).toHaveLength(1);
    }
  });

  test('runs trusted deployment policy against one credential-free checkout', () => {
    const job = preview.jobs.preview;
    expect(job.needs).toEqual(['prepare']);
    expect(job.environment).toBe('Preview');
    const checkouts = job.steps.filter(({ uses }) => uses?.startsWith('actions/checkout@'));
    expect(checkouts.map(({ with: options }) => options.ref)).toEqual([
      '${{ github.workflow_sha }}',
      '${{ needs.prepare.outputs.head_sha }}',
    ]);
    expect(checkouts.every((step) => step.with['persist-credentials'] === false)).toBe(true);
    expect(job.steps.indexOf(checkouts[0])).toBeLessThan(
      job.steps.findIndex(({ name }) => name === 'Save Preview deployment policy'),
    );
    expect(job.steps.indexOf(checkouts[1])).toBeGreaterThan(
      job.steps.findIndex(({ name }) => name === 'Save Preview deployment policy'),
    );
    expect(preview.jobs.comment.needs).toEqual(['prepare', 'preview']);
    expect(
      preview.jobs.comment.steps.some(({ uses }) => uses?.startsWith('actions/checkout@')),
    ).toBe(false);
  });

  test('validates Preview targets and bundles before publishing dependencies and Workers', () => {
    const steps = preview.jobs.preview.steps.map(({ name }) => name);
    const ordering = [
      'Verify Preview source and bindings',
      'Verify Preview targets',
      'Build Web Preview',
      'Build Preview Worker bundles',
      'Deploy Tinybird Preview schema',
      'Configure Preview R2 retention',
      'Deploy Convex Preview',
      'Deploy Preview Workers',
      'Verify Preview endpoints',
    ].map((name) => steps.indexOf(name));
    expect(ordering[0]).toBeGreaterThan(0);
    expect(ordering).toEqual([...new Set(ordering)].sort((a, b) => a - b));

    const sensitiveSteps = preview.jobs.preview.steps.flatMap(({ env }) =>
      Object.values(env ?? {}),
    );
    for (const value of sensitiveSteps.filter((value) => String(value).includes('secrets.'))) {
      expect(value).toMatch(/^\$\{\{ secrets\.PREVIEW_[A-Z0-9_]+ \}\}$/);
    }
    const deploySteps = preview.jobs.preview.steps.filter(({ name }) =>
      ['Deploy Convex Preview', 'Deploy Preview Workers'].includes(name),
    );
    for (const name of [
      'AUTH0_CLIENT_SECRET',
      'BODY_ACCESS_JWT_SECRET',
      'PIPES_API_SHARED_SECRET',
      'USAGE_SYNC_SECRET',
      'AGENT_INGEST_SHARED_SECRET',
      'MCP_BACKEND_SHARED_SECRET',
    ]) {
      expect(deploySteps[0].env[name]).toBe(`\${{ secrets.PREVIEW_${name} }}`);
      expect(deploySteps[1].env[name]).toBe(deploySteps[0].env[name]);
    }
    const buildWebPreview = preview.jobs.preview.steps.find(
      ({ name }) => name === 'Build Web Preview',
    );
    expect(buildWebPreview.env).not.toHaveProperty('BODY_ACCESS_JWT_SECRET');
    expect(Object.values(buildWebPreview.env ?? {})).not.toContain(
      '${{ secrets.PREVIEW_BODY_ACCESS_JWT_SECRET }}',
    );
  });

  test('protects the Proxy token helper with its native Node tests in CI', () => {
    const filters = YAML.parse(
      ci.jobs.changes.steps.find((step) => step.id === 'filter').with.filters,
    );
    expect(filters.workflows).toContain('scripts/ci/configure-proxy-tinybird-token*');
    const steps = setupSteps(ci.jobs.actionlint);
    const testIndex = steps.findIndex((step) => step.name === 'Test workflow helpers');
    expect(steps[testIndex].run).toContain(
      'node --test scripts/ci/configure-proxy-tinybird-token.test.mjs',
    );
    expect(
      steps
        .slice(0, testIndex)
        .some(
          (step) =>
            step.uses?.startsWith('actions/setup-node@') && step.with?.['node-version'] === 24,
        ),
    ).toBe(true);
  });
});

describe('credentialed CI checks', () => {
  test('runs destructive guard and resource verification tests for Tinybird changes', () => {
    const filters = YAML.parse(
      ci.jobs.changes.steps.find((step) => step.id === 'filter').with.filters,
    );
    for (const path of [
      'scripts/ci/tinybird-destructive-diff.mjs',
      'scripts/ci/tinybird-retired-resources.json',
      'scripts/ci/verify-tinybird-resources.mjs',
      'datasources/agent_message_fact_versions.datasource',
      'pipes/agent_usage_summary.pipe',
    ]) {
      expect(matchesFilter(filters, 'workflows', path)).toBe(true);
    }
    const helpers = ci.jobs.actionlint.steps.find((step) => step.name === 'Test workflow helpers');
    expect(helpers.run).toContain('scripts/ci/tinybird-destructive-diff.test.mjs');
    expect(helpers.run).toContain('scripts/ci/verify-tinybird-resources.test.mjs');
  });

  test('validates exact token scopes during the offline PR schema check', () => {
    const check = ci.jobs['tinybird-schema-check'].steps.find(
      (step) => step.name === 'Build and test against Tinybird Local',
    );
    expect(check.run).toContain(
      'node scripts/ci/configure-agent-tinybird-tokens-datafiles.mjs --validate-datafiles .',
    );
  });

  test('Tinybird fixtures have their runtimes and workspace dependencies', () => {
    const steps = setupSteps(ci.jobs['tinybird-schema-check']);
    const fixture = steps.findIndex(
      (step) => step.name === 'Build and test against Tinybird Local',
    );
    const prerequisites = steps.slice(0, fixture);
    expect(fixture).toBeGreaterThan(0);
    expect(prerequisites.some((step) => step.uses?.startsWith('oven-sh/setup-bun@'))).toBe(true);
    expect(
      prerequisites.some(
        (step) => step.uses?.startsWith('actions/setup-node@') && step.with['node-version'] === 24,
      ),
    ).toBe(true);
    const install = prerequisites.findIndex((step) => step.run === 'bun install --frozen-lockfile');
    const bun = prerequisites.findIndex((step) => step.uses?.startsWith('oven-sh/setup-bun@'));
    expect(install).toBeGreaterThan(bun);
  });

  test('Tinybird checks run when Copy SQL or its fixtures change independently', () => {
    const filters = YAML.parse(
      ci.jobs.changes.steps.find((step) => step.id === 'filter').with.filters,
    );
    for (const path of [
      'copies/repair_agent_usage_daily_snapshots.pipe',
      'fixtures/agent_message_fact_versions.ndjson',
      'scripts/ci/tinybird-local-fixture-tests.py',
      'scripts/ci/tinybird-destructive-diff.mjs',
    ]) {
      expect(filters.tinybird.some((pattern) => new Glob(pattern).match(path))).toBe(true);
    }
  });

  const cloudCheck = workflow('ci').jobs['tinybird-schema-check'].steps.find(
    (step) => step.name === 'Tinybird deploy --check (trace_flow_prod)',
  ).if;

  test.each([
    ['pull_request', 'zaks-io/trace-flow', 'maintainer', 'maintainer', true],
    ['pull_request', 'contributor/trace-flow', 'contributor', 'maintainer', false],
    ['pull_request', 'zaks-io/trace-flow', 'dependabot[bot]', 'maintainer', false],
    ['pull_request', 'zaks-io/trace-flow', 'maintainer', 'dependabot[bot]', false],
  ])('%s from %s by %s rerun by %s', (event, repo, author, actor, allowed) => {
    const github = {
      event_name: event,
      repository: 'zaks-io/trace-flow',
      actor,
      event: { pull_request: { head: { repo: { full_name: repo } }, user: { login: author } } },
    };
    expect(new Function('github', `return (${cloudCheck});`)(github)).toBe(allowed);
  });

  test('main push retains the cloud schema check', () => {
    expect(new Function('github', `return (${cloudCheck});`)({ event_name: 'push' })).toBe(true);
  });
});

describe('production Worker secret boundary', () => {
  test.each(['deploy-agent-ingest', 'deploy-agent-consumer'])(
    '%s binds the Axiom token to the released Worker version',
    (jobName) => {
      const job = deploy.jobs[jobName];
      expect(job.environment).toBe('Production');
      const prepare = job.steps.find((step) => step.name === 'Prepare agent telemetry binding');
      const publish = job.steps.find((step) => step.uses?.startsWith('cloudflare/wrangler-action'));
      expect(job.steps.indexOf(prepare)).toBeLessThan(job.steps.indexOf(publish));
      expect(prepare.env.AXIOM_TOKEN).toBe('${{ secrets.AXIOM_TOKEN }}');
      expect(publish.with.command).toContain(
        '--secrets-file "${{ runner.temp }}/agent-telemetry.json"',
      );

      const dir = mkdtempSync(join(tmpdir(), 'agent-telemetry-'));
      try {
        const env = { PATH: process.env.PATH, RUNNER_TEMP: dir };
        expect(spawnSync('bash', ['-euc', prepare.run], { env }).status).not.toBe(0);
        expect(
          spawnSync('bash', ['-euc', prepare.run], { env: { ...env, AXIOM_TOKEN: 'fixture' } })
            .status,
        ).toBe(0);
        expect(JSON.parse(readFileSync(join(dir, 'agent-telemetry.json'), 'utf8'))).toEqual({
          AXIOM_TOKEN: 'fixture',
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test('cloud check uses the same manifest guard as production', () => {
    const cloudCheck = ci.jobs['tinybird-schema-check'].steps.find(
      (step) => step.name === 'Tinybird deploy --check (trace_flow_prod)',
    );
    expect(cloudCheck.run).toContain('./scripts/deploy-agent-tinybird.sh --check');
    expect(cloudCheck.env).not.toHaveProperty('TINYBIRD_CLEANUP_APPROVED');
    expect(ci.jobs['tinybird-schema-check'].permissions).toEqual({ contents: 'read' });
  });

  test.each(['Deploy Raw API Worker', 'Deploy Pipes API Worker'])(
    '%s scopes secret uploads and deployment to production',
    (stepName) => {
      const step = deploy.jobs['deploy-api'].steps.find(({ name }) => name === stepName);

      expect(step.with.secrets).toBeTruthy();
      expect(step.with.environment).toBe('production');
      expect(step.with.command).toContain('deploy --env production');
    },
  );

  test('omits BODY_ACCESS_JWT_SECRET from Web production build while retaining it on Convex and Raw API', () => {
    for (const step of deploy.jobs['deploy-web'].steps) {
      expect(step.env ?? {}).not.toHaveProperty('BODY_ACCESS_JWT_SECRET');
      expect(JSON.stringify(step)).not.toContain('BODY_ACCESS_JWT_SECRET');
    }

    const configureConvex = deploy.jobs['deploy-convex'].steps.find(
      ({ name }) => name === 'Configure Convex query tracing',
    );
    expect(configureConvex.env.BODY_ACCESS_JWT_SECRET).toBe(
      '${{ secrets.BODY_ACCESS_JWT_SECRET }}',
    );
    expect(configureConvex.run).toContain('bunx convex env set --prod BODY_ACCESS_JWT_SECRET');

    const deployRawApi = deploy.jobs['deploy-api'].steps.find(
      ({ name }) => name === 'Deploy Raw API Worker',
    );
    expect(deployRawApi.with.secrets).toContain('BODY_ACCESS_JWT_SECRET');
    expect(deployRawApi.env.BODY_ACCESS_JWT_SECRET).toBe('${{ secrets.BODY_ACCESS_JWT_SECRET }}');

    const deployPipesApi = deploy.jobs['deploy-api'].steps.find(
      ({ name }) => name === 'Deploy Pipes API Worker',
    );
    expect(deployPipesApi.with.secrets).not.toContain('BODY_ACCESS_JWT_SECRET');
    expect(deployPipesApi.env ?? {}).not.toHaveProperty('BODY_ACCESS_JWT_SECRET');
  });

  test('sets Node 24 before every production Wrangler invocation', () => {
    let checkedJobs = 0;
    for (const job of Object.values(deploy.jobs)) {
      const wranglerIndex = job.steps?.findIndex((step) =>
        /wrangler|assert-agent-prod-resources/.test(`${step.uses ?? ''} ${step.run ?? ''}`),
      );
      if (wranglerIndex === undefined || wranglerIndex < 0) continue;
      const steps = setupSteps(job);
      const expandedWranglerIndex = steps.findIndex((step) =>
        /wrangler|assert-agent-prod-resources/.test(`${step.uses ?? ''} ${step.run ?? ''}`),
      );
      const setupIndex = steps.findIndex((step) => step.uses?.startsWith('actions/setup-node@'));
      expect(setupIndex).toBeGreaterThanOrEqual(0);
      expect(setupIndex).toBeLessThan(expandedWranglerIndex);
      expect(steps[setupIndex].with['node-version']).toBe(24);
      checkedJobs++;
    }
    expect(checkedJobs).toBeGreaterThan(0);
  });

  test('deploys the schema before consumers and verifies live resources before ingest', () => {
    const schema = deploy.jobs['deploy-tinybird-schema'];
    expect(deploy.jobs['deploy-convex'].needs).toEqual(['ci', 'deploy-tinybird-schema']);
    expect(schema.needs).toEqual(['ci']);
    expect(schema.permissions).toEqual({ contents: 'read' });
    const apply = schema.steps.find((step) => step.name === 'Deploy schema in trace_flow_prod');
    expect(apply.run).toBe('./scripts/deploy-agent-tinybird.sh');
    expect(apply.env).not.toHaveProperty('TINYBIRD_CLEANUP_APPROVED');
    expect(deploy.on.workflow_dispatch.inputs).not.toHaveProperty('tinybird_cleanup_approval');
    expect(apply.env.TB_TOKEN).toBe('${{ secrets.TINYBIRD_DEPLOY_TOKEN }}');
    const verification = deploy.jobs['switch-agent-tinybird'];
    expect(verification.needs).toEqual(['ci', 'deploy-agent-consumer']);
    const proof = verification.steps.find((step) => step.name === 'Verify live Tinybird resources');
    expect(proof.run).toContain('verify-tinybird-resources.mjs');
    expect(proof.env.TB_TOKEN).toBe('${{ secrets.TINYBIRD_OPERATOR_TOKEN }}');
    expect(deploy.jobs['deploy-agent-ingest'].needs).toContain('switch-agent-tinybird');
    expect(deploy.jobs['deploy-agent-ingest']).not.toHaveProperty('if');
  });

  test('maps the delivery key and scoped Tinybird tokens only to the Consumer', () => {
    const configure = deploy.jobs['prepare-agent-delivery'].steps.find(
      (step) => step.name === 'Configure scoped Tinybird and delivery encryption secrets',
    );
    expect(configure.env.BODY_ENCRYPTION_ROOT_KEY).toBe(
      '${{ secrets.AGENT_DELIVERY_ENCRYPTION_ROOT_KEY }}',
    );
    expect(configure.run).toContain('apps/agent-consumer');
    expect(configure.run).not.toContain('apps/agent-ingest');
    expect(configure.env.TB_TOKEN).toBe('${{ secrets.TINYBIRD_OPERATOR_TOKEN }}');
    const tokenScript = readFileSync(
      new URL('./configure-agent-tinybird-tokens.mjs', import.meta.url),
      'utf8',
    );
    expect(tokenScript).toContain('TINYBIRD_AGENT_DELIVERY_READ_TOKEN');
    expect(tokenScript).toContain('TINYBIRD_AGENT_SNAPSHOT_TOKEN');
    expect(configure.run).not.toContain('TINYBIRD_ADMIN_TOKEN');
    expect(configure.run).not.toContain('TINYBIRD_AGENT_SNAPSHOT_CLEANUP_TOKEN');
  });
});

function matchesFilter(filters, name, path) {
  return filters[name].some((pattern) => new Glob(pattern).match(path));
}

function matchesWorkflowPaths(patterns, filePath) {
  let matched = false;
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) {
      if (new Glob(pattern.slice(1)).match(filePath)) matched = false;
    } else if (new Glob(pattern).match(filePath)) {
      matched = true;
    }
  }
  return matched;
}

describe('affected package CI', () => {
  test('replaces only package filters and gates with the affected graph', () => {
    const filters = YAML.parse(
      ci.jobs.changes.steps.find((step) => step.id === 'filter').with.filters,
    );
    expect(Object.keys(filters).sort()).toEqual([
      'agent_identity_vectors',
      'duplicates',
      'root',
      'rust',
      'tinybird',
      'workflows',
    ]);
    for (const name of [
      'utils',
      'types',
      'convex',
      'proxy',
      'proxy-consumer',
      'api',
      'web',
      'pricing',
      'agent-ingest',
      'agent-consumer',
      'mcp',
    ]) {
      expect(ci.jobs).not.toHaveProperty(name);
      expect(ci.jobs.changes.outputs).not.toHaveProperty(name);
    }
    const job = ci.jobs.affected;
    expect(ci.jobs.changes.outputs.root).toBe('${{ steps.filter.outputs.root }}');
    expect(job.needs).toEqual(['changes']);
    expect(job.if).toBeUndefined();
    expect(job.permissions).toEqual({ contents: 'read' });
    expect(job.steps.find((step) => step.name === 'Check affected packages').run).toBe(
      'bun turbo run lint type-check test build ${{ steps.selection.outputs.flags }} --concurrency=2 --summarize',
    );
    expect(job.steps.some((step) => step.run === 'bun run knip')).toBe(true);
    expect(job.env.TURBO_SCM_BASE).toBe(
      "${{ github.event_name == 'pull_request' && github.event.pull_request.base.sha || github.event.before }}",
    );
    expect(job.env.TURBO_SCM_HEAD).toBe('${{ github.sha }}');
    expect(job.env.VITEST_MAX_WORKERS).toBe(2);
    const checkouts = job.steps.filter((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0].with['fetch-depth']).toBe(0);
    expect(job.steps.some((step) => step.uses === './.github/actions/setup')).toBe(true);
  });

  test('root changes include toolchain setup and dependency patches', () => {
    const filters = YAML.parse(
      ci.jobs.changes.steps.find((step) => step.id === 'filter').with.filters,
    );
    for (const path of [
      'package.json',
      '.github/actions/setup/action.yml',
      '.github/actions/setup/nested/helper.sh',
      'patches/@sentry%2Fcloudflare@10.0.0.patch',
    ]) {
      expect(matchesFilter(filters, 'root', path)).toBe(true);
    }
    expect(matchesFilter(filters, 'root', 'docs/agents/repo-navigation.md')).toBe(false);
    expect(matchesFilter(filters, 'root', '.github/workflows/ci.yml')).toBe(false);
  });

  test('shared identity fixture changes run the Rust contract and both Worker test tasks', () => {
    const filters = YAML.parse(
      ci.jobs.changes.steps.find((step) => step.id === 'filter').with.filters,
    );
    const fixture = 'fixtures/agent-fact-identity-vectors.json';
    expect(ci.jobs.changes.outputs.agent_identity_vectors).toBe(
      '${{ steps.filter.outputs.agent_identity_vectors }}',
    );
    expect(filters.agent_identity_vectors).toEqual([fixture]);
    expect(matchesFilter(filters, 'rust', fixture)).toBe(true);
    expect(matchesFilter(filters, 'root', fixture)).toBe(false);
    expect(matchesFilter(filters, 'tinybird', fixture)).toBe(true);

    for (const [worker, name, output] of [
      ['agent-ingest', 'Agent Ingest', 'agent_ingest'],
      ['agent-consumer', 'Agent Consumer', 'agent_consumer'],
    ]) {
      const step = ci.jobs.affected.steps.find(
        (step) => step.name === `Check ${name} identity fixture`,
      );
      expect(step.if).toBe(
        `needs.changes.outputs.agent_identity_vectors == 'true' && steps.graph.outputs.${output} == 'false'`,
      );
      expect(step.run.trim()).toBe(
        `bun turbo run test --filter=@trace-flow/${worker} --concurrency=2`,
      );
    }
  });

  test.each([
    ['true', ''],
    ['false', '--affected'],
    ['', ''],
    ['unexpected', ''],
  ])('root=%s selects the same flags for graph and package execution', (root, flags) => {
    const selection = ci.jobs.affected.steps.find((step) => step.id === 'selection');
    expect(selection.env.ROOT_CHANGED).toBe('${{ needs.changes.outputs.root }}');
    const directory = mkdtempSync(join(tmpdir(), 'workflow-selection-'));
    const output = join(directory, 'output');
    try {
      const selected = spawnSync('bash', ['-euo', 'pipefail', '-c', selection.run], {
        env: { ...process.env, ROOT_CHANGED: root, GITHUB_OUTPUT: output },
        encoding: 'utf8',
      });
      expect(selected.status).toBe(0);
      expect(readFileSync(output, 'utf8').trim()).toBe(`flags=${flags}`);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    const graph = ci.jobs.affected.steps.find((step) => step.id === 'graph');
    const check = ci.jobs.affected.steps.find((step) => step.name === 'Check affected packages');
    const graphCommand = graph.run.split('\n')[0].split(' > ')[0];
    for (const command of [graphCommand, check.run]) {
      expect(command).toContain('${{ steps.selection.outputs.flags }}');
      const result = spawnSync(
        'bash',
        [
          '-euo',
          'pipefail',
          '-c',
          `bun() { printf '%s\\n' "$@"; }; ${command.replace('${{ steps.selection.outputs.flags }}', flags)}`,
        ],
        { encoding: 'utf8' },
      );
      expect(result.status).toBe(0);
      const args = result.stdout.trim().split('\n');
      expect(args.slice(0, 6)).toEqual(['turbo', 'run', 'lint', 'type-check', 'test', 'build']);
      expect(args.includes('--affected')).toBe(root === 'false');
      expect(args).toContain('--concurrency=2');
    }
  });

  test('only the existing guarded Tinybird cloud check receives an explicit secret', () => {
    for (const [name, job] of Object.entries(ci.jobs)) {
      const secretSteps = (job.steps ?? []).filter((step) =>
        JSON.stringify(step).includes('secrets.'),
      );
      if (name === 'tinybird-schema-check') {
        expect(secretSteps).toHaveLength(1);
        expect(secretSteps[0].name).toBe('Tinybird deploy --check (trace_flow_prod)');
        expect(secretSteps[0].env.TB_TOKEN).toBe('${{ secrets.TINYBIRD_DEPLOY_TOKEN }}');
      } else {
        expect(secretSteps).toEqual([]);
      }
      expect(JSON.stringify(job.env ?? {})).not.toContain('secrets.');
    }
    expect(JSON.stringify(setup)).not.toContain('secrets.');
  });

  test.each([
    ['success', 'success', 0],
    ['success', 'failure', 1],
    ['success', 'cancelled', 1],
    ['failure', 'skipped', 1],
    ['cancelled', 'skipped', 1],
  ])('CI Status handles changes=%s and affected=%s', (changes, affected, exitCode) => {
    expect(ci.jobs.status.name).toBe('CI Status');
    expect(ci.jobs.status.if).toBe('always()');
    expect(ci.jobs.status.needs).toContain('changes');
    expect(ci.jobs.status.needs).toContain('affected');
    const results = ci.jobs.status.needs.map((name) => {
      if (name === 'changes') return changes;
      if (name === 'affected') return affected;
      return 'skipped';
    });
    const script = ci.jobs.status.steps[0].run.replace(
      /\$\{\{ contains\(needs\.\*\.result, '(failure|cancelled)'\) \}\}/g,
      (_, state) => String(results.includes(state)),
    );
    expect(spawnSync('bash', ['-euo', 'pipefail', '-c', script]).status).toBe(exitCode);
  });

  test('shared setup installs pinned runtimes without a duplicate checkout', () => {
    expect(setup.runs.using).toBe('composite');
    expect(setup.runs.steps.some((step) => step.uses?.startsWith('actions/checkout@'))).toBe(false);
    for (const step of setup.runs.steps.filter((step) => step.uses)) {
      expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
    }
    expect(
      setup.runs.steps.find((step) => step.uses?.startsWith('oven-sh/setup-bun@')).with[
        'bun-version-file'
      ],
    ).toBe('package.json');
    expect(
      setup.runs.steps.find((step) => step.uses?.startsWith('actions/setup-node@')).with[
        'node-version'
      ],
    ).toBe(24);
    expect(setup.runs.steps.find((step) => step.name === 'Install dependencies').run).toBe(
      'bun install --frozen-lockfile',
    );
    const checkoutRef = ci.jobs.affected.steps.find((step) =>
      step.uses?.startsWith('actions/checkout@'),
    ).uses;
    expect(checkoutRef).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
    for (const delivery of [ci, deploy]) {
      for (const job of Object.values(delivery.jobs)) {
        const shared = job.steps?.findIndex((step) => step.uses === './.github/actions/setup');
        if (shared === undefined || shared < 0) continue;
        const bootstrap = job.steps
          .slice(0, shared)
          .find((step) => step.uses?.startsWith('actions/checkout@'));
        expect(bootstrap?.uses).toBe(checkoutRef);
      }
    }
  });

  test('runner placement, Rust cache v2.9.3, and Rust/Desktop triggers avoid CI waste', () => {
    // Only Affected Package Checks uses Blacksmith (x64 4vCPU); all other jobs run free on GitHub.
    expect(ci.jobs.affected['runs-on']).toBe('blacksmith-4vcpu-ubuntu-2404');
    expect(ci.jobs).not.toHaveProperty('desktop-build');
    expect(ci.jobs.status.needs).not.toContain('desktop-build');

    for (const [workflowName, wf] of [
      ['ci', ci],
      ['deploy', deploy],
      ['preview', preview],
      ['desktop-release', desktopRelease],
      ['cli-release', cliRelease],
    ]) {
      for (const [jobName, job] of Object.entries(wf.jobs)) {
        if (workflowName === 'ci' && jobName === 'affected') continue;
        expect(JSON.stringify(job['runs-on'] ?? '')).not.toContain('blacksmith-');
        expect(JSON.stringify(job.strategy?.matrix ?? '')).not.toContain('blacksmith-');
      }
    }
    const desktopSetupScript = desktopRelease.jobs.setup.steps.find(
      (step) => step.id === 'matrix',
    ).run;
    expect(desktopSetupScript).not.toContain('blacksmith-');
    expect(
      readFileSync(new URL('../../dist-workspace.toml', import.meta.url), 'utf8'),
    ).not.toContain('blacksmith-');

    // Every Rust cache uses v2.9.3+ (Cargo V2 build-dir fix) with the v1-rust prefix.
    const rustCacheRef = 'Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0';
    let rustCacheCount = 0;
    for (const wf of [ci, deploy, desktopRelease]) {
      for (const job of Object.values(wf.jobs)) {
        for (const step of job.steps ?? []) {
          if (!step.uses?.startsWith('Swatinem/rust-cache@')) continue;
          expect(step.uses).toBe(rustCacheRef);
          expect(step.with?.['prefix-key']).toBe('v1-rust');
          rustCacheCount++;
        }
      }
    }
    expect(rustCacheCount).toBe(3);

    // JS-only and unrelated workflow edits must not trigger Rust CI or Desktop Releases.
    const ciFilters = YAML.parse(
      ci.jobs.changes.steps.find((step) => step.id === 'filter').with.filters,
    );
    for (const ignored of ['package.json', 'bun.lock', 'turbo.json', '.github/workflows/ci.yml']) {
      expect(matchesFilter(ciFilters, 'rust', ignored)).toBe(false);
    }
    const deployRustFilters = YAML.parse(
      deploy.jobs.ci.steps.find((step) => step.id === 'filter').with.filters,
    );
    for (const included of [
      'Cargo.toml',
      'Cargo.lock',
      'apps/cli/src/main.rs',
      'apps/desktop/src-tauri/src/lib.rs',
      'fixtures/agent-envelope.sample.json',
      'fixtures/agent-fact-identity-vectors.json',
      'fixtures/redaction-canary.json',
      'packages/collector-sync/src/lib.rs',
    ]) {
      expect(matchesFilter(ciFilters, 'rust', included)).toBe(true);
      expect(matchesFilter(deployRustFilters, 'rust', included)).toBe(true);
    }

    // Token-scope helper edits must still run Tinybird Schema Check (--validate-datafiles .).
    for (const tokenHelper of [
      'scripts/ci/configure-agent-tinybird-tokens.mjs',
      'scripts/ci/configure-agent-tinybird-tokens-datafiles.mjs',
    ]) {
      expect(matchesFilter(ciFilters, 'tinybird', tokenHelper)).toBe(true);
    }

    const releasePaths = desktopRelease.on.push.paths;
    expect(releasePaths).not.toContain('package.json');
    expect(releasePaths).not.toContain('bun.lock');
    for (const ignored of [
      'package.json',
      'bun.lock',
      'apps/desktop/README.md',
      'packages/collector-contracts/tests/round_trip.rs',
      'packages/collector-sync/src/sync_cycle/tests/isolation.rs',
      'packages/collector-api-client/src/tests.rs',
      'packages/collector-sync/src/cursor_window_tests.rs',
      'packages/collector-sync/src/example_test.rs',
    ]) {
      expect(matchesWorkflowPaths(releasePaths, ignored)).toBe(false);
    }
    for (const included of [
      '.github/workflows/desktop-release.yml',
      'Cargo.toml',
      'Cargo.lock',
      'apps/desktop/package.json',
      'apps/desktop/src-tauri/src/lib.rs',
      'packages/collector-sync/src/lib.rs',
      'packages/collector-api-client/src/lib.rs',
    ]) {
      expect(matchesWorkflowPaths(releasePaths, included)).toBe(true);
    }

    // Keep @tauri-apps/cli exact-pinned so bundler upgrades touch apps/desktop/package.json.
    const desktopPkg = JSON.parse(
      readFileSync(new URL('../../apps/desktop/package.json', import.meta.url), 'utf8'),
    );
    expect(desktopPkg.devDependencies['@tauri-apps/cli']).toMatch(/^\d+\.\d+\.\d+$/);

    // Deploy gates Rust setup/build steps fail-safely on Rust changes (and always on dispatch).
    const deployRustSteps = deploy.jobs.ci.steps.filter((step) =>
      [
        'Install Linux system dependencies',
        'Install Rust',
        'Cache Rust',
        'Rust format',
        'Rust test',
        'Rust clippy',
        'Build CLI release artifact',
      ].includes(step.name),
    );
    expect(deployRustSteps).toHaveLength(7);
    for (const step of deployRustSteps) {
      expect(step.if).toBe("steps.filter.outputs.rust != 'false'");
    }
  });

  test('workflow and bench guard changes run their helper checks', () => {
    const filters = YAML.parse(
      ci.jobs.changes.steps.find((step) => step.id === 'filter').with.filters,
    );
    for (const path of [
      '.github/actions/setup/action.yml',
      'turbo.json',
      'scripts/bench/test_agent_benchmark.py',
      'scripts/ci/deploy-agent-tinybird-tree.test.sh',
      'scripts/deploy-agent-tinybird.sh',
    ]) {
      expect(matchesFilter(filters, 'workflows', path)).toBe(true);
    }
    const helpers = ci.jobs.actionlint.steps.find((step) => step.name === 'Test workflow helpers');
    expect(helpers.run).toContain("python3 -m unittest discover -s scripts/bench -p 'test_*.py'");
    expect(helpers.run).toContain('bash scripts/ci/deploy-agent-tinybird-tree.test.sh');
  });

  test('MCP type checks and tests hash their source dependency graph', () => {
    const result = Bun.spawnSync({
      cmd: ['bun', 'turbo', 'run', 'type-check', 'test', '--filter=@trace-flow/mcp', '--dry=json'],
      cwd: new URL('../..', import.meta.url).pathname,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(result.exitCode).toBe(0);
    const dryRun = JSON.parse(result.stdout.toString());
    for (const task of dryRun.tasks.filter(
      (task) => task.package === '@trace-flow/mcp' && ['type-check', 'test'].includes(task.task),
    )) {
      expect(task.dependencies).toContain('@trace-flow/mcp#transit');
    }
    const transit = dryRun.tasks.find((task) => task.taskId === '@trace-flow/mcp#transit');
    expect(transit.dependencies).toContain('@trace-flow/mcp-core#transit');
    expect(transit.dependencies).toContain('@trace-flow/logging#transit');
    expect(transit.dependencies).toContain('@trace-flow/utils#transit');
  });

  test('Worker validation follows affected selection without changing deployment tasks', () => {
    const selection = ci.jobs.affected.steps.find((step) => step.id === 'graph');
    const source = selection.run.match(
      /node --input-type=module <<'NODE' >> "\$GITHUB_OUTPUT"\n([\s\S]*?)\nNODE/,
    )[1];
    for (const [packages, enabled] of [
      [['@trace-flow/mcp'], ['mcp']],
      [['@trace-flow/web'], ['web']],
      [['@trace-flow/architecture'], ['architecture']],
      [['@trace-flow/types'], ['types']],
      [['@trace-flow/agent-ingest'], ['agent_ingest']],
      [['@trace-flow/agent-consumer'], ['agent_consumer']],
      [[], []],
      [['@trace-flow/proxy'], []],
    ]) {
      const evaluate = new Function(
        'readFileSync',
        'process',
        'console',
        source.replace("import { readFileSync } from 'node:fs';", ''),
      );
      const output = [];
      evaluate(
        () => JSON.stringify({ packages }),
        { env: { RUNNER_TEMP: '/tmp' } },
        { log: (value) => output.push(value) },
      );
      expect(output).toEqual(
        ['agent_ingest', 'agent_consumer', 'architecture', 'mcp', 'types', 'web'].map(
          (name) => `${name}=${enabled.includes(name)}`,
        ),
      );
    }
    const mapCoverage = ci.jobs.affected.steps.find(
      (step) => step.name === 'Check architecture map coverage',
    );
    expect(mapCoverage.if).toBe("steps.graph.outputs.architecture == 'false'");
    expect(mapCoverage.run.trim()).toBe('bun run --filter @trace-flow/architecture test');
    const typesPipeParity = ci.jobs.affected.steps.find(
      (step) => step.name === 'Check types contract against Tinybird pipes',
    );
    expect(typesPipeParity.if).toBe(
      "needs.changes.outputs.tinybird == 'true' && steps.graph.outputs.types == 'false'",
    );
    expect(typesPipeParity.run.trim()).toBe('bun run --filter @trace-flow/types test');
    const filters = YAML.parse(
      ci.jobs.changes.steps.find((step) => step.id === 'filter').with.filters,
    );
    expect(matchesFilter(filters, 'tinybird', 'pipes/agent_context_health.pipe')).toBe(true);
    const webVerification = ci.jobs.affected.steps.find(
      (step) => step.name === 'Verify affected web Worker build',
    );
    expect(webVerification.if).toBe("steps.graph.outputs.web == 'true'");
    expect(webVerification['working-directory']).toBe('apps/web');
    expect(webVerification.run.trim()).toBe('bun run test:worker');
    const validation = ci.jobs.affected.steps.find(
      (step) => step.name === 'Validate affected MCP environments',
    );
    expect(validation.if).toBe("steps.graph.outputs.mcp == 'true'");
    expect(validation['working-directory']).toBe('apps/mcp');
    expect(validation.run.trim().split('\n')).toEqual([
      'bunx wrangler deploy --env="" --dry-run',
      'bunx wrangler deploy --env preview --dry-run',
      'bunx wrangler deploy --env production --dry-run',
    ]);
    const manifest = JSON.parse(
      readFileSync(new URL('../../apps/mcp/package.json', import.meta.url), 'utf8'),
    );
    expect(manifest.scripts.build).toBeUndefined();
  });
});
