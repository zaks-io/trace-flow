import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridge, repriceGroup } from './reprice.mjs';
import worker from './worker.mjs';

const group = {
  day: '2026-07-01',
  source: 'codex',
  model: 'gpt-test',
  pricing: { prompt: 1, completion: 2 },
  reason: 'Launch price',
};
const cursor = { sessionPk: 's1', messagePk: 'm1' };
const pages = [
  { messages: 200, costUsd: 1.5, next: cursor },
  { messages: 3, costUsd: 0.25, next: null },
];

/** The real bridge in front of a consumer that finishes each delivery on its second request. */
function consumer() {
  const calls = [];
  const seen = new Set();
  const page = (options) => pages[options.after === null ? 0 : 1];
  const env = {
    AGENT_RECOVERY: {
      checkMessageRepricing: async (orgId, options) => {
        calls.push({ method: 'check', orgId, options });
        return { ...page(options), refused: null };
      },
      repriceMessages: async (orgId, options) => {
        calls.push({ method: 'reprice', orgId, options });
        const key = JSON.stringify(options);
        if (seen.has(key)) return { phase: 'complete', refused: null, totals: page(options) };
        seen.add(key);
        return { phase: 'registered', refused: null, totals: null };
      },
    },
  };
  const fetcher = (url, init) => worker.fetch(new Request(url, init), env);
  return { call: bridge('http://127.0.0.1:8799', 'org-test', fetcher), calls };
}

test('a check reads every page and changes nothing', async () => {
  const { call, calls } = consumer();
  assert.deepEqual(await repriceGroup(call, group, { apply: false }), {
    messages: 203,
    costUsd: 1.75,
  });
  assert.deepEqual(calls, [
    { method: 'check', orgId: 'org-test', options: { ...group, after: null } },
    { method: 'check', orgId: 'org-test', options: { ...group, after: cursor } },
  ]);
});

test('applying waits for each page before starting the next', async () => {
  const { call, calls } = consumer();
  let pauses = 0;
  const pause = async () => void (pauses += 1);
  assert.deepEqual(await repriceGroup(call, group, { apply: true, pause }), {
    messages: 203,
    costUsd: 1.75,
  });
  assert.deepEqual(
    calls.map(({ method, options }) => [method, options.after]),
    [
      ['reprice', null],
      ['reprice', null],
      ['reprice', cursor],
      ['reprice', cursor],
    ],
  );
  assert.equal(pauses, 2);
});

test('a refused page stops the run', async () => {
  const call = async () => ({ phase: 'refused', refused: 'recent upload', totals: null });
  await assert.rejects(repriceGroup(call, group, { apply: true }), /gpt-test refused: recent/);
});

test('a delivery that never finishes stops the run', async () => {
  const call = async () => ({ phase: 'registered', refused: null, totals: null });
  let clock = 0;
  const options = { apply: true, pause: async () => void (clock += 60_000), now: () => clock };
  await assert.rejects(repriceGroup(call, group, options), /still registered/);
});

test('the bridge refuses to reprice without confirmation', async () => {
  const response = await worker.fetch(
    new Request('http://127.0.0.1:8799/repriceMessages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pipeline: 'agent', shardId: 'org-test', options: group }),
    }),
    { AGENT_RECOVERY: { repriceMessages: () => assert.fail('must not call') } },
  );
  assert.equal(response.status, 400);
});
