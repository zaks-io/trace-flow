import { describe, expect, test } from 'bun:test';
import { Glob, YAML } from 'bun';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    for (const actor of ['maintainer', 'blacksmith-sh[bot]']) {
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
    ['blacksmith-sh[bot]', 'issues', true],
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

describe('CLI release signing-secret boundary', () => {
  const plan = cliRelease.jobs.plan;
  const local = cliRelease.jobs['build-local-artifacts'];
  const global = cliRelease.jobs['build-global-artifacts'];
  const host = cliRelease.jobs.host;
  const resolve = plan.steps.find(({ id }) => id === 'resolve');
  const verify = host.steps.find(({ name }) => name === 'Verify release tag commit');
  const macBuild = local.steps.find(({ name }) => name === 'Build artifacts (macOS)');
  const otherBuild = local.steps.find(({ name }) => name === 'Build artifacts');
  const signingSecrets = [
    'CODESIGN_CERTIFICATE',
    'CODESIGN_CERTIFICATE_PASSWORD',
    'CODESIGN_IDENTITY',
  ];
  const mainSha = 'a'.repeat(40);
  const tagSha = 'b'.repeat(40);
  const tag = 'trace-flow-cli-v0.3.0';

  function runStep(step, overrides = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'cli-release-'));
    try {
      const output = join(dir, 'output');
      writeFileSync(output, '');
      writeFileSync(
        join(dir, 'gh'),
        `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "api repos/$GITHUB_REPOSITORY/git/matching-refs/tags/$FIXTURE_TAG --jq .[].ref")
    printf '%s\\n' "$MATCHING_REF"
    ;;
  "api repos/$GITHUB_REPOSITORY/compare/refs/tags/$FIXTURE_TAG...$COMPARE_HEAD")
    printf '%s\\n' "\${COMPARISON:?Mock compare lookup failed}"
    ;;
  *) echo 'Unexpected gh command' >&2; exit 2 ;;
esac
`,
        { mode: 0o700 },
      );
      writeFileSync(join(dir, 'dist'), '#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n', {
        mode: 0o700,
      });
      const env = {
        PATH: `${dir}:${process.env.PATH}`,
        GITHUB_REPOSITORY: 'zaks-io/trace-flow',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_SHA: mainSha,
        GITHUB_OUTPUT: output,
        TAG_INPUT: tag,
        RELEASE_TAG: tag,
        CHECKOUT_REF: tagSha,
        FIXTURE_TAG: tag,
        MATCHING_REF: `refs/tags/${tag}`,
        COMPARE_HEAD: step === verify ? tagSha : mainSha,
        ...overrides,
      };
      const script = step.run.replace('${{ matrix.dist_args }}', '--artifacts=local');
      const result = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
        cwd: dir,
        env,
        encoding: 'utf8',
      });
      const outputs = readFileSync(output, 'utf8');
      return { ...result, outputs };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function comparison(status, behindBy, sha) {
    return JSON.stringify({ status, behind_by: behindBy, base_commit: { sha } });
  }

  test('dispatches manually with read-only defaults and gates building and publishing', () => {
    expect(Object.keys(cliRelease.on)).toEqual(['workflow_dispatch']);
    expect(cliRelease.on.workflow_dispatch.inputs.tag.default).toBe('dry-run');
    expect(cliRelease.permissions).toEqual({ contents: 'read' });
    expect(local.environment).toBe('Production');
    expect(host.environment).toBe('Production');
    expect(host.permissions).toEqual({ contents: 'write' });
    expect(host.if).toContain("needs.plan.outputs.publishing == 'true'");
    expect(host.steps[host.steps.indexOf(verify) + 1]?.name).toBe('Create GitHub Release');
  });

  test('only Production jobs can reference secrets beyond GITHUB_TOKEN', () => {
    function usesNonTokenSecrets(settings) {
      const withoutToken = JSON.stringify(settings).replace(
        /\bsecrets\s*(?:\.\s*GITHUB_TOKEN\b|\[\s*'GITHUB_TOKEN'\s*\])/gi,
        '',
      );
      return /\bsecrets\s*[.\[]/i.test(withoutToken);
    }
    const { jobs, ...workflowSettings } = cliRelease;
    expect(usesNonTokenSecrets(workflowSettings)).toBe(false);
    for (const job of Object.values(jobs)) {
      if (usesNonTokenSecrets(job)) expect(job.environment).toBe('Production');
    }
    for (const job of [plan, global]) {
      expect(job.environment).toBeUndefined();
      expect(usesNonTokenSecrets(job)).toBe(false);
      expect(job.permissions ?? cliRelease.permissions).toEqual({ contents: 'read' });
    }
  });

  test('signing secrets are scoped to the macOS build step', () => {
    expect(macBuild.if).toBe("runner.os == 'macOS'");
    expect(otherBuild.if).toBe("runner.os != 'macOS'");
    expect(macBuild.shell).toBe('bash');
    expect(otherBuild.shell).toBe('bash');
    expect(otherBuild.env).toEqual({ RELEASE_TAG: '${{ needs.plan.outputs.tag }}' });
    for (const secret of signingSecrets) {
      expect(macBuild.env[secret]).toBe(`\${{ secrets.${secret} }}`);
    }
    for (const { steps, ...settings } of Object.values(cliRelease.jobs)) {
      expect(JSON.stringify(settings)).not.toContain('CODESIGN_');
      expect(JSON.stringify(steps.filter((step) => step !== macBuild))).not.toContain('CODESIGN_');
    }
  });

  test.each(signingSecrets)('macOS build fails with missing or empty %s', (secret) => {
    const signingEnv = Object.fromEntries(signingSecrets.map((name) => [name, 'fixture']));
    delete signingEnv[secret];
    for (const env of [signingEnv, { ...signingEnv, [secret]: '' }]) {
      const result = runStep(macBuild, env);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${secret} is required`);
    }
  });

  test('runs the macOS dry-run build with signing secrets and the non-macOS build without them', () => {
    const signingEnv = Object.fromEntries(signingSecrets.map((name) => [name, 'fixture']));
    expect(runStep(macBuild, { ...signingEnv, RELEASE_TAG: '' }).status).toBe(0);
    expect(runStep(otherBuild).status).toBe(0);
  });

  test('every checkout pins the resolved commit without persisting credentials', () => {
    expect(plan.outputs).toEqual({
      val: '${{ steps.plan.outputs.manifest }}',
      tag: '${{ steps.resolve.outputs.tag }}',
      publishing: '${{ steps.resolve.outputs.publishing }}',
      checkout_ref: '${{ steps.resolve.outputs.checkout_ref }}',
    });
    expect(plan.steps[0]).toBe(resolve);
    expect(plan.steps.find(({ id }) => id === 'plan').env).toEqual({
      RELEASE_TAG: '${{ steps.resolve.outputs.tag }}',
      PUBLISHING: '${{ steps.resolve.outputs.publishing }}',
    });
    for (const job of Object.values(cliRelease.jobs)) {
      const checkouts = job.steps.filter(({ uses }) => uses?.startsWith('actions/checkout@'));
      expect(checkouts).toHaveLength(1);
      expect(checkouts[0].with).toMatchObject({
        'persist-credentials': false,
        submodules: 'recursive',
        ref:
          job === plan
            ? '${{ steps.resolve.outputs.checkout_ref }}'
            : '${{ needs.plan.outputs.checkout_ref }}',
      });
    }
  });

  test.each(['refs/heads/feature', `refs/tags/${tag}`])('rejects dispatch from %s', (ref) => {
    const result = runStep(resolve, { GITHUB_REF: ref });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('--ref main');
    expect(result.outputs).toBe('');
  });

  test.each(['dry-run', ''])('pins the dispatched main commit for tag input %j', (input) => {
    const result = runStep(resolve, { TAG_INPUT: input });
    expect(result.status).toBe(0);
    expect(result.outputs).toBe(`tag=\npublishing=false\ncheckout_ref=${mainSha}\n`);
  });

  test('rejects a malformed dispatch commit SHA on dry-run', () => {
    const result = runStep(resolve, { TAG_INPUT: 'dry-run', GITHUB_SHA: 'main' });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Expected GITHUB_SHA');
    expect(result.outputs).toBe('');
  });

  test.each([
    ['ahead', tagSha],
    ['identical', mainSha],
  ])('pins the release tag commit when main is %s', (status, sha) => {
    const result = runStep(resolve, { COMPARISON: comparison(status, 0, sha) });
    expect(result.status).toBe(0);
    expect(result.outputs).toBe(`tag=${tag}\npublishing=true\ncheckout_ref=${sha}\n`);
  });

  test.each([
    ['diverged', 0, tagSha],
    ['behind', 0, tagSha],
    ['ahead', 1, tagSha],
    ['ahead', 0, 'invalid-sha'],
  ])('rejects an invalid tag comparison (%s, %i behind, %s)', (status, behindBy, sha) => {
    const result = runStep(resolve, { COMPARISON: comparison(status, behindBy, sha) });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('reachable from the dispatched main commit');
    expect(result.outputs).toBe('');
  });

  test.each(['../escape', 'foo..bar', '-leading', 'trailing/', 'foo//bar', 'valid\nother'])(
    'rejects malformed tag %j',
    (input) => {
      const result = runStep(resolve, { TAG_INPUT: input });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('Invalid release tag format');
      expect(result.outputs).toBe('');
    },
  );

  test.each(['', `refs/tags/${tag}-rc.1`])('rejects a missing exact tag (matches: %j)', (match) => {
    const result = runStep(resolve, { MATCHING_REF: match });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Create and push the exact tag');
    expect(result.outputs).toBe('');
  });

  test('verifies the unchanged tag before publishing', () => {
    expect(verify.env).toEqual({
      RELEASE_TAG: '${{ needs.plan.outputs.tag }}',
      CHECKOUT_REF: '${{ needs.plan.outputs.checkout_ref }}',
    });
    expect(runStep(verify, { COMPARISON: comparison('identical', 0, tagSha) }).status).toBe(0);
  });

  test.each([
    ['behind', comparison('behind', 1, tagSha)],
    ['ahead', comparison('ahead', 0, tagSha)],
    ['diverged', comparison('diverged', 1, tagSha)],
    ['different commit', comparison('identical', 0, mainSha)],
    ['lookup failure', ''],
  ])('rejects the tag before publishing on %s', (_case, fixture) => {
    const result = runStep(verify, { COMPARISON: fixture });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('still points to commit');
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

  test('dependency files and every deployed Worker are covered by CI checks', () => {
    const filters = YAML.parse(
      ci.jobs.changes.steps.find((step) => step.id === 'filter').with.filters,
    );
    expect(filters.root).toEqual(
      expect.arrayContaining(['package.json', 'bun.lock', 'bunfig.toml']),
    );
    expect(filters.rust).toEqual(expect.arrayContaining(['Cargo.toml', 'Cargo.lock']));

    const dryRunStep = ci.jobs.affected.steps.find(
      (step) => step.name === 'Dry-run affected Worker bundles',
    );
    expect(dryRunStep).toBeDefined();
    for (const dir of [
      'apps/api',
      'apps/pipes-api',
      'apps/proxy',
      'apps/proxy-consumer',
      'apps/agent-ingest',
      'apps/agent-consumer',
      'docs/architecture',
    ]) {
      expect(dryRunStep.run).toContain(dir);
    }
    expect(
      ci.jobs.affected.steps.some((step) => step.name === 'Validate affected MCP environments'),
    ).toBe(true);
    expect(
      ci.jobs.affected.steps.some((step) => step.name === 'Verify affected web Worker build'),
    ).toBe(true);
  });

  test.each([
    ['all filtered jobs skipped cleanly', {}, 0],
    ['affected failed', { AFFECTED_RESULT: 'failure' }, 1],
    ['affected cancelled', { AFFECTED_RESULT: 'cancelled' }, 1],
    ['affected unexpectedly skipped', { AFFECTED_RESULT: 'skipped' }, 1],
    ['changes failed', { CHANGES_RESULT: 'failure', AFFECTED_RESULT: 'skipped' }, 1],
    ['changes cancelled', { CHANGES_RESULT: 'cancelled', AFFECTED_RESULT: 'skipped' }, 1],
    ['changes skipped', { CHANGES_RESULT: 'skipped', AFFECTED_RESULT: 'skipped' }, 1],
    ['required actionlint skipped', { WORKFLOWS_CHANGED: 'true', ACTIONLINT_RESULT: 'skipped' }, 1],
    [
      'required actionlint succeeded',
      { WORKFLOWS_CHANGED: 'true', ACTIONLINT_RESULT: 'success' },
      0,
    ],
    ['required rust skipped', { RUST_CHANGED: 'true', RUST_RESULT: 'skipped' }, 1],
    ['required rust failed', { RUST_CHANGED: 'true', RUST_RESULT: 'failure' }, 1],
    ['required rust succeeded', { RUST_CHANGED: 'true', RUST_RESULT: 'success' }, 0],
    [
      'root change requires tinybird and duplicates (skipped fails)',
      { ROOT_CHANGED: 'true', TINYBIRD_RESULT: 'skipped', DUPLICATES_RESULT: 'success' },
      1,
    ],
    [
      'root change requires tinybird and duplicates (both pass)',
      { ROOT_CHANGED: 'true', TINYBIRD_RESULT: 'success', DUPLICATES_RESULT: 'success' },
      0,
    ],
    ['missing changes output fails closed', { RUST_CHANGED: '', RUST_RESULT: 'skipped' }, 1],
    ['unexpected conditional job failure', { RUST_CHANGED: 'false', RUST_RESULT: 'failure' }, 1],
  ])('CI Status gate: %s', (_label, overrides, exitCode) => {
    expect(ci.jobs.status.name).toBe('CI Status');
    expect(ci.jobs.status.if).toBe('always()');
    expect(ci.jobs.status.needs).toContain('changes');
    expect(ci.jobs.status.needs).toContain('affected');
    const env = {
      PATH: process.env.PATH,
      CHANGES_RESULT: 'success',
      AFFECTED_RESULT: 'success',
      ACTIONLINT_RESULT: 'skipped',
      TINYBIRD_RESULT: 'skipped',
      DUPLICATES_RESULT: 'skipped',
      RUST_RESULT: 'skipped',
      WORKFLOWS_CHANGED: 'false',
      TINYBIRD_CHANGED: 'false',
      DUPLICATES_CHANGED: 'false',
      RUST_CHANGED: 'false',
      ROOT_CHANGED: 'false',
      ...overrides,
    };
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', ci.jobs.status.steps[0].run], {
      env,
      encoding: 'utf8',
    });
    expect(result.status).toBe(exitCode);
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

  test('CI reruns on PR base edits without job-level skip filters and hashes bunfig.toml in Turbo', () => {
    expect(ci.on.pull_request?.types).toEqual(['opened', 'synchronize', 'reopened', 'edited']);
    expect(ci.jobs.changes.if).toBeUndefined();
    expect(ci.jobs.affected.if).toBeUndefined();
    const turboConfig = JSON.parse(
      readFileSync(new URL('../../turbo.json', import.meta.url), 'utf8'),
    );
    expect(turboConfig.globalDependencies).toContain('bunfig.toml');
  });

  test('CI concurrency isolates pull requests from main pushes and cancels only pull requests', () => {
    expect(ci.concurrency).toEqual({
      group:
        '${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.number || github.ref }}',
      'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
    });

    const evalExpr = (template, github) =>
      template.replace(/\$\{\{\s*(.+?)\s*\}\}/g, (_match, expr) => {
        const jsExpr = expr.replace(/\.([a-zA-Z_]\w*)/g, '?.$1');
        return String(new Function('github', `return (${jsExpr});`)(github));
      });

    const pushCtx = {
      workflow: 'CI',
      event_name: 'push',
      ref: 'refs/heads/main',
      event: {},
    };
    const postMergeEditCtx = {
      workflow: 'CI',
      event_name: 'pull_request',
      ref: 'refs/heads/main',
      event: { pull_request: { number: 729 } },
    };
    const prSyncCtx = {
      workflow: 'CI',
      event_name: 'pull_request',
      ref: 'refs/pull/729/merge',
      event: { pull_request: { number: 729 } },
    };

    expect(evalExpr(ci.concurrency.group, pushCtx)).toBe('CI-push-refs/heads/main');
    expect(evalExpr(ci.concurrency.group, postMergeEditCtx)).toBe('CI-pull_request-729');
    expect(evalExpr(ci.concurrency.group, prSyncCtx)).toBe('CI-pull_request-729');
    expect(evalExpr(ci.concurrency.group, postMergeEditCtx)).not.toBe(
      evalExpr(ci.concurrency.group, pushCtx),
    );
    expect(evalExpr(ci.concurrency['cancel-in-progress'], pushCtx)).toBe('false');
    expect(evalExpr(ci.concurrency['cancel-in-progress'], postMergeEditCtx)).toBe('true');

    // No other workflow cancels push runs from a pull_request event.
    for (const wf of [claude, preview, deploy, desktopRelease, cliRelease]) {
      const blocks = [wf.concurrency, ...Object.values(wf.jobs).map((j) => j.concurrency)].filter(
        Boolean,
      );
      for (const block of blocks) {
        expect(block['cancel-in-progress']).toBe(false);
      }
    }
  });
});
