import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const setup = path.join(repo, 'setup-worktree.sh');
const prepare = path.join(repo, 'scripts/dev/prepare-hooks.mjs');

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

function fixture(t, install) {
  const root = mkdtempSync(path.join(tmpdir(), 'trace-flow-setup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = path.join(root, 'main');
  const worktree = path.join(root, 'worktree');
  const bin = path.join(root, 'bin');
  mkdirSync(main);
  mkdirSync(bin);
  git(main, 'init', '-q');
  git(
    main,
    '-c',
    'user.name=Setup Test',
    '-c',
    'user.email=setup@example.test',
    'commit',
    '--allow-empty',
    '-qm',
    'fixture',
  );
  git(main, 'worktree', 'add', '--detach', worktree);
  writeFileSync(path.join(main, '.env.local'), 'fixture-main\n');
  writeFileSync(path.join(bin, 'bun'), `#!/bin/bash\nset -e\n${install}\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FIXTURE_ROOT: root };
  delete env.HUSKY;
  return { root, main, worktree, env };
}

function run(cwd, env, command = 'bash', args = [setup]) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

for (const sameWorktree of [true, false]) {
  test(`serializes installs ${sameWorktree ? 'within' : 'across'} worktrees`, async (t) => {
    const { root, main, worktree, env } = fixture(
      t,
      `
test "$*" = "install --frozen-lockfile"
mkdir "$FIXTURE_ROOT/install-active"
trap 'rmdir "$FIXTURE_ROOT/install-active"' EXIT
printf 'start\\n' >> "$FIXTURE_ROOT/events"
sleep 0.3
printf 'end\\n' >> "$FIXTURE_ROOT/events"`,
    );
    const results = await Promise.all([
      run(worktree, env),
      run(sameWorktree ? worktree : main, env),
    ]);
    for (const result of results) assert.equal(result.code, 0, result.output);
    assert.equal(readFileSync(path.join(root, 'events'), 'utf8'), 'start\nend\nstart\nend\n');
    assert.equal(readFileSync(path.join(worktree, '.env.local'), 'utf8'), 'fixture-main\n');
  });
}

test('preserves existing worktree environment files', async (t) => {
  const { worktree, env } = fixture(t, 'exit 0');
  writeFileSync(path.join(worktree, '.env.local'), 'fixture-worktree\n');
  const result = await run(worktree, env);
  assert.equal(result.code, 0, result.output);
  assert.equal(readFileSync(path.join(worktree, '.env.local'), 'utf8'), 'fixture-worktree\n');
});

test('failed installs stop setup and release the lock for the next run', async (t) => {
  const { root, worktree, env } = fixture(t, 'exit 42');
  const failed = await run(worktree, env);
  assert.equal(failed.code, 42, failed.output);
  assert.doesNotMatch(failed.output, /setup complete|copied/);
  writeFileSync(path.join(root, 'bin/bun'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  const retry = await run(worktree, env);
  assert.equal(retry.code, 0, retry.output);
});

test('stops a hung install with a clear error and releases the lock', async (t) => {
  const { root, worktree, env } = fixture(
    t,
    `
sleep 30 &
echo $! > "$FIXTURE_ROOT/child-pid"
wait`,
  );
  const hung = await run(worktree, { ...env, SETUP_INSTALL_TIMEOUT_SECONDS: '1' });
  assert.equal(hung.code, 124, hung.output);
  assert.match(hung.output, /bun install did not finish within 1s/);
  assert.doesNotMatch(hung.output, /setup complete|copied/);
  const child = Number(readFileSync(path.join(root, 'child-pid'), 'utf8'));
  assert.throws(() => process.kill(child, 0), { code: 'ESRCH' });
  writeFileSync(path.join(root, 'bin/bun'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  const retry = await run(worktree, { ...env, SETUP_LOCK_TIMEOUT_SECONDS: '1' });
  assert.equal(retry.code, 0, retry.output);
});

test('stops waiting for a held lock with a clear error', async (t) => {
  const { root, main, worktree, env } = fixture(
    t,
    'touch "$FIXTURE_ROOT/started"; while [ ! -e "$FIXTURE_ROOT/finish" ]; do sleep 0.05; done',
  );
  const holder = run(main, env);
  while (!existsSync(path.join(root, 'started'))) await setTimeout(20);
  const blocked = await run(worktree, { ...env, SETUP_LOCK_TIMEOUT_SECONDS: '0.5' });
  writeFileSync(path.join(root, 'finish'), '');
  assert.equal(blocked.code, 75, blocked.output);
  assert.match(blocked.output, /another worktree setup still holds/);
  assert.equal((await holder).code, 0);
});

test('a process left behind by an install does not keep the lock', async (t) => {
  const { root, worktree, env } = fixture(
    t,
    'setsid sleep 30 >/dev/null 2>&1 & echo $! > "$FIXTURE_ROOT/stray-pid"',
  );
  const first = await run(worktree, env);
  const stray = Number(readFileSync(path.join(root, 'stray-pid'), 'utf8'));
  t.after(() => process.kill(stray));
  assert.equal(first.code, 0, first.output);
  assert.doesNotThrow(() => process.kill(stray, 0));
  const next = await run(worktree, { ...env, SETUP_LOCK_TIMEOUT_SECONDS: '1' });
  assert.equal(next.code, 0, next.output);
});

test('Husky config-lock errors fail setup even with existing hooks', async (t) => {
  const { main, worktree, env } = fixture(t, 'node "$PREPARE_SCRIPT"');
  env.PREPARE_SCRIPT = prepare;
  const initial = await run(worktree, env);
  assert.equal(initial.code, 0, initial.output);
  assert.match(readFileSync(path.join(worktree, '.husky/_/pre-commit'), 'utf8'), /h/);
  writeFileSync(path.join(main, '.git/config.lock'), '');
  const failed = await run(worktree, env);
  assert.equal(failed.code, 1, failed.output);
  assert.match(failed.output, /could not lock config file/);
  assert.doesNotMatch(failed.output, /setup complete/);
});
