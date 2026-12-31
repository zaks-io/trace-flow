import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { sha256Hex, stageAgentDelivery } from '@trace-flow/utils';
import { afterEach, expect, it, vi } from 'vitest';
import { AgentDelivery } from '../agent-delivery';
import { priceDelivery } from '../delivery-rows';
import { CATEGORIES, ROW_IDENTITY_FIELDS, factPartitionKey, rowIdentity } from '../facts';
import {
  capabilitySnapshotFact,
  fileEventFact,
  messageFact,
  pullRequestLinkFact,
  queueMessage,
  reviewUnitAttributionFact,
  toolEventFact,
} from './factories';

const now = Date.now();
const yesterday = now - 86_400_000;
const today = new Date(now).toISOString().slice(0, 10);
const previousDay = new Date(yesterday).toISOString().slice(0, 10);

function source() {
  const message = queueMessage({
    enqueued_at: now,
    facts: {
      messages: [
        messageFact({ event_at: yesterday }),
        messageFact({ message_pk: 'm2', event_at: now }),
      ],
      tool_events: [toolEventFact({ event_at: yesterday })],
      file_events: [fileEventFact({ event_at: yesterday })],
      capability_snapshots: [capabilitySnapshotFact({ event_at: yesterday })],
      pull_request_links: [pullRequestLinkFact({ event_at: yesterday })],
      review_unit_attributions: [reviewUnitAttributionFact({ decided_at: yesterday })],
    },
  });
  message.tenancy.org_id = `resend-${crypto.randomUUID()}`;
  return message;
}

async function register(message: ReturnType<typeof source>) {
  const staged = await stageAgentDelivery({
    storage: env.AGENT_DELIVERIES,
    message,
    encryption: { rootKeyBase64: env.BODY_ENCRYPTION_ROOT_KEY },
  });
  const host = env.AGENT_DELIVERY.getByName(staged.key);
  const revision = await host.register(staged, [previousDay, today]);
  if (revision === null) throw new Error('Expected delivery registration');
  const coordinator = env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${staged.org_id}`);
  return { host, coordinator, reference: { ...staged, delivery_revision: revision } };
}

type Row = Record<string, unknown>;

async function previousFacts(message: ReturnType<typeof source>, ambiguous = true) {
  const { rows } = await priceDelivery(
    { ...message, enqueued_at: now - 60_000 },
    1,
    now + 60_000,
    env.MODEL_PRICING,
  );
  const index = CATEGORIES.flatMap((category) =>
    rows[category].map((row) => ({
      Category: category,
      FactIdentity: rowIdentity(row, ROW_IDENTITY_FIELDS[category]),
      EventDay: factPartitionKey(category, row),
      DeliverySequence: 1,
      ContentHash: (row as Row).ContentHash,
      IngestedAt: (row as Row).IngestedAt,
    })),
  );
  const lookup = vi.fn(() => Response.json({ data: index }));
  const inserts: Row[][] = [];
  const receipt = vi.fn(() =>
    Response.json({
      data: inserts.flat().map((row) => ({
        FactIdentity: rowIdentity(row, ROW_IDENTITY_FIELDS.messages),
        EventDay: factPartitionKey('messages', row),
        IsDeleted: row.IsDeleted,
        ContentHash: row.ContentHash,
      })),
    }),
  );
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/agent_fact_identity_day_batch.json')) return lookup();
    if (url.pathname.endsWith('/agent_delivery_receipt.json')) return receipt();
    if (url.pathname === '/v0/events') {
      inserts.push(
        String(init?.body)
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Row),
      );
      // Exercise receipt recovery after an insert with an ambiguous response.
      return ambiguous
        ? Response.json({}, { status: 202 })
        : Response.json({ successful_rows: inserts.at(-1)!.length, quarantined_rows: 0 });
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });
  return { rows, index, inserts, lookup, receipt };
}

afterEach(() => vi.restoreAllMocks());

it('completes an unchanged resend across all categories and wakes the next delivery without a snapshot', async () => {
  const message = source();
  const { lookup, inserts, receipt } = await previousFacts(message);
  const { host, coordinator, reference } = await register(message);
  const next = await register({ ...message, enqueued_at: now + 1 });
  const send = vi.fn(async () => undefined);
  await runInDurableObject(host, async (_instance, state) => {
    const delivery = new AgentDelivery(state, {
      ...env,
      AGENT_QUEUE: { send } as unknown as typeof env.AGENT_QUEUE,
    });
    await expect(delivery.process(reference)).resolves.toBe('complete');
    expect(await state.storage.get('receipt')).toMatchObject({
      phase: 'complete',
      plannedDirtyDays: [],
      categories: {},
      bodiesRemoved: true,
    });
  });
  expect(lookup).toHaveBeenCalledOnce();
  expect(inserts).toEqual([]);
  expect(receipt).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledExactlyOnceWith(next.reference);
  expect(await coordinator.getStats({})).toMatchObject({
    activeDeliveries: 1,
    dirtyDays: 0,
    incompleteDays: 0,
  });
  expect(await coordinator.getSnapshotSchedule({})).toMatchObject({
    dirtySinceMs: null,
    wakeAtMs: null,
  });
  expect(await coordinator.getReservation({ deliveryId: reference.key })).toBeNull();
  expect(
    await coordinator.acquireWrite({
      deliveryId: next.reference.key,
      payloadSha256: next.reference.sha256,
    }),
  ).toBe(true);
  expect(await env.AGENT_DELIVERIES.head(reference.key)).toBeNull();
  expect(
    await env.AGENT_DELIVERIES.head(
      reference.key.replace('agent-deliveries/', 'agent-delivery-rows/'),
    ),
  ).toBeNull();
});

it.each(['changed content', 'legacy hash'])(
  'persists only %s and reconciles that row on retry',
  async (scenario) => {
    const message = source();
    const { rows, index, lookup, inserts, receipt } = await previousFacts(message);
    const previous = index.find((entry) => entry.FactIdentity.endsWith('\x1fm2'))!;
    if (scenario === 'changed content') message.facts.messages[1]!.output_tokens += 1;
    else {
      const oldRow = { ...(rows.messages[1] as Row) };
      delete oldRow.ContentHash;
      previous.ContentHash = await sha256Hex(JSON.stringify(oldRow));
    }
    const { host, coordinator, reference } = await register(message);
    await runInDurableObject(host, async (instance, state) => {
      await expect(instance.process(reference)).rejects.toThrow();
      expect(await state.storage.get('receipt')).toMatchObject({
        rowsSha256: expect.any(String),
        plannedDirtyDays: [today],
        categories: { messages: 'attempting' },
      });
    });
    expect(inserts).toEqual([[expect.objectContaining({ message_pk: 'm2', IsDeleted: 0 })]]);
    const written = inserts[0]![0]!;
    expect(written.ContentHash).not.toBe(previous.ContentHash);
    previous.ContentHash = written.ContentHash;
    previous.DeliverySequence = reference.delivery_revision;
    await expect(host.process(reference)).resolves.toBe('complete');
    expect(lookup).toHaveBeenCalledOnce();
    expect(receipt).toHaveBeenCalledOnce();
    expect(await coordinator.getStats({})).toMatchObject({ activeDeliveries: 0, dirtyDays: 1 });
    expect((await coordinator.getSnapshotSchedule({})).wakeAtMs).not.toBeNull();

    const resend = await register({ ...message, enqueued_at: now + 1 });
    await expect(resend.host.process(resend.reference)).resolves.toBe('complete');
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(inserts).toHaveLength(1);
    expect(await coordinator.getStats({})).toMatchObject({ activeDeliveries: 0, dirtyDays: 1 });
  },
);

it.each(['content correction', 'partition move', 'identical resend'])(
  'handles a rapid %s even when Tinybird still reports the original version',
  async (scenario) => {
    const original = source();
    const { inserts, lookup, index } = await previousFacts(original, false);
    const coordinator = env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${original.tenancy.org_id}`);
    for (const entry of index) entry.DeliverySequence = 10;
    await runInDurableObject(coordinator, (_instance, state) => {
      state.storage.sql.exec('UPDATE coordinator_state SET last_delivery_sequence = 10');
    });

    const changed = structuredClone(original);
    const row = changed.facts.messages[1]!;
    const moved = scenario === 'partition move';
    if (moved) row.event_at = yesterday;
    else row.output_tokens += 1;
    const correction = await register(changed);
    await expect(correction.host.process(correction.reference)).resolves.toBe('complete');
    expect(inserts[0]![0]).toMatchObject({ DeliverySequence: 11, IsDeleted: 0 });

    // Only the coordinator has seen 11. The replica stays at 10.
    if (scenario === 'identical resend') {
      const resend = await register({ ...changed, enqueued_at: now + 1 });
      await expect(resend.host.process(resend.reference)).resolves.toBe('complete');
      expect(inserts).toHaveLength(1);
      await runInDurableObject(coordinator, (_instance, state) => {
        expect(
          state.storage.sql
            .exec('SELECT event_day, delivery_sequence FROM recent_fact_writes')
            .toArray(),
        ).toEqual([{ event_day: today, delivery_sequence: 11 }]);
      });

      return;
    }
    const revert = await register({ ...original, enqueued_at: now + 2 });
    await expect(revert.host.process(revert.reference)).resolves.toBe('complete');
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(inserts).toHaveLength(2);
    expect(inserts[1]).toHaveLength(moved ? 2 : 1);
    expect(inserts[1]![0]).toMatchObject({
      message_pk: 'm2',
      DeliverySequence: 12,
      IsDeleted: 0,
      ContentHash: index.find((entry) => entry.FactIdentity.endsWith('\x1fm2'))!.ContentHash,
    });
    if (moved) {
      expect(inserts[1]![1]).toMatchObject({
        message_pk: 'm2',
        DeliverySequence: 12,
        IsDeleted: 1,
        EventAt: `${previousDay} 00:00:00.000`,
      });
    }
  },
);

it('recovers the confirmed live versions from the stored plan before releasing the permit', async () => {
  const original = source();
  const { inserts, lookup } = await previousFacts(original, false);
  original.facts.messages[1]!.output_tokens += 1;
  const { host, reference, coordinator } = await register(original);
  await runInDurableObject(host, async (instance) => {
    const target = instance as unknown as { finishCommit(): Promise<void> };
    vi.spyOn(target, 'finishCommit').mockRejectedValueOnce(new Error('interrupted commit'));
    await expect(instance.process(reference)).rejects.toThrow('interrupted commit');
  });
  expect(await coordinator.getReservation({ deliveryId: reference.key })).not.toBeNull();
  await expect(host.process(reference)).resolves.toBe('complete');
  expect(lookup).toHaveBeenCalledOnce();
  expect(inserts).toHaveLength(1);
  const resend = await register({ ...original, enqueued_at: now + 1 });
  await expect(resend.host.process(resend.reference)).resolves.toBe('complete');
  expect(inserts).toHaveLength(1);
  expect(await coordinator.getStats({})).toMatchObject({ activeDeliveries: 0, dirtyDays: 1 });
});
