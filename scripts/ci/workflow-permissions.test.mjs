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
});

describe('credentialed CI checks', () => {
  test('validates exact token scopes during the offline PR schema check', () => {
    const check = ci.jobs['tinybird-schema-check'].steps.find(
      (step) => step.name === 'Build and test against Tinybird Local',
    );
    expect(check.run).toContain(
      'node scripts/ci/configure-agent-tinybird-tokens-datafiles.mjs --validate-datafiles .',
    );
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

describe('Desktop release signing-secret boundary', () => {
  const secretReference = /\bsecrets\s*[.\[]/i;

  test.each(['build', 'publish'])('%s runs in Production', (jobName) => {
    expect(desktopRelease.jobs[jobName].environment).toBe('Production');
  });

  test('setup resolves the release matrix without secrets or an environment', () => {
    expect(desktopRelease.jobs.setup).not.toHaveProperty('environment');
    expect(JSON.stringify(desktopRelease.jobs.setup)).not.toMatch(secretReference);
  });

  test('every job that references a secret runs in Production', () => {
    const unprotectedJobs = Object.entries(desktopRelease.jobs)
      .filter(
        ([, job]) => job.environment !== 'Production' && secretReference.test(JSON.stringify(job)),
      )
      .map(([name]) => name);

    expect(unprotectedJobs).toEqual([]);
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

describe('CI security and runner guardrails', () => {
  test('affected package CI uses read-only contents permission', () => {
    expect(ci.jobs.affected.permissions).toEqual({ contents: 'read' });
  });

  test('shared identity fixture changes run the Rust contract and both Worker test tasks', () => {
    const filters = YAML.parse(
      ci.jobs.changes.steps.find((step) => step.id === 'filter').with.filters,
    );
    const matchesFilter = (name, path) =>
      filters[name].some((pattern) => new Glob(pattern).match(path));
    const fixture = 'fixtures/agent-fact-identity-vectors.json';
    expect(ci.jobs.changes.outputs.agent_identity_vectors).toBe(
      '${{ steps.filter.outputs.agent_identity_vectors }}',
    );
    expect(ci.jobs.changes.outputs.rust).toBe('${{ steps.filter.outputs.rust }}');
    expect(ci.jobs.rust.needs).toContain('changes');
    expect(ci.jobs.rust.if).toBe("needs.changes.outputs.rust == 'true'");
    expect(filters.agent_identity_vectors).toEqual([fixture]);
    expect(matchesFilter('rust', fixture)).toBe(true);
    expect(matchesFilter('root', fixture)).toBe(false);
    expect(matchesFilter('tinybird', fixture)).toBe(true);

    for (const [worker, name, output] of [
      ['agent-ingest', 'Agent Ingest', 'agent_ingest'],
      ['agent-consumer', 'Agent Consumer', 'agent_consumer'],
    ]) {
      const step = ci.jobs.affected.steps.find(
        (candidate) => candidate.name === `Check ${name} identity fixture`,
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

  test('shared setup and checkout actions are pinned to 40-char SHAs', () => {
    expect(setup.runs.using).toBe('composite');
    expect(setup.runs.steps.some((step) => step.uses?.startsWith('actions/checkout@'))).toBe(false);
    for (const step of setup.runs.steps.filter((step) => step.uses)) {
      expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
    }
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

  test('only affected package CI uses Blacksmith runners', () => {
    expect(ci.jobs.affected['runs-on']).toBe('blacksmith-4vcpu-ubuntu-2404');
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
  });
});
