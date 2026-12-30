import { env } from 'cloudflare:workers';
import { createExecutionContext, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentDeliveryReference } from '@trace-flow/types';
import { priceDelivery } from '../delivery-rows';
import { emptyQueueFacts, messageFact, queueMessage } from './factories';
import { agentAnalyticsDayBounds, stageAgentDelivery } from '@trace-flow/utils';
import { MAX_COPIES_PER_REMOVAL, factRemovalReference, validateFactRemoval } from '../fact-removal';
import { TraceRecovery } from '../index';

type Row = Record<string, unknown>;

const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const copy = { sessionPk: 'fork', factPk: 'm1', keptSessionPk: 'parent', keptFactPk: 'm1' };
let table: Row[] = [];
/** Rows the lookup pipe shows, when a confirmed insert is not visible to queries yet. */
let staleTable: Row[] | null = null;
let writes: Row[][] = [];
let sent: AgentDeliveryReference[] = [];
let orgId = '';

function message(sessionPk: string, overrides: Row = {}): Row {
  return {
    OrgId: orgId,
    UserId: 'user',
    session_pk: sessionPk,
    message_pk: 'm1',
    source: 'claude',
    role: 'assistant',
    model: 'claude-opus-5-6',
    vendor_message_id: 'msg_1',
    EventAt: `${day} 10:00:00.000`,
    IngestedAt: `${day} 10:01:00.000`,
    turn_index: 1,
    input_tokens: 1,
    output_tokens: 2,
    cache_read_tokens: 3,
    cache_creation_tokens: 4,
    reasoning_tokens: 0,
    cost_usd: 0.5,
    DeliverySequence: 0,
    IsDeleted: 0,
    ContentHash: 'a'.repeat(64),
    ...overrides,
  };
}

function liveRows(rows = table): Row[] {
  const latest = new Map<string, Row>();
  for (const row of rows) {
    const key = `${String(row.session_pk)}/${String(row.message_pk)}`;
    const previous = latest.get(key);
    if (!previous || Number(row.DeliverySequence) >= Number(previous.DeliverySequence))
      latest.set(key, row);
  }
  return [...latest.values()].filter((row) => row.IsDeleted === 0);
}

const live = () => liveRows().map((row) => row.session_pk);

function service() {
  return new TraceRecovery(createExecutionContext(), {
    ...env,
    AGENT_QUEUE: {
      send: async (reference: AgentDeliveryReference) => void sent.push(reference),
    },
  } as unknown as typeof env);
}

const request = (copies = [copy], overrides: Row = {}) => ({
  category: 'messages' as const,
  day,
  reason: 'Copied by a session fork',
  copies,
  ...overrides,
});

const processNext = () => {
  const reference = sent.shift()!;
  return env.AGENT_DELIVERY.getByName(reference.key).process(reference);
};

const stats = () => env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${orgId}`).getStats({});

beforeEach(() => {
  orgId = `test-${crypto.randomUUID()}`;
  table = [message('parent'), message('fork')];
  staleTable = null;
  writes = [];
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v0/pipes/agent_fact_removal_rows.json') {
        const body = init!.body as URLSearchParams;
        const facts = body.get('fact_pks')!.split(',');
        const requested = new Set(
          body
            .get('session_pks')!
            .split(',')
            .map((session, index) => `${session}/${facts[index]}`),
        );
        return Response.json({
          data: liveRows(staleTable ?? table).filter(
            (row) =>
              row.OrgId === body.get('org_id') &&
              String(row.EventAt).startsWith(body.get('day')!) &&
              requested.has(`${String(row.session_pk)}/${String(row.message_pk)}`),
          ),
        });
      }
      if (url.pathname === '/v0/events') {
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

describe('copied fact removal', () => {
  it('deletes only the listed copy and republishes its day', async () => {
    const status = await service().removeCopiedFacts(orgId, request());
    expect(status).toMatchObject({ phase: 'registered', refused: null });
    expect(live()).toEqual(['parent', 'fork']);

    await expect(processNext()).resolves.toBe('complete');

    expect(live()).toEqual(['parent']);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toHaveLength(1);
    expect(writes[0]![0]).toMatchObject({
      session_pk: 'fork',
      message_pk: 'm1',
      EventAt: `${day} 10:00:00.000`,
      DeliverySequence: status.revision,
      IsDeleted: 1,
    });
    expect(writes[0]![0]!.ContentHash).not.toBe('a'.repeat(64));
    expect(await stats()).toMatchObject({ activeDeliveries: 0, dirtyDays: 1, dirtyDayLinks: 0 });
    expect(await env.AGENT_DELIVERIES.head(status.reference.key)).toBeNull();
  });

  it('keeps a removed copy deleted on an identical resend and restores changed content', async () => {
    const fact = messageFact({
      session_pk: 'fork',
      message_pk: 'm1',
      event_at: Date.parse(`${day}T10:00:00Z`),
    });
    const upload = queueMessage({
      enqueued_at: Date.now(),
      facts: { ...emptyQueueFacts(), messages: [fact] },
    });
    upload.tenancy.org_id = orgId;
    const original = await priceDelivery(upload, 1, Date.now() + 60_000, env.MODEL_PRICING);
    const hash = (original.rows.messages[0] as Row).ContentHash;
    Object.assign(table[1]!, { DeliverySequence: 1, ContentHash: hash });
    const transport = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (new URL(String(input)).pathname.endsWith('/agent_fact_identity_day_batch.json')) {
        // The index materializes only live rows, so it still shows the pre-removal hash.
        return Response.json({
          data: [
            {
              Category: 'messages',
              FactIdentity: `${orgId}\x1ffork\x1fm1`,
              EventDay: day,
              DeliverySequence: 1,
              ContentHash: hash,
              IngestedAt: table[1]!.IngestedAt,
            },
          ],
        });
      }
      return transport(input, init);
    });
    async function resend() {
      const staged = await stageAgentDelivery({
        storage: env.AGENT_DELIVERIES,
        message: upload,
        encryption: { rootKeyBase64: env.BODY_ENCRYPTION_ROOT_KEY },
      });
      const host = env.AGENT_DELIVERY.getByName(staged.key);
      const revision = await host.register(staged, [day]);
      if (!revision) throw new Error('Expected a registered resend');
      await expect(host.process({ ...staged, delivery_revision: revision })).resolves.toBe(
        'complete',
      );
    }
    await service().removeCopiedFacts(orgId, request());
    await expect(processNext()).resolves.toBe('complete');
    await resend();
    expect(writes).toHaveLength(1);
    expect(live()).toEqual(['parent']);
    fact.output_tokens += 1;
    await resend();
    expect(writes).toHaveLength(2);
    expect(live()).toEqual(['parent', 'fork']);
  });

  it('returns the same delivery for a repeated request', async () => {
    const first = await service().removeCopiedFacts(orgId, request());
    const second = await service().removeCopiedFacts(orgId, request());
    expect(second).toEqual(first);
    expect(sent).toHaveLength(1);
    await processNext();
    expect(await service().removeCopiedFacts(orgId, request())).toMatchObject({
      phase: 'complete',
      refused: null,
    });
    expect(sent).toHaveLength(0);
    expect(writes).toHaveLength(1);
  });

  it('treats reordered fields and a simultaneous request as the same removal', async () => {
    const reordered = Object.fromEntries(Object.entries(copy).reverse()) as typeof copy;
    const first = await factRemovalReference(
      orgId,
      validateFactRemoval(request(), Date.now()),
      Date.now(),
    );
    const removal = validateFactRemoval(request([reordered]), Date.now());
    const second = await factRemovalReference(orgId, removal, Date.now() + 5);
    expect(second.key).toBe(first.key);
    const host = env.AGENT_DELIVERY.getByName(first.key);
    const registered = await host.registerRemoval(first, removal);
    expect(await host.registerRemoval(second, removal)).toEqual(registered);
    expect(registered.reference).toEqual(first);
  });

  it('checks without writing or registering anything', async () => {
    const before = await stats();
    expect(await service().checkFactRemoval(orgId, request())).toEqual({
      copies: 1,
      refused: null,
    });
    table = [message('fork')];
    expect(await service().checkFactRemoval(orgId, request())).toEqual({
      copies: 1,
      refused: [{ index: 0, reason: 'the original is not live on this day' }],
    });
    expect(sent).toHaveLength(0);
    expect(writes).toHaveLength(0);
    expect(await stats()).toEqual(before);
  });

  it('refuses the whole list when one entry has no matching original', async () => {
    table.push(message('fork', { message_pk: 'm2', vendor_message_id: 'msg_2' }));
    const status = await service().removeCopiedFacts(
      orgId,
      request([copy, { ...copy, factPk: 'm2' }]),
    );
    expect(status).toMatchObject({
      phase: 'refused',
      revision: null,
      refused: [{ index: 1, reason: 'vendor_message_id differs from the original' }],
    });
    expect(sent).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  it.each([
    ['visible', 'the original is not live on this day'],
    ['not visible yet', 'the original was already removed'],
  ])('keeps one side of a pair when the first deletion is %s', async (visibility, reason) => {
    if (visibility !== 'visible') staleTable = [...table];
    await service().removeCopiedFacts(orgId, request());
    const reversed = { ...copy, sessionPk: 'parent', keptSessionPk: 'fork' };
    // Both pass the first check because neither has been written yet.
    const second = await service().removeCopiedFacts(orgId, request([reversed]));
    expect(second.phase).toBe('registered');
    const [first, last] = sent;
    await env.AGENT_DELIVERY.getByName(first!.key).process(first!);
    await env.AGENT_DELIVERY.getByName(last!.key).process(last!);

    expect(live()).toEqual(['parent']);
    expect(writes).toHaveLength(1);
    expect(await service().removeCopiedFacts(orgId, request([reversed]))).toMatchObject({
      phase: 'refused',
      refused: [{ index: 0, reason }],
    });
    // The refused delivery releases its place, so later uploads continue.
    expect(await stats()).toMatchObject({ activeDeliveries: 0 });
  });

  it('finishes an interrupted removal from its stored plan', async () => {
    await service().removeCopiedFacts(orgId, request());
    const transport = vi.mocked(fetch).getMockImplementation()!;
    let interrupted = false;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname.endsWith('/agent_delivery_receipt.json'))
        return Response.json({
          data: writes.flat().map((row) => ({
            FactIdentity: `${orgId}\x1f${String(row.session_pk)}\x1f${String(row.message_pk)}`,
            EventDay: day,
            IsDeleted: 1,
            ContentHash: row.ContentHash,
          })),
        });
      const response = await transport(input, init);
      if (pathname !== '/v0/events' || interrupted) return response;
      interrupted = true;
      return Response.json({}, { status: 202 });
    });
    const reference = sent[0]!;
    const host = env.AGENT_DELIVERY.getByName(reference.key);
    await runInDurableObject(host, async (instance) => {
      await expect(instance.process(reference)).rejects.toThrow();
      await expect(instance.process(reference)).resolves.toBe('complete');
    });
    expect(writes).toHaveLength(1);
    expect(live()).toEqual(['parent']);
    expect(await service().removeCopiedFacts(orgId, request())).toMatchObject({
      phase: 'complete',
      refused: null,
    });
  });

  /** Commits an upload whose rows the lookup may not show yet. */
  async function upload(uploadDay = day) {
    const coordinator = env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${orgId}`);
    const now = Date.now();
    const delivery = {
      deliveryId: `agent-deliveries/${orgId}/${crypto.randomUUID()}`,
      payloadSha256: 'b'.repeat(64),
    };
    await coordinator.reserve({
      ...delivery,
      dirtyDays: [uploadDay],
      createdAtMs: now,
      expiresAtMs: now + 86_400_000,
    });
    await coordinator.complete(delivery);
  }

  const settleUploads = () =>
    runInDurableObject(
      env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${orgId}`),
      (_instance, state) => {
        state.storage.sql.exec('UPDATE day_uploads SET written_at_ms = 1');
      },
    );

  const recentUpload = {
    index: null,
    reason: 'this day received an upload in the last 15 minutes',
  };

  it('waits for a recent upload to the same day to settle', async () => {
    const otherDay = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    await upload(otherDay);
    expect(await service().checkFactRemoval(orgId, request())).toMatchObject({ refused: null });
    await upload();
    expect(await service().checkFactRemoval(orgId, request())).toMatchObject({
      refused: [recentUpload],
    });
    // Nothing is registered, so the same request works once the day settles.
    expect(await service().removeCopiedFacts(orgId, request())).toMatchObject({
      phase: 'refused',
      revision: null,
      refused: [recentUpload],
    });
    await settleUploads();
    await service().removeCopiedFacts(orgId, request());
    await expect(processNext()).resolves.toBe('complete');
    expect(live()).toEqual(['parent']);
  });

  it('refuses when an upload ahead of it commits to the same day', async () => {
    const coordinator = env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${orgId}`);
    const now = Date.now();
    const ahead = { deliveryId: `agent-deliveries/${orgId}/ahead`, payloadSha256: 'b'.repeat(64) };
    await coordinator.reserve({
      ...ahead,
      dirtyDays: [day],
      createdAtMs: now,
      expiresAtMs: now + 86_400_000,
    });
    await service().removeCopiedFacts(orgId, request());
    await coordinator.complete(ahead);
    await expect(processNext()).resolves.toBe('complete');
    expect(writes).toHaveLength(0);
    expect(await service().removeCopiedFacts(orgId, request())).toMatchObject({
      phase: 'refused',
      refused: [recentUpload],
    });
  });

  it('does not make later removals wait for earlier ones', async () => {
    await service().removeCopiedFacts(orgId, request());
    await processNext();
    table.push(
      message('parent', { message_pk: 'm2', vendor_message_id: 'msg_2' }),
      message('fork', { message_pk: 'm2', vendor_message_id: 'msg_2' }),
    );
    const next = { ...copy, factPk: 'm2', keptFactPk: 'm2' };
    expect(await service().checkFactRemoval(orgId, request([next]))).toMatchObject({
      refused: null,
    });
  });

  it('removes a prompt only with a copied response from the same two sessions', async () => {
    const prompt = { message_pk: 'u1', role: 'user', model: '' };
    table.push(
      message('parent', { ...prompt, vendor_message_id: 'uuid-1' }),
      message('fork', { ...prompt, vendor_message_id: 'uuid-2' }),
      message('unrelated', { ...prompt, vendor_message_id: 'uuid-3' }),
    );
    const promptCopy = { ...copy, factPk: 'u1', keptFactPk: 'u1' };
    const reason = 'a prompt needs a copied response from the same two sessions in this request';
    expect(await service().checkFactRemoval(orgId, request([promptCopy]))).toMatchObject({
      refused: [{ index: 0, reason }],
    });
    expect(
      await service().checkFactRemoval(
        orgId,
        request([copy, { ...promptCopy, sessionPk: 'unrelated' }]),
      ),
    ).toMatchObject({ refused: [{ index: 1, reason }] });
    expect(await service().checkFactRemoval(orgId, request([promptCopy, copy]))).toMatchObject({
      refused: null,
    });
  });

  it('removes nothing once organization erasure starts', async () => {
    staleTable = [...table];
    await service().removeCopiedFacts(orgId, request());
    const reversed = { ...copy, sessionPk: 'parent', keptSessionPk: 'fork' };
    await service().removeCopiedFacts(orgId, request([reversed]));
    await processNext();
    await env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${orgId}`).beginErasure({});
    await expect(processNext()).resolves.toBe('complete');
    expect(live()).toEqual(['parent']);
    expect(await stats()).toMatchObject({ activeDeliveries: 0 });
  });

  it('keeps a recovery alarm when registration is interrupted', async () => {
    const reference = await factRemovalReference(orgId, request(), Date.now());
    const host = env.AGENT_DELIVERY.getByName(reference.key);
    await runInDurableObject(host, async (instance, state) => {
      const target = instance as unknown as { registerInner: () => Promise<number | null> };
      const interrupted = vi
        .spyOn(target, 'registerInner')
        .mockRejectedValueOnce(new Error('interrupted'));
      await expect(instance.registerRemoval(reference, request())).rejects.toThrow('interrupted');
      expect(await state.storage.getAlarm()).not.toBeNull();
      interrupted.mockRestore();
    });
    expect(await host.removalStatus(orgId)).toMatchObject({ revision: null });
    await runDurableObjectAlarm(host);
    expect(await host.removalStatus(orgId)).toMatchObject({ revision: 2 });
  });

  it('rejects a day that could leave retention before the removal finishes', async () => {
    const nearlyExpired = agentAnalyticsDayBounds(Date.now()).oldestDay;
    await expect(
      service().removeCopiedFacts(orgId, request([copy], { day: nearlyExpired })),
    ).rejects.toThrow('retained window');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('forgets removed facts when organization erasure starts', async () => {
    await service().removeCopiedFacts(orgId, request());
    await processNext();
    const coordinator = env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${orgId}`);
    const remembered = () =>
      runInDurableObject(
        coordinator,
        (_instance, state) =>
          state.storage.sql
            .exec<{ count: number }>('SELECT COUNT(*) AS count FROM removed_facts')
            .one().count,
      );
    expect(await remembered()).toBe(1);
    await coordinator.beginErasure({});
    expect(await remembered()).toBe(0);
  });

  it('does not remove facts from another organization', async () => {
    const other = `test-${crypto.randomUUID()}`;
    expect(await service().checkFactRemoval(other, request())).toMatchObject({
      refused: [{ index: 0, reason: 'the copy is not live on this day' }],
    });
  });

  it.each([
    ['an unsupported category', { category: 'pull_request_links' }, 'category'],
    ['an invalid day', { day: '2026-02-30' }, 'YYYY-MM-DD'],
    ['no reason', { reason: ' ' }, 'requires a reason'],
    ['an empty list', { copies: [] }, 'copies'],
    ['an unknown option', { force: true }, 'Invalid fact removal'],
    ['a repeated copy', { copies: [copy, copy] }, 'twice'],
    ['an original in the same session', { copies: [{ ...copy, keptSessionPk: 'fork' }] }, 'differ'],
    ['a key that breaks the lookup', { copies: [{ ...copy, factPk: 'a,b' }] }, 'factPk'],
    [
      'an original that is also listed',
      { copies: [copy, { ...copy, sessionPk: 'parent', keptSessionPk: 'third' }] },
      'relies on',
    ],
    [
      'too many copies',
      {
        copies: Array.from({ length: MAX_COPIES_PER_REMOVAL + 1 }, (_, index) => ({
          ...copy,
          factPk: `m${index}`,
        })),
      },
      'copies',
    ],
  ])('rejects %s', async (_label, overrides, expected) => {
    await expect(service().removeCopiedFacts(orgId, request([copy], overrides))).rejects.toThrow(
      expected,
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});
