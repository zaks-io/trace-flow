import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildOpenRouterCatalog, OPENROUTER_CATALOG_KEY } from '@trace-flow/pricing';
import { stageAgentDelivery } from '@trace-flow/utils';
import type { AgentDeliveryReference } from '@trace-flow/types';
import { AgentDelivery } from '../agent-delivery';
import { MAX_ACTIVE_AGENT_DELIVERIES } from '../agent-delivery-coordinator-contract';
import { processDeliveryReferences } from '../delivery-queue';
import { emptyQueueFacts, messageFact, queueMessage } from './factories';

const writes: Record<string, unknown>[][] = [];

async function staged(
  options: {
    orgId?: string;
    days?: string[];
    message?: ReturnType<typeof queueMessage>;
  } = {},
) {
  const orgId = options.orgId ?? `test-${crypto.randomUUID()}`;
  const source =
    options.message ??
    queueMessage({
      facts: { ...emptyQueueFacts(), messages: [messageFact({ event_at: Date.now() })] },
    });
  const message = {
    ...source,
    tenancy: {
      ...source.tenancy,
      org_id: orgId,
    },
  };
  const reference = await stageAgentDelivery({
    storage: env.AGENT_DELIVERIES,
    message,
    encryption: { rootKeyBase64: env.BODY_ENCRYPTION_ROOT_KEY },
  });
  const host = env.AGENT_DELIVERY.getByName(reference.key);
  const revision = await host.register(
    reference,
    options.days ?? [new Date().toISOString().slice(0, 10)],
  );
  if (revision === null) throw new Error('Expected delivery registration');
  return {
    host,
    stagedReference: reference,
    reference: { ...reference, delivery_revision: revision } as AgentDeliveryReference,
    orgId,
  };
}

async function unregistered() {
  const orgId = `test-${crypto.randomUUID()}`;
  const source = queueMessage({
    tenancy: {
      org_id: orgId,
      user_id: 'user',
      collector_id: 'collector',
      collector_credential_id: 'credential',
    },
  });
  const reference = await stageAgentDelivery({
    storage: env.AGENT_DELIVERIES,
    message: source,
    encryption: { rootKeyBase64: env.BODY_ENCRYPTION_ROOT_KEY },
  });
  return { host: env.AGENT_DELIVERY.getByName(reference.key), orgId, reference };
}

function mockTransport(
  ambiguous = false,
  identityDays: {
    FactIdentity: string;
    EventDay: string;
    DeliverySequence: number;
    ContentHash?: string;
    IngestedAt?: string;
  }[] = [],
) {
  let first = true;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/agent_fact_identity_day_batch.json')) {
        return Response.json({
          data: identityDays.map((row) => ({
            Category: 'messages',
            ContentHash: 'f'.repeat(64),
            IngestedAt: '2026-05-20 00:00:00.000',
            ...row,
          })),
        });
      }
      if (url.pathname.includes('agent_delivery_receipt'))
        return Response.json({
          data: writes.flat().map((row) => ({
            FactIdentity: `${String(row.OrgId)}\x1f${String(row.session_pk)}\x1f${String(row.message_pk)}`,
            EventDay: String(row.EventAt).slice(0, 10),
            IsDeleted: row.IsDeleted,
            ContentHash: row.ContentHash,
          })),
        });
      if (url.pathname === '/v0/events') {
        const rows = String(init?.body)
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        writes.push(rows);
        if (ambiguous && first) {
          first = false;
          return Response.json({}, { status: 202 });
        }
        return Response.json({ successful_rows: rows.length, quarantined_rows: 0 });
      }
      throw new Error(`Unexpected test request ${url.pathname}`);
    }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  writes.length = 0;
});

describe('bounded delivery durability', () => {
  it('reuses deterministic staging and one acceptance revision for concurrent retries', async () => {
    const orgId = `test-${crypto.randomUUID()}`;
    const source = queueMessage({
      tenancy: {
        org_id: orgId,
        user_id: 'user',
        collector_id: 'collector',
        collector_credential_id: 'credential',
      },
      facts: { ...emptyQueueFacts(), messages: [messageFact({ event_at: Date.now() })] },
    });
    const reference = await stageAgentDelivery({
      storage: env.AGENT_DELIVERIES,
      message: source,
      encryption: { rootKeyBase64: env.BODY_ENCRYPTION_ROOT_KEY },
      retryIdentity: true,
    });
    const host = env.AGENT_DELIVERY.getByName(reference.key);
    const before = await env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${orgId}`).getStats({});
    const days = [new Date().toISOString().slice(0, 10)];
    const references = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        stageAgentDelivery({
          storage: env.AGENT_DELIVERIES,
          message: {
            ...source,
            enqueued_at: Date.now() + index,
            sentry_trace_context: { baggage: `attempt-${index}` },
          },
          encryption: { rootKeyBase64: env.BODY_ENCRYPTION_ROOT_KEY },
          retryIdentity: true,
        }),
      ),
    );
    expect(references).toEqual(Array(4).fill(reference));
    const expectedRevision = before.lastDeliverySequence + 1;
    expect(await Promise.all(references.map((value) => host.register(value, days)))).toEqual(
      Array(4).fill(expectedRevision),
    );
    expect(
      await env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${orgId}`).getStats({}),
    ).toMatchObject({ activeDeliveries: 1, lastDeliverySequence: expectedRevision });
  });

  it('receipt lookup remains tenant and erasure fenced after the body is deleted', async () => {
    mockTransport();
    const { host, reference, stagedReference, orgId } = await staged();
    await expect(host.receiptReference(orgId)).resolves.toEqual(stagedReference);
    await host.process(reference);
    expect(await env.AGENT_DELIVERIES.head(reference.key)).toBeNull();
    await expect(host.receiptReference(orgId)).resolves.toEqual(stagedReference);
    await runInDurableObject(host, async (instance) => {
      await expect(instance.receiptReference('another-org')).rejects.toThrow('tenant mismatch');
    });
    await env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${orgId}`).beginErasure({});
    await runInDurableObject(host, async (instance) => {
      await expect(instance.receiptReference(orgId)).rejects.toThrow('erasure');
      await expect(
        instance.register(stagedReference, [new Date().toISOString().slice(0, 10)]),
      ).rejects.toThrow('erasure');
    });
  });

  it('receipt lookup rejects the original expiry without renewing retention', async () => {
    const { host, reference, orgId } = await staged();
    await runInDurableObject(host, async (instance) => {
      vi.spyOn(Date, 'now').mockReturnValue(reference.expires_at);
      await expect(instance.receiptReference(orgId)).rejects.toThrow('expired');
    });
  });

  it('retries an out-of-order delivery without throwing or acknowledging unfinished work', async () => {
    mockTransport();
    const first = await staged();
    const second = await staged({ orgId: first.orgId });
    await expect(second.host.process(second.reference)).resolves.toBe('waiting');
    expect(writes).toHaveLength(0);
    expect(await env.AGENT_DELIVERIES.head(second.reference.key)).not.toBeNull();

    const message: Message<AgentDeliveryReference> = {
      id: 'second-delivery',
      timestamp: new Date(),
      attempts: 1,
      body: second.reference,
      ack: vi.fn(),
      retry: vi.fn(),
    };
    await processDeliveryReferences([message], env);
    expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 43_200 });
    expect(message.ack).not.toHaveBeenCalled();

    await expect(first.host.process(first.reference)).resolves.toBe('complete');
    await processDeliveryReferences([message], env);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(2);
    expect(await env.AGENT_DELIVERIES.head(second.reference.key)).toBeNull();
    await expect(second.host.process(second.reference)).resolves.toBe('complete');
    expect(writes).toHaveLength(2);
  });

  it('commits once, deletes encrypted bodies, and retains a small duplicate receipt', async () => {
    mockTransport();
    const { host, reference, orgId } = await staged();
    await host.process(reference);
    await host.process(reference);
    expect(writes).toHaveLength(1);
    expect(await env.AGENT_DELIVERIES.head(reference.key)).toBeNull();
    expect(
      await env.AGENT_DELIVERIES.head(
        reference.key.replace('agent-deliveries/', 'agent-delivery-rows/'),
      ),
    ).toBeNull();
    expect(
      await env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${orgId}`).getStats({}),
    ).toMatchObject({ activeDeliveries: 0, dirtyDays: 1, incompleteDays: 0 });
    await runInDurableObject(host, async (_instance, state) => {
      const receipt = JSON.stringify(await state.storage.get('receipt'));
      expect(receipt.length).toBeLessThan(2048);
      expect(receipt).not.toContain('input_tokens');
      expect(await state.storage.getAlarm()).toBe(reference.expires_at);
    });
  });

  it('commits a delivery in three coordinator round trips', async () => {
    mockTransport();
    const { host, reference } = await staged();
    await runInDurableObject(host, async (instance) => {
      const calls: string[] = [];
      const target = instance as unknown as { coordinator(orgId: string): object };
      const original = target.coordinator.bind(instance);
      vi.spyOn(target, 'coordinator').mockImplementation(
        (orgId) =>
          new Proxy(original(orgId), {
            get(stub, method, receiver) {
              const value: unknown = Reflect.get(stub, method, receiver);
              if (typeof value !== 'function') return value;
              return (...args: unknown[]) => {
                calls.push(String(method));
                return (value as (...rpcArgs: unknown[]) => unknown).apply(stub, args);
              };
            },
          }),
      );
      await expect(instance.process(reference)).resolves.toBe('complete');
      expect(calls).toEqual(['beginWrite', 'planWrite', 'finishDelivery']);
    });
  });

  it('reconciles an ambiguous committed insert without a second write', async () => {
    mockTransport(true);
    const { host, reference } = await staged();
    await runInDurableObject(host, async (instance) => {
      await expect(instance.process(reference)).rejects.toThrow();
    });
    expect(await env.AGENT_DELIVERIES.head(reference.key)).not.toBeNull();
    await host.process(reference);
    expect(writes).toHaveLength(1);
    expect(await env.AGENT_DELIVERIES.head(reference.key)).toBeNull();
  });

  it('rejects tampered queue references before reading or writing facts', async () => {
    mockTransport();
    const { host, reference } = await staged();
    await runInDurableObject(host, async (instance) => {
      await expect(instance.process({ ...reference, sha256: 'f'.repeat(64) })).rejects.toThrow(
        'registered receipt',
      );
    });
    expect(writes).toHaveLength(0);
    expect(await env.AGENT_DELIVERIES.head(reference.key)).not.toBeNull();
  });

  it('processes a committed reservation before the alarm recovers a lost registration reply', async () => {
    mockTransport();
    const { host, orgId, reference } = await unregistered();
    const coordinator = env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${orgId}`);
    await runInDurableObject(host, async (_instance, state) => {
      const localCoordinator = env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${orgId}`);
      const delivery = new AgentDelivery(state, {
        ...env,
        AGENT_DELIVERY_COORDINATOR: {
          getByName: () => ({
            reserve: async (input: Parameters<typeof coordinator.reserve>[0]) => {
              await localCoordinator.reserve(input);
              throw new Error('reserve reply lost');
            },
            getErasureState: () => localCoordinator.getErasureState({}),
          }),
        } as unknown as typeof env.AGENT_DELIVERY_COORDINATOR,
      });
      await expect(
        delivery.register(reference, [new Date().toISOString().slice(0, 10)]),
      ).rejects.toThrow('reserve reply lost');
      expect(await state.storage.get('receipt')).not.toHaveProperty('revision');
    });
    const reservation = await coordinator.getReservation({ deliveryId: reference.key });
    if (!reservation) throw new Error('Expected committed reservation');
    const queued = { ...reference, delivery_revision: reservation.deliverySequence };

    await expect(host.process(queued)).resolves.toBe('complete');
    await expect(host.process(queued)).resolves.toBe('complete');

    expect(writes.flat()).toHaveLength(1);
    await runInDurableObject(host, async (_instance, state) => {
      expect(await state.storage.get('receipt')).toMatchObject({
        revision: reservation.deliverySequence,
        phase: 'complete',
      });
    });
    expect(await coordinator.getReservation({ deliveryId: reference.key })).toBeNull();
  });

  it.each(['revision', 'hash', 'creation', 'expiry', 'days'] as const)(
    'rejects inconsistent %s when recovering a pending receipt',
    async (mismatch) => {
      mockTransport();
      const { host, reference, orgId } = await staged();
      const coordinator = env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${orgId}`);
      const reservation = await coordinator.getReservation({ deliveryId: reference.key });
      if (!reservation) throw new Error('Expected committed reservation');
      const inconsistent = {
        ...reservation,
        ...(mismatch === 'hash' ? { payloadSha256: 'f'.repeat(64) } : {}),
        ...(mismatch === 'creation' ? { createdAtMs: reservation.createdAtMs + 1 } : {}),
        ...(mismatch === 'expiry' ? { expiresAtMs: reservation.expiresAtMs + 1 } : {}),
        ...(mismatch === 'days' ? { dirtyDays: [] } : {}),
      };
      await runInDurableObject(host, async (_instance, state) => {
        const receipt = await state.storage.get<Record<string, unknown>>('receipt');
        if (!receipt) throw new Error('Expected durable receipt');
        delete receipt.revision;
        await state.storage.put('receipt', receipt);
        const delivery = new AgentDelivery(state, {
          ...env,
          AGENT_DELIVERY_COORDINATOR: {
            getByName: () => ({ getReservation: async () => inconsistent }),
          } as unknown as typeof env.AGENT_DELIVERY_COORDINATOR,
        });
        await expect(
          delivery.process({
            ...reference,
            delivery_revision: reference.delivery_revision + (mismatch === 'revision' ? 1 : 0),
          }),
        ).rejects.toThrow('registered receipt');
        expect(await state.storage.get('receipt')).not.toHaveProperty('revision');
      });
      expect(fetch).not.toHaveBeenCalled();
      expect(await env.AGENT_DELIVERIES.head(reference.key)).not.toBeNull();
    },
  );

  it('expires failed delivery bodies and records an incomplete day instead of publishing partial totals', async () => {
    const { host, reference, orgId } = await staged();
    vi.spyOn(Date, 'now').mockReturnValue(reference.expires_at + 1);
    await runInDurableObject(host, async (instance, state) => {
      await instance.alarm();
      expect(await state.storage.get('receipt')).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
    });
    expect(await env.AGENT_DELIVERIES.head(reference.key)).toBeNull();
    expect(
      await env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${orgId}`).getStats({}),
    ).toMatchObject({ activeDeliveries: 0, dirtyDays: 1, incompleteDays: 1 });
  });

  it('recovers the crash between registration and queue publication through its alarm', async () => {
    const { host, reference } = await staged();
    const send = vi.fn(async () => undefined);
    await runInDurableObject(host, async (_instance, state) => {
      const delivery = new AgentDelivery(state, {
        ...env,
        AGENT_QUEUE: { send } as unknown as typeof env.AGENT_QUEUE,
      });
      await delivery.alarm();
      expect(send).toHaveBeenCalledWith(reference);
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });

  it.each(['draining', 'snapshot', 'capacity'] as const)(
    'keeps a pending delivery durable through %s backpressure and publishes after it clears',
    async (reason) => {
      const { host, reference, orgId } = await unregistered();
      const coordinator = env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${orgId}`);
      const day = new Date().toISOString().slice(0, 10);
      const seed = { deliveryId: 'dirty-seed', payloadSha256: 'a'.repeat(64) };
      await coordinator.reserve({
        ...seed,
        dirtyDays: [day],
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
      });
      await coordinator.complete(seed);
      if (reason === 'capacity') {
        for (let index = 0; index < MAX_ACTIVE_AGENT_DELIVERIES; index++) {
          await coordinator.reserve({
            deliveryId: `active-${index}`,
            payloadSha256: 'b'.repeat(64),
            dirtyDays: [day],
            createdAtMs: Date.now(),
            expiresAtMs: Date.now() + 60_000,
          });
        }
      } else {
        await coordinator.requestSnapshot({});
        if (reason === 'snapshot') await coordinator.beginSnapshot({ claimId: 'snapshot-owner' });
      }
      const before = await coordinator.getStats({});

      await expect(host.register(reference, [day])).resolves.toBeNull();
      expect(await env.AGENT_DELIVERIES.head(reference.key)).not.toBeNull();
      expect(await coordinator.getReservation({ deliveryId: reference.key })).toBeNull();
      expect(await coordinator.getStats({})).toMatchObject({
        lastDeliverySequence: before.lastDeliverySequence,
        activeDeliveries: before.activeDeliveries,
      });

      const send = vi.fn(async () => undefined);
      await runInDurableObject(host, async (_instance, state) => {
        const delivery = new AgentDelivery(state, {
          ...env,
          AGENT_QUEUE: { send } as unknown as typeof env.AGENT_QUEUE,
        });
        await delivery.alarm();
        expect(send).not.toHaveBeenCalled();
        expect(await state.storage.get('receipt')).toMatchObject({ phase: 'registered' });
        expect(await state.storage.get('receipt')).not.toHaveProperty('revision');
        expect(await state.storage.getAlarm()).not.toBeNull();
      });

      if (reason === 'capacity') {
        await coordinator.complete({ deliveryId: 'active-0', payloadSha256: 'b'.repeat(64) });
      } else {
        if (reason === 'draining') await coordinator.beginSnapshot({ claimId: 'snapshot-owner' });
        await coordinator.failSnapshot({ generation: 1, claimId: 'snapshot-owner' });
      }
      await runInDurableObject(host, async (_instance, state) => {
        const delivery = new AgentDelivery(state, {
          ...env,
          AGENT_QUEUE: { send } as unknown as typeof env.AGENT_QUEUE,
        });
        await delivery.alarm();
        if (reason === 'capacity') expect(send).not.toHaveBeenCalled();
        else
          expect(send).toHaveBeenCalledExactlyOnceWith({
            ...reference,
            delivery_revision: before.lastDeliverySequence + 1,
          });
        expect(await state.storage.get('receipt')).toMatchObject({
          revision: before.lastDeliverySequence + 1,
        });
        expect(await state.storage.getAlarm()).not.toBeNull();
      });
      expect(await env.AGENT_DELIVERIES.head(reference.key)).not.toBeNull();
    },
  );

  it('removes a late staged body when erasure permanently rejects its reservation', async () => {
    const { host, reference } = await unregistered();
    const reserveError = new Error('agent ingestion erasure has started');
    const reserve = vi.fn().mockRejectedValue(reserveError);

    await runInDurableObject(host, async (_instance, state) => {
      const delivery = new AgentDelivery(state, {
        ...env,
        AGENT_DELIVERY_COORDINATOR: {
          getByName: vi.fn(() => ({
            reserve,
            getErasureState: vi.fn(async () => ({ erasureStarted: true })),
            getReservation: vi.fn(async () => null),
          })),
        } as unknown as typeof env.AGENT_DELIVERY_COORDINATOR,
      });

      await expect(
        delivery.register(reference, [new Date().toISOString().slice(0, 10)]),
      ).rejects.toThrow('agent ingestion erasure has started');
      expect(await state.storage.get('receipt')).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
    });
    expect(await env.AGENT_DELIVERIES.head(reference.key)).toBeNull();
  });

  it('preserves a staged body when a failed reserve may already exist', async () => {
    const { host, reference } = await unregistered();
    const reserveError = new Error('reserve response was lost');
    const reserve = vi.fn().mockRejectedValue(reserveError);

    await runInDurableObject(host, async (_instance, state) => {
      const delivery = new AgentDelivery(state, {
        ...env,
        AGENT_DELIVERY_COORDINATOR: {
          getByName: vi.fn(() => ({
            reserve,
            getErasureState: vi.fn(async () => ({ erasureStarted: true })),
            getReservation: vi.fn(async () => ({
              deliveryId: reference.key,
              payloadSha256: reference.sha256,
            })),
          })),
        } as unknown as typeof env.AGENT_DELIVERY_COORDINATOR,
      });

      await expect(
        delivery.register(reference, [new Date().toISOString().slice(0, 10)]),
      ).rejects.toThrow('reserve response was lost');
      expect(await state.storage.get('receipt')).toMatchObject({ phase: 'registered' });
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    expect(await env.AGENT_DELIVERIES.head(reference.key)).not.toBeNull();
  });

  it('finishes a committing retry without rereading identities after its reservation completed', async () => {
    const recovery = await staged();
    const identityDays: {
      FactIdentity: string;
      EventDay: string;
      DeliverySequence: number;
      ContentHash?: string;
      IngestedAt?: string;
    }[] = [];
    mockTransport(false, identityDays);
    let reservation: { payloadSha256: string; deliverySequence: number } | null = {
      payloadSha256: recovery.reference.sha256,
      deliverySequence: recovery.reference.delivery_revision,
    };
    const scheduleSnapshot = vi
      .fn()
      .mockRejectedValueOnce(new Error('snapshot scheduling interrupted'))
      .mockResolvedValueOnce({ scheduled: true });
    const send = vi.fn(async () => undefined);

    await runInDurableObject(recovery.host, async (_instance, state) => {
      const delivery = new AgentDelivery(state, {
        ...env,
        AGENT_DELIVERY_COORDINATOR: {
          getByName: vi.fn(() => ({
            beginWrite: vi.fn(async () => ({ reservation, writePermit: reservation !== null })),
            planWrite: vi.fn(async ({ dirtyDays }) => ({ dirtyDays })),
            // Completion commits before scheduling, so an interrupted schedule loses the reservation.
            finishDelivery: vi.fn(async ({ hasReservation }) => {
              if (hasReservation) reservation = null;
              await scheduleSnapshot();
              return { next: null };
            }),
          })),
        } as unknown as typeof env.AGENT_DELIVERY_COORDINATOR,
        AGENT_QUEUE: { send } as unknown as typeof env.AGENT_QUEUE,
      });
      await expect(delivery.process(recovery.reference)).rejects.toThrow(
        'snapshot scheduling interrupted',
      );
      const identityReadsBeforeRetry = vi
        .mocked(fetch)
        .mock.calls.filter(([input]) =>
          String(input).endsWith('/agent_fact_identity_day_batch.json'),
        ).length;
      identityDays.push({
        FactIdentity: `${recovery.orgId}\x1fs1\x1fmsg_1`,
        EventDay: new Date().toISOString().slice(0, 10),
        DeliverySequence: recovery.reference.delivery_revision + 1,
        ContentHash: 'f'.repeat(64),
      });

      await delivery.process(recovery.reference);

      expect(
        vi
          .mocked(fetch)
          .mock.calls.filter(([input]) =>
            String(input).endsWith('/agent_fact_identity_day_batch.json'),
          ),
      ).toHaveLength(identityReadsBeforeRetry);
      expect(await state.storage.get('receipt')).toMatchObject({ phase: 'complete' });
    });
    expect(writes).toHaveLength(1);
    expect(await env.AGENT_DELIVERIES.head(recovery.reference.key)).toBeNull();
  });

  it('creates an old-day tombstone and stores no facts in its receipt', async () => {
    const recovery = await staged();
    const oldDay = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    mockTransport(false, [
      {
        FactIdentity: `${recovery.orgId}\x1fs1\x1fmsg_1`,
        EventDay: oldDay,
        DeliverySequence: 1,
      },
    ]);

    await recovery.host.process(recovery.reference);

    const rows = writes.flat();
    const live = rows.find((row) => row.IsDeleted === 0)!;
    const tombstone = rows.find((row) => row.IsDeleted === 1)!;
    expect(live).toMatchObject({
      OrgId: recovery.orgId,
      DeliverySequence: recovery.reference.delivery_revision,
      cost_usd: null,
    });
    expect(tombstone).toMatchObject({
      OrgId: recovery.orgId,
      EventAt: `${oldDay} 00:00:00.000`,
      DeliverySequence: recovery.reference.delivery_revision,
      IsDeleted: 1,
    });
    expect(await env.AGENT_DELIVERIES.head(recovery.reference.key)).toBeNull();
    expect(
      await env.AGENT_DELIVERIES.head(
        recovery.reference.key.replace('agent-deliveries/', 'agent-delivery-rows/'),
      ),
    ).toBeNull();
    await runInDurableObject(recovery.host, async (_instance, state) => {
      const receipt = JSON.stringify(await state.storage.get('receipt'));
      expect(receipt).not.toContain('cost_usd');
      expect(receipt).not.toContain('msg_1');
    });
  });

  it('stores a cost for a model that only the published OpenRouter catalog lists', async () => {
    const catalog = buildOpenRouterCatalog(
      [
        {
          id: 'anthropic/claude-opus-6.1',
          pricing: { prompt: '0.000004', completion: '0.00002' },
        },
      ],
      Date.now(),
    );
    await env.MODEL_PRICING.put(OPENROUTER_CATALOG_KEY, JSON.stringify(catalog));
    const facts = ['claude-opus-6-1', 'claude-opus-6-2'].map((model, index) =>
      messageFact({
        model,
        message_pk: `message_${index}`,
        event_at: Date.now(),
        input_tokens: 100_000,
      }),
    );
    const delivery = await staged({
      message: queueMessage({ facts: { ...emptyQueueFacts(), messages: facts } }),
    });
    mockTransport();

    await delivery.host.process(delivery.reference);

    expect(writes.flat().map(({ model, cost_usd }) => ({ model, cost_usd }))).toEqual(
      expect.arrayContaining([
        { model: 'claude-opus-6-1', cost_usd: 0.4 },
        { model: 'claude-opus-6-2', cost_usd: null },
      ]),
    );
    expect(writes.flat()).toHaveLength(2);
  });

  it('reconciles an uncertain delivery write without repricing or changing its plan', async () => {
    const recovery = await staged({
      message: queueMessage({
        facts: {
          ...emptyQueueFacts(),
          messages: [messageFact({ event_at: Date.now(), input_tokens: 1_000_000 })],
        },
      }),
    });
    const pricing = {
      promptCostPerMillion: 3,
      completionCostPerMillion: 15,
      updatedAt: 0,
      source: 'manual',
    };

    mockTransport(true);
    const pricingGet = vi.fn(async () => pricing);

    await runInDurableObject(recovery.host, async (_instance, state) => {
      const delivery = new AgentDelivery(state, {
        ...env,
        MODEL_PRICING: { get: pricingGet } as unknown as KVNamespace,
      });
      await expect(delivery.process(recovery.reference)).rejects.toThrow();
      expect(await env.AGENT_DELIVERIES.head(recovery.reference.key)).not.toBeNull();
      expect(
        await env.AGENT_DELIVERIES.head(
          recovery.reference.key.replace('agent-deliveries/', 'agent-delivery-rows/'),
        ),
      ).not.toBeNull();
      expect(pricingGet).toHaveBeenCalledOnce();
      pricingGet.mockRejectedValue(new Error('Retry must reuse stored pricing'));
      const identityReadsBeforeRetry = vi
        .mocked(fetch)
        .mock.calls.filter(([input]) =>
          String(input).endsWith('/agent_fact_identity_day_batch.json'),
        ).length;
      await delivery.process(recovery.reference);
      expect(
        vi
          .mocked(fetch)
          .mock.calls.filter(([input]) =>
            String(input).endsWith('/agent_fact_identity_day_batch.json'),
          ),
      ).toHaveLength(identityReadsBeforeRetry);
    });

    expect(writes).toHaveLength(1);
    expect(writes[0]![0]).toMatchObject({
      DeliverySequence: recovery.reference.delivery_revision,
      cost_usd: 0.000003,
    });
    expect(pricingGet).toHaveBeenCalledOnce();
    expect(await env.AGENT_DELIVERIES.head(recovery.reference.key)).toBeNull();
    expect(
      await env.AGENT_DELIVERIES.head(
        recovery.reference.key.replace('agent-deliveries/', 'agent-delivery-rows/'),
      ),
    ).toBeNull();
  });
});
