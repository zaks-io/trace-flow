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
  test('runs only through an owner-dispatched numeric PR input', () => {
    expect(preview.on.pull_request).toBeUndefined();
    expect(preview.on.workflow_dispatch.inputs.pull_request_number.type).toBe('number');

    const ownerGate = new Function('github', `return (${preview.jobs.prepare.if});`);
    expect(ownerGate({ actor: 'isuttell', triggering_actor: 'isuttell' })).toBe(true);
    expect(ownerGate({ actor: 'isuttell', triggering_actor: 'maintainer' })).toBe(false);
    expect(ownerGate({ actor: 'maintainer', triggering_actor: 'isuttell' })).toBe(false);
  });

  test('provisions the complete dev-scoped Agent Tinybird secret file', () => {
    const deployWorkers = preview.jobs.preview.steps.find(
      (step) => step.name === 'Deploy Convex-backed Preview Workers',
    );

    expect(deployWorkers.run).toContain(
      'bun scripts/ci/configure-agent-tinybird-tokens.mjs "$agent_consumer_secrets_file"',
    );
    expect(deployWorkers.run).toContain('unset TB_TOKEN');
    expect(deployWorkers.run).toContain(
      `printf 'BODY_ENCRYPTION_ROOT_KEY=%s\\n' "$AGENT_DELIVERY_ENCRYPTION_ROOT_KEY" >> "$agent_consumer_secrets_file"`,
    );
    expect(deployWorkers.env.TB_TOKEN).toBe('${{ secrets.TINYBIRD_DEV_TOKEN_MANAGER_TOKEN }}');
    expect(deployWorkers.env.TB_HOST).toBe('https://api.us-west-2.aws.tinybird.co');
    expect(deployWorkers.env).not.toHaveProperty('TINYBIRD_AGENT_DELIVERY_READ_TOKEN');
    expect(deployWorkers.env).not.toHaveProperty('TINYBIRD_AGENT_SNAPSHOT_TOKEN');
  });

  test('binds Convex JWT signing to the approved dev Tinybird workspace', async () => {
    const configure = preview.jobs['deploy-convex'].steps.find(
      (step) => step.name === 'Configure Convex query tracing',
    );
    expect(configure.env.TB_TOKEN).toBe('${{ secrets.TINYBIRD_DEV_TOKEN_MANAGER_TOKEN }}');
    expect(configure.env.TB_HOST).toBe('https://api.us-west-2.aws.tinybird.co');
    const source = configure.run.match(/node --input-type=module <<'NODE'\n([\s\S]*?)\nNODE/)[1];
    const lookup = new Function('process', 'fetch', `return (async () => { ${source} })()`);
    const output = [];
    const workspaceId = '11111111-2222-3333-4444-555555555555';
    const context = {
      env: { TB_HOST: configure.env.TB_HOST, TB_TOKEN: 'dummy-dev-admin-token' },
      stdout: { write: (value) => output.push(value) },
    };
    await lookup(context, async (url, init) => {
      expect(String(url)).toBe(`${context.env.TB_HOST}/v1/workspace`);
      expect(init.headers.Authorization).toBe(`Bearer ${context.env.TB_TOKEN}`);
      return Response.json({ name: 'trace_flow_dev', id: workspaceId });
    });
    expect(output).toEqual([workspaceId]);
    for (const workspace of [
      { name: 'trace_flow_prod', id: workspaceId },
      { name: 'trace_flow_dev', id: 'test' },
    ]) {
      await expect(lookup(context, async () => Response.json(workspace))).rejects.toThrow(
        'Preview requires the trace_flow_dev Tinybird workspace',
      );
    }
    await expect(lookup(context, async () => new Response('', { status: 403 }))).rejects.toThrow(
      'Tinybird workspace lookup failed: HTTP 403',
    );
    expect(output).toEqual([workspaceId]);
    const push = configure.run.indexOf('convex deploy --preview-name "$BRANCH_NAME"');
    for (const name of ['TINYBIRD_WORKSPACE_ID', 'TINYBIRD_API_URL', 'TINYBIRD_ADMIN_TOKEN']) {
      const set = configure.run.indexOf(`convex env set --preview-name "$BRANCH_NAME" ${name}`);
      expect(set).toBeGreaterThan(0);
      expect(set).toBeLessThan(push);
    }
    expect(configure.run).toContain(`printf '%s' "$TB_TOKEN" |`);
  });

  test('aligns Collector, key sync, and Analyst Preview authentication without production resources', () => {
    const configure = preview.jobs['deploy-convex'].steps.find(
      (step) => step.name === 'Configure Convex query tracing',
    );
    for (const name of [
      'AUTH0_CLIENT_SECRET',
      'CLOUDFLARE_ACCOUNT_ID',
      'CLOUDFLARE_API_TOKEN',
      'AGENT_INGEST_SHARED_SECRET',
      'USAGE_SYNC_SECRET',
    ]) {
      expect(configure.env[name]).toBe(`\${{ secrets.${name} }}`);
      expect(configure.run).toContain(name);
    }
    expect(configure.run).toContain('test -n "$value"');
    expect(configure.run).toContain(
      `printf '%s' "$value" | bunx convex env set --preview-name "$BRANCH_NAME" "$name"`,
    );
    expect(configure.run).toContain('CLOUDFLARE_KV_NAMESPACE_ID "$PREVIEW_API_KEYS_NAMESPACE_ID"');
    expect(configure.run).toContain(
      'CLOUDFLARE_COLLECTOR_CREDS_NAMESPACE_ID "$PREVIEW_COLLECTOR_CREDS_NAMESPACE_ID"',
    );
    const workers = preview.jobs.preview.steps.find(
      (step) => step.name === 'Deploy Convex-backed Preview Workers',
    );
    expect(workers.env.AGENT_INGEST_SHARED_SECRET).toBe(configure.env.AGENT_INGEST_SHARED_SECRET);
    expect(workers.run).toContain(
      `printf 'AGENT_INGEST_SHARED_SECRET=%s\\n' "$AGENT_INGEST_SHARED_SECRET" >> "$agent_ingest_secrets_file"`,
    );
    const analyst = preview.jobs.preview.steps.find(
      (step) => step.name === 'Configure Analyst Preview authentication',
    );
    expect(analyst.env.OPENROUTER_API_KEY).toBe('${{ secrets.OPENROUTER_API_KEY }}');
    expect(analyst.run).toContain('test -n "$OPENROUTER_API_KEY"');
    expect(analyst.run).toContain(
      'convex env set --preview-name "$BRANCH_NAME" OPENROUTER_API_KEY',
    );
    expect(analyst.run).not.toContain('wrangler');
    expect(analyst.env).not.toHaveProperty('CLOUDFLARE_API_TOKEN');
    expect(analyst.run).not.toContain('--cwd');
    expect(analyst.run).not.toContain('--prod');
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

  test('provisions Gateway usage auth and a scoped Proxy Consumer trace append token', () => {
    const configure = preview.jobs['deploy-convex'].steps.find(
      (step) => step.name === 'Configure Convex query tracing',
    );
    const workers = preview.jobs.preview.steps.find(
      (step) => step.name === 'Deploy Convex-backed Preview Workers',
    );
    expect(workers.env.USAGE_SYNC_SECRET).toBe(configure.env.USAGE_SYNC_SECRET);
    expect(workers.env.BODY_ENCRYPTION_ROOT_KEY).toBe('${{ secrets.BODY_ENCRYPTION_ROOT_KEY }}');
    expect(workers.run).toContain(
      'cd apps/proxy && bunx wrangler deploy --env preview --secrets-file "$proxy_secrets_file"',
    );
    expect(workers.run).toContain(
      'cd apps/proxy-consumer && bunx wrangler deploy --env preview --secrets-file "$proxy_consumer_secrets_file"',
    );
    expect(workers.run).toContain(
      'node scripts/ci/configure-proxy-tinybird-token.mjs "$proxy_consumer_secrets_file"',
    );
    expect(workers.run).toContain(
      `printf 'BODY_ACCESS_JWT_SECRET=%s\\nBODY_ENCRYPTION_ROOT_KEY=%s\\n' "$BODY_ACCESS_JWT_SECRET" "$BODY_ENCRYPTION_ROOT_KEY" > "$api_secrets_file"`,
    );
    expect(workers.run).not.toContain(
      '"$BODY_ENCRYPTION_ROOT_KEY" >> "$proxy_consumer_secrets_file"',
    );
  });

  test('aligns Preview Web runtime authentication with the configured Auth0 application', () => {
    const steps = preview.jobs.preview.steps;
    const configure = steps.find((step) => step.name === 'Configure Web Preview authentication');
    expect(configure.env.AUTH0_CLIENT_ID).toBe('${{ vars.NEXT_PUBLIC_AUTH0_CLIENT_ID }}');
    expect(configure.env.AUTH0_DOMAIN).toBe('${{ vars.NEXT_PUBLIC_AUTH0_DOMAIN }}');
    const configureConvex = preview.jobs['deploy-convex'].steps.find(
      (step) => step.name === 'Configure Convex query tracing',
    );
    expect(configureConvex.env.AUTH0_CLIENT_ID).toBe(configure.env.AUTH0_CLIENT_ID);
    expect(configureConvex.env.AUTH0_DOMAIN).toBe(configure.env.AUTH0_DOMAIN);
    for (const name of ['AUTH0_CLIENT_ID', 'AUTH0_DOMAIN']) {
      const setCommand = `convex env set --preview-name "$BRANCH_NAME" ${name} "$${name}"`;
      expect(configureConvex.run).toContain(setCommand);
      expect(configureConvex.run.indexOf(setCommand)).toBeLessThan(
        configureConvex.run.indexOf('convex deploy --preview-name "$BRANCH_NAME"'),
      );
    }
    for (const name of ['AUTH0_CLIENT_SECRET', 'AUTH0_SECRET', 'BODY_ACCESS_JWT_SECRET']) {
      expect(configure.env[name]).toBe(`\${{ secrets.${name} }}`);
    }
    expect(configure.run).toContain('if (!value) throw new Error');
    expect(configure.run).toContain('wrangler secret bulk "$web_secrets_file" --env preview');
    expect(steps.indexOf(configure)).toBeLessThan(
      steps.findIndex((step) => step.name === 'Deploy Web Preview'),
    );
  });

  test('resolves an open same-repository PR to its immutable head', async () => {
    const outputs = {};
    const failures = [];
    await resolvePreview(
      {
        rest: {
          pulls: {
            get: async ({ owner, repo, pull_number }) => {
              expect({ owner, repo, pull_number }).toEqual({
                owner: 'zaks-io',
                repo: 'trace-flow',
                pull_number: 123,
              });
              return {
                data: {
                  state: 'open',
                  head: {
                    ref: 'security-fix',
                    sha: '0123456789abcdef',
                    repo: { full_name: 'zaks-io/trace-flow' },
                  },
                },
              };
            },
          },
        },
      },
      { repo: { owner: 'zaks-io', repo: 'trace-flow' } },
      {
        setFailed: (message) => failures.push(message),
        setOutput: (key, value) => (outputs[key] = value),
      },
      { env: { PR_NUMBER: '123' } },
    );

    expect(failures).toEqual([]);
    expect(outputs).toEqual({ head_ref: 'security-fix', head_sha: '0123456789abcdef' });
  });

  test.each([
    ['closed', 'zaks-io/trace-flow'],
    ['open', 'contributor/trace-flow'],
  ])('rejects a PR with state %s from %s', async (state, fullName) => {
    const outputs = {};
    const failures = [];
    await resolvePreview(
      {
        rest: {
          pulls: {
            get: async () => ({
              data: {
                state,
                head: { ref: 'unsafe', sha: 'badc0de', repo: { full_name: fullName } },
              },
            }),
          },
        },
      },
      { repo: { owner: 'zaks-io', repo: 'trace-flow' } },
      {
        setFailed: (message) => failures.push(message),
        setOutput: (key, value) => (outputs[key] = value),
      },
      { env: { PR_NUMBER: '123' } },
    );

    expect(failures).toHaveLength(1);
    expect(outputs).toEqual({});
  });

  test('credentialed jobs use the authorized SHA without checkout credentials', () => {
    for (const name of ['deploy-convex', 'preview']) {
      const job = preview.jobs[name];
      expect(job.needs).toContain('prepare');
      const checkout = job.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
      expect(checkout.with.ref).toBe('${{ needs.prepare.outputs.head_sha }}');
      expect(checkout.with['persist-credentials']).toBe(false);
    }

    expect(
      preview.jobs.comment.steps.some((step) => step.uses?.startsWith('actions/checkout@')),
    ).toBe(false);
  });

  test('pins preview Agent Ingest resources outside PR-controlled configuration', () => {
    expect(preview.env.PREVIEW_COLLECTOR_CREDS_NAMESPACE_ID).toBe(
      '422b54e456c7446ea5ba4f9ef9a8c84e',
    );
    expect(preview.env.PREVIEW_AGENT_DELIVERY_BUCKET).toBe('trace-flow-agent-deliveries-dev');

    for (const jobName of ['deploy-convex', 'preview']) {
      const steps = preview.jobs[jobName].steps;
      const verify = steps.find((step) => step.name === 'Verify Preview resource isolation');
      const installIndex = steps.findIndex((step) => step.name === 'Install dependencies');
      expect(steps.indexOf(verify)).toBeLessThan(installIndex);
      expect(verify.run).toContain('import agentIngestConfig');
      expect(verify.run).toContain('Agent Ingest Preview namespace mismatch');
      expect(verify.run).toContain('Agent delivery Preview bucket mismatch');
    }
  });

  test('executes the Preview resource isolation check against Wrangler JSONC', () => {
    const verify = preview.jobs['deploy-convex'].steps.find(
      (step) => step.name === 'Verify Preview resource isolation',
    );
    const result = Bun.spawnSync({
      cmd: ['bash', '-euo', 'pipefail', '-c', verify.run],
      cwd: new URL('../..', import.meta.url).pathname,
      env: {
        ...process.env,
        PREVIEW_API_KEYS_NAMESPACE_ID: preview.env.PREVIEW_API_KEYS_NAMESPACE_ID,
        PREVIEW_COLLECTOR_CREDS_NAMESPACE_ID: preview.env.PREVIEW_COLLECTOR_CREDS_NAMESPACE_ID,
        PREVIEW_AGENT_DELIVERY_BUCKET: preview.env.PREVIEW_AGENT_DELIVERY_BUCKET,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });

    expect(result.exitCode).toBe(0);
  });

  test('fails before deploying when Preview proxy keys target another namespace', () => {
    const verify = preview.jobs['deploy-convex'].steps.find(
      (step) => step.name === 'Verify Preview resource isolation',
    );
    const result = Bun.spawnSync({
      cmd: ['bash', '-euo', 'pipefail', '-c', verify.run],
      cwd: new URL('../..', import.meta.url).pathname,
      env: {
        ...process.env,
        PREVIEW_API_KEYS_NAMESPACE_ID: 'wrong-namespace',
        PREVIEW_COLLECTOR_CREDS_NAMESPACE_ID: preview.env.PREVIEW_COLLECTOR_CREDS_NAMESPACE_ID,
        PREVIEW_AGENT_DELIVERY_BUCKET: preview.env.PREVIEW_AGENT_DELIVERY_BUCKET,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain('Proxy Preview namespace mismatch');
  });

  test('fails the Preview resource isolation check on a trusted resource mismatch', () => {
    const verify = preview.jobs['deploy-convex'].steps.find(
      (step) => step.name === 'Verify Preview resource isolation',
    );
    const result = Bun.spawnSync({
      cmd: ['bash', '-euo', 'pipefail', '-c', verify.run],
      cwd: new URL('../..', import.meta.url).pathname,
      env: {
        ...process.env,
        PREVIEW_API_KEYS_NAMESPACE_ID: preview.env.PREVIEW_API_KEYS_NAMESPACE_ID,
        PREVIEW_COLLECTOR_CREDS_NAMESPACE_ID: 'wrong-namespace',
        PREVIEW_AGENT_DELIVERY_BUCKET: preview.env.PREVIEW_AGENT_DELIVERY_BUCKET,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });

    expect(result.exitCode).not.toBe(0);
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

  test('maps the dedicated delivery key to both Workers and scoped tokens to the consumer', () => {
    const configure = deploy.jobs['prepare-agent-delivery'].steps.find(
      (step) => step.name === 'Configure scoped Tinybird and delivery encryption secrets',
    );
    expect(configure.env.BODY_ENCRYPTION_ROOT_KEY).toBe(
      '${{ secrets.AGENT_DELIVERY_ENCRYPTION_ROOT_KEY }}',
    );
    expect(configure.run).toContain('apps/agent-consumer');
    expect(configure.run).toContain('apps/agent-ingest');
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

describe('affected package CI', () => {
  test('replaces only package filters and gates with the affected graph', () => {
    const filters = YAML.parse(
      ci.jobs.changes.steps.find((step) => step.id === 'filter').with.filters,
    );
    expect(Object.keys(filters).sort()).toEqual([
      'desktop',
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
    for (const step of job.steps.filter(
      (step) =>
        step.uses?.startsWith('actions/checkout@') || step.uses === './.github/actions/setup',
    )) {
      expect(step.with['fetch-depth']).toBe(0);
    }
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

  test('shared setup uses the same immutable toolchain pins as bootstrap checkout', () => {
    expect(setup.runs.using).toBe('composite');
    expect(setup.inputs['persist-credentials'].default).toBe('false');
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
    for (const delivery of [ci, deploy]) {
      for (const job of Object.values(delivery.jobs)) {
        const shared = job.steps?.findIndex((step) => step.uses === './.github/actions/setup');
        if (shared === undefined || shared < 0) continue;
        const bootstrap = job.steps
          .slice(0, shared)
          .find((step) => step.uses?.startsWith('actions/checkout@'));
        expect(bootstrap.uses).toBe(setup.runs.steps[0].uses);
        const persistence = job.steps[shared].with?.['persist-credentials'] ?? false;
        expect(persistence).toBe(bootstrap.with?.['persist-credentials'] ?? true);
      }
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
    for (const [packages, expected] of [
      [['@trace-flow/mcp'], ['architecture=false', 'mcp=true', 'web=false']],
      [['@trace-flow/web'], ['architecture=false', 'mcp=false', 'web=true']],
      [['@trace-flow/architecture'], ['architecture=true', 'mcp=false', 'web=false']],
      [[], ['architecture=false', 'mcp=false', 'web=false']],
      [['@trace-flow/proxy'], ['architecture=false', 'mcp=false', 'web=false']],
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
      expect(output).toEqual(expected);
    }
    const mapCoverage = ci.jobs.affected.steps.find(
      (step) => step.name === 'Check architecture map coverage',
    );
    expect(mapCoverage.if).toBe("steps.graph.outputs.architecture == 'false'");
    expect(mapCoverage.run.trim()).toBe('bun run --filter @trace-flow/architecture test');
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
