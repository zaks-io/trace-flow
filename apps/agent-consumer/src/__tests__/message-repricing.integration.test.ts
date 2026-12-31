import { env } from 'cloudflare:workers';
import { createExecutionContext, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentDeliveryReference } from '@trace-flow/types';
import { MESSAGES_PER_REPRICING, type MessageCursor } from '../message-repricing';
import { TraceRecovery } from '../index';

type Row = Record<string, unknown>;

const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
// $4 input, $20 output and $0.40 cache read per million tokens.
const pricing = {
  promptCostPerMillion: 4_000_000,
  completionCostPerMillion: 20_000_000,
  cacheReadCostPerMillion: 400_000,
  updatedAt: 1,
  source: 'manual' as const,
};
let table: Row[] = [];
/** Rows the lookup pipe shows, when a confirmed insert is not visible to queries yet. */
let staleTable: Row[] | null = null;
let writes: Row[][] = [];
let writesFail = false;
let sent: AgentDeliveryReference[] = [];
let orgId = '';

function message(messagePk: string, overrides: Row = {}): Row {
  return {
    OrgId: orgId,
    UserId: 'user',
    session_pk: 'session',
    message_pk: messagePk,
    source: 'codex',
    role: 'assistant',
    model: 'gpt-new',
    EventAt: `${day} 10:00:00.000`,
    IngestedAt: `${day} 10:01:00.000`,
    input_tokens: 1_000_000,
    output_tokens: 100_000,
    cache_read_tokens: 500_000,
    cache_creation_tokens: 0,
    cache_creation_5m_tokens: 0,
    cache_creation_1h_tokens: 0,
    reasoning_tokens: 0,
    token_coverage: 'full',
    cost_usd: null,
    DeliverySequence: 0,
    IsDeleted: 0,
    ContentHash: 'a'.repeat(64),
    ...overrides,
  };
}

function latestRows(rows = table): Row[] {
  const latest = new Map<string, Row>();
  for (const row of rows) latest.set(`${String(row.session_pk)}/${String(row.message_pk)}`, row);
  return [...latest.values()];
}

const costs = () => Object.fromEntries(latestRows().map((row) => [row.message_pk, row.cost_usd]));

function service() {
  return new TraceRecovery(createExecutionContext(), {
    ...env,
    AGENT_QUEUE: {
      send: async (reference: AgentDeliveryReference) => void sent.push(reference),
    },
  } as unknown as typeof env);
}

const request = (overrides: Row = {}) => ({
  day,
  source: 'codex',
  model: 'gpt-new',
  pricing,
  after: null as MessageCursor | null,
  reason: 'No price at launch',
  ...overrides,
});

const processNext = () => {
  const reference = sent.shift()!;
  return env.AGENT_DELIVERY.getByName(reference.key).process(reference);
};

const coordinator = () => env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${orgId}`);

/** Commits an upload to the day, whose rows the lookup may not show yet. */
async function upload() {
  const now = Date.now();
  const delivery = {
    deliveryId: `agent-deliveries/${orgId}/${crypto.randomUUID()}`,
    payloadSha256: 'b'.repeat(64),
  };
  await coordinator().reserve({
    ...delivery,
    dirtyDays: [day],
    createdAtMs: now,
    expiresAtMs: now + 86_400_000,
  });
  return () => coordinator().complete(delivery);
}

beforeEach(() => {
  orgId = `test-${crypto.randomUUID()}`;
  table = [
    message('m1'),
    message('m2'),
    message('priced', { cost_usd: 9 }),
    message('other-model', { model: 'gpt-other' }),
  ];
  staleTable = null;
  writes = [];
  writesFail = false;
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v0/pipes/agent_unpriced_message_rows.json') {
        const body = init!.body as URLSearchParams;
        const key = (session: unknown, messagePk: unknown) =>
          `${String(session)}/${String(messagePk)}`;
        const after = key(body.get('after_session_pk'), body.get('after_message_pk'));
        return Response.json({
          data: latestRows(staleTable ?? table)
            .filter(
              (row) =>
                row.OrgId === body.get('org_id') &&
                row.source === body.get('source') &&
                row.model === body.get('model') &&
                String(row.EventAt).startsWith(body.get('day')!) &&
                row.IsDeleted === 0 &&
                row.cost_usd === null &&
                (after === '/' || key(row.session_pk, row.message_pk) > after),
            )
            .sort((a, b) => (String(a.message_pk) < String(b.message_pk) ? -1 : 1))
            .slice(0, MESSAGES_PER_REPRICING),
        });
      }
      if (url.pathname === '/v0/pipes/agent_delivery_receipt.json')
        return Response.json({ data: [] });
      if (url.pathname === '/v0/events') {
        if (writesFail) return new Response('unavailable', { status: 503 });
        const rows = String(init?.body)
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Row);
        writes.push(rows);
        table.push(...rows);
        return Response.json({ successful_rows: rows.length, quarantined_rows: 0 });
      }
      throw new Error(`Unexpected test request ${url.pathname}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('message repricing', () => {
  it('prices only the matching messages and changes nothing else in them', async () => {
    const original = table[0]!;
    const status = await service().repriceMessages(orgId, request());
    expect(status).toMatchObject({ phase: 'registered', refused: null, totals: null });
    await expect(processNext()).resolves.toBe('complete');

    // 1M uncached input at $4, 0.5M cached at $0.40 and 0.1M output at $20.
    expect(costs()).toEqual({ m1: 6.2, m2: 6.2, priced: 9, 'other-model': null });
    expect(writes).toHaveLength(1);
    const { ContentHash, IngestedAt, ...written } = writes[0]![0]!;
    const { ContentHash: _hash, IngestedAt: _ingestedAt, ...before } = original;
    expect(written).toEqual({ ...before, cost_usd: 6.2, DeliverySequence: status.revision });
    expect(ContentHash).not.toBe(original.ContentHash);
    expect(IngestedAt).not.toBe(original.IngestedAt);
    expect(await service().repriceMessages(orgId, request())).toMatchObject({
      phase: 'complete',
      totals: { messages: 2, costUsd: 12.4, next: null },
    });
    expect(await coordinator().getStats({})).toMatchObject({ activeDeliveries: 0, dirtyDays: 1 });
  });

  it('reports the same totals without writing or registering anything', async () => {
    expect(await service().checkMessageRepricing(orgId, request())).toEqual({
      messages: 2,
      costUsd: 12.4,
      next: null,
      refused: null,
    });
    expect(sent).toHaveLength(0);
    expect(writes).toHaveLength(0);
    expect(await coordinator().getStats({})).toMatchObject({ activeDeliveries: 0, dirtyDays: 0 });
  });

  it('prices every message once across pages', async () => {
    const pks = Array.from({ length: 201 }, (_, index) => `p${String(index).padStart(3, '0')}`);
    table = pks.map((pk) => message(pk));
    await service().repriceMessages(orgId, request());
    await processNext();
    const first = await service().repriceMessages(orgId, request());
    expect(first.totals).toMatchObject({
      messages: 200,
      next: { sessionPk: 'session', messagePk: 'p199' },
    });
    // The page just written does not make the next one wait.
    await service().repriceMessages(orgId, request({ after: first.totals!.next }));
    await processNext();
    expect(writes.map((rows) => rows.length)).toEqual([200, 1]);
    expect(new Set(Object.values(costs()))).toEqual(new Set([6.2]));
  });

  it('does not price a message again while its new cost is not visible yet', async () => {
    const reason = 'a message on this page was repriced in the last 15 minutes';
    const otherRates = request({ pricing: { ...pricing, promptCostPerMillion: 1_000_000 } });
    staleTable = [...table];
    await service().repriceMessages(orgId, request());
    // Both pass the first check because neither has been written yet.
    expect(await service().repriceMessages(orgId, otherRates)).toMatchObject({
      phase: 'registered',
    });
    await processNext();
    await expect(processNext()).resolves.toBe('complete');
    expect(writes).toHaveLength(1);
    expect(costs()).toMatchObject({ m1: 6.2, m2: 6.2 });
    expect(await service().repriceMessages(orgId, otherRates)).toMatchObject({
      phase: 'refused',
      refused: reason,
    });
    expect(await service().checkMessageRepricing(orgId, otherRates)).toMatchObject({
      refused: reason,
    });
  });

  it('waits from when a delayed write finished, not from when it was planned', async () => {
    const otherRates = request({ pricing: { ...pricing, promptCostPerMillion: 1_000_000 } });
    staleTable = [...table];
    writesFail = true;
    await service().repriceMessages(orgId, request());
    const reference = sent[0]!;
    await runInDurableObject(env.AGENT_DELIVERY.getByName(reference.key), async (instance) => {
      await expect(instance.process(reference)).rejects.toThrow('503');
    });
    await runInDurableObject(coordinator(), (_instance, state) => {
      state.storage.sql.exec('UPDATE repriced_messages SET repriced_at_ms = 1');
    });
    writesFail = false;
    await expect(processNext()).resolves.toBe('complete');

    expect(writes).toHaveLength(1);
    expect(await service().repriceMessages(orgId, otherRates)).toMatchObject({
      phase: 'refused',
      refused: 'a message on this page was repriced in the last 15 minutes',
    });
    expect(costs()).toMatchObject({ m1: 6.2, m2: 6.2 });
  });

  it('writes its rows when it is retried after its messages were recorded', async () => {
    await service().repriceMessages(orgId, request());
    const reference = sent.shift()!;
    const { key: deliveryId, sha256: payloadSha256 } = reference;
    await coordinator().beginWrite({ deliveryId, payloadSha256 });
    const messageKeys = ['session\x1fm1', 'session\x1fm2'];
    expect(
      await coordinator().claimMessageRepricing({ deliveryId, payloadSha256, day, messageKeys }),
    ).toBeNull();
    await env.AGENT_DELIVERY.getByName(deliveryId).process(reference);
    expect(costs()).toMatchObject({ m1: 6.2, m2: 6.2 });
  });

  it('is complete without a delivery when nothing is left to price', async () => {
    table = [message('priced', { cost_usd: 9 })];
    expect(await service().repriceMessages(orgId, request())).toMatchObject({
      phase: 'complete',
      revision: null,
      totals: { messages: 0, costUsd: 0, next: null },
    });
    expect(sent).toHaveLength(0);
  });

  it('waits for a recent upload to the same day to settle', async () => {
    const reason = 'this day received an upload in the last 15 minutes';
    await (
      await upload()
    )();
    expect(await service().checkMessageRepricing(orgId, request())).toMatchObject({
      refused: reason,
    });
    expect(await service().repriceMessages(orgId, request())).toMatchObject({
      phase: 'refused',
      revision: null,
      refused: reason,
    });
    await runInDurableObject(coordinator(), (_instance, state) => {
      state.storage.sql.exec('UPDATE day_uploads SET written_at_ms = 1');
    });
    await service().repriceMessages(orgId, request());
    await processNext();
    expect(costs()).toMatchObject({ m1: 6.2 });
  });

  it('writes nothing when an upload ahead of it commits to the same day', async () => {
    const commit = await upload();
    await service().repriceMessages(orgId, request());
    await commit();
    await expect(processNext()).resolves.toBe('complete');
    expect(writes).toHaveLength(0);
    expect(await service().repriceMessages(orgId, request())).toMatchObject({
      phase: 'refused',
      totals: null,
    });
    // The refused delivery releases its place, so later uploads continue.
    expect(await coordinator().getStats({})).toMatchObject({ activeDeliveries: 0 });
  });

  it.each([
    [
      'was removed',
      (storage: DurableObjectStorage) =>
        void storage.sql.exec(
          'INSERT INTO removed_facts VALUES (?, ?)',
          'messages\x1fsession\x1fm1',
          Date.now(),
        ),
    ],
    ['belongs to an organization being erased', null],
  ])('does not bring back a message that %s', async (_label, prepare) => {
    await service().repriceMessages(orgId, request());
    if (prepare)
      await runInDurableObject(coordinator(), (_instance, state) => prepare(state.storage));
    else await coordinator().beginErasure({});
    await expect(processNext()).resolves.toBe('complete');
    expect(writes).toHaveLength(0);
    // The check reports it too, so an operator never approves totals that cannot be stored.
    expect((await service().checkMessageRepricing(orgId, request())).refused).not.toBeNull();
  });

  it('continues from its alarm when registration is interrupted', async () => {
    await service().repriceMessages(orgId, request());
    const host = env.AGENT_DELIVERY.getByName(sent[0]!.key);
    await runInDurableObject(host, async (_instance, state) => {
      const receipt = (await state.storage.get<Row>('receipt'))!;
      delete receipt.revision;
      await state.storage.put('receipt', receipt);
    });
    expect(await host.repricingStatus(orgId)).toMatchObject({ revision: null });
    await runDurableObjectAlarm(host);
    expect(await host.repricingStatus(orgId)).toMatchObject({
      revision: sent[0]!.delivery_revision,
    });
  });

  it.each([
    ['another source', { source: 'llm' }, 'source'],
    ['no model', { model: ' ' }, 'requires a model'],
    ['no reason', { reason: '' }, 'requires a reason'],
    ['an invalid day', { day: '2026-02-30' }, 'YYYY-MM-DD'],
    ['no pricing', { pricing: null }, 'Invalid model pricing record'],
    ['a negative rate', { pricing: { ...pricing, promptCostPerMillion: -1 } }, 'nonnegative'],
    ['an incomplete cursor', { after: { sessionPk: 's' } }, 'message cursor'],
    ['an unknown option', { force: true }, 'message repricing'],
  ])('rejects %s', async (_label, overrides, expected) => {
    await expect(service().repriceMessages(orgId, request(overrides))).rejects.toThrow(expected);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a lookup that returns a message it did not ask for', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({ data: [message('m1', { model: 'gpt-other' })] }),
    );
    await expect(service().repriceMessages(orgId, request())).rejects.toThrow('Unexpected');
    expect(sent).toHaveLength(0);
  });
});
