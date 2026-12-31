import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const POLL_MS = 3_000;
/** A snapshot generation can hold deliveries for several minutes. */
const MAX_WAIT_MS = 30 * 60_000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Calls one method of the local recovery bridge in worker.mjs. */
export function bridge(baseUrl, orgId, fetcher = fetch) {
  return async (method, options) => {
    const response = await fetcher(new URL(method, baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pipeline: 'agent',
        shardId: orgId,
        options,
        ...(method === 'repriceMessages' && { confirm: 'apply-recovery' }),
      }),
    });
    if (!response.ok) throw new Error(`${method} failed: ${await response.text()}`);
    return response.json();
  };
}

/** Repeating the same request returns its status, so this also resumes an interrupted run. */
async function applyPage(call, options, { pause, now }) {
  const deadline = now() + MAX_WAIT_MS;
  for (;;) {
    const status = await call('repriceMessages', options);
    if (status.phase === 'complete' || status.phase === 'refused') return status;
    if (now() >= deadline) throw new Error(`Repricing is still ${status.phase}; run this again`);
    await pause(POLL_MS);
  }
}

/** Pages through one day, source and model. Returns what it priced, or would price. */
export async function repriceGroup(call, group, { apply, pause = wait, now = Date.now }) {
  let messages = 0;
  let costUsd = 0;
  let after = null;
  do {
    const options = { ...group, after };
    const page = apply
      ? await applyPage(call, options, { pause, now })
      : await call('checkMessageRepricing', options);
    if (page.refused !== null)
      throw new Error(`${group.day} ${group.source} ${group.model} refused: ${page.refused}`);
    const totals = apply ? page.totals : page;
    messages += totals.messages;
    costUsd += totals.costUsd;
    after = totals.next;
  } while (after !== null);
  return { messages, costUsd };
}

async function main() {
  const { values } = parseArgs({
    options: {
      plan: { type: 'string' },
      url: { type: 'string', default: 'http://127.0.0.1:8799' },
      apply: { type: 'boolean', default: false },
    },
  });
  if (!values.plan) throw new Error('Pass --plan <file>');
  const { orgId, reason, groups } = JSON.parse(await readFile(values.plan, 'utf8'));
  const call = bridge(values.url, orgId);
  let messages = 0;
  let costUsd = 0;
  for (const { day, source, model, pricing } of groups) {
    const group = { day, source, model, pricing, reason };
    const priced = await repriceGroup(call, group, { apply: values.apply });
    messages += priced.messages;
    costUsd += priced.costUsd;
    console.log([day, source, model, priced.messages, priced.costUsd.toFixed(6)].join('\t'));
  }
  console.log(
    `${values.apply ? 'Priced' : 'Would price'} ${messages} messages for $${costUsd.toFixed(2)}`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
