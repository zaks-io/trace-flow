import { env as workerEnv } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import {
  MAX_AGENT_SNAPSHOT_LEASE_MS,
  type ReserveAgentDeliveryInput,
} from '../agent-delivery-coordinator-contract';
import type { AgentConsumerEnv } from '../context';
import { captureAxiomRecords, enableAxiom } from './axiom-telemetry-fixture';

const env = workerEnv as unknown as AgentConsumerEnv;
const orgId = () => crypto.randomUUID();
const coordinatorFor = (id: string) => env.AGENT_DELIVERY_COORDINATOR.getByName(`org:${id}`);

function reservation(deliveryId = crypto.randomUUID()): ReserveAgentDeliveryInput {
  const createdAtMs = Date.now();
  return {
    deliveryId,
    payloadSha256: 'a'.repeat(64),
    dirtyDays: [new Date(createdAtMs).toISOString().slice(0, 10)],
    createdAtMs,
    expiresAtMs: createdAtMs + 60_000,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('records the active-delivery threshold and retained incomplete days after committing', async () => {
  vi.useFakeTimers();
  const coordinator = coordinatorFor(orgId());
  const records = captureAxiomRecords();
  const { atThreshold, afterExpiry } = await runInDurableObject(coordinator, (instance) => {
    enableAxiom(instance);
    for (let index = 0; index < 47; index++) instance.reserve(reservation());
    expect(records).toEqual([]);

    const expires = reservation();
    expect(instance.reserve(expires)).toMatchObject({ status: 'reserved' });
    expect(instance.reserve(expires)).toMatchObject({ status: 'existing' });
    const atThreshold = instance.getStats({});

    vi.setSystemTime(expires.expiresAtMs);
    instance.expire({ deliveryId: expires.deliveryId, payloadSha256: expires.payloadSha256 });
    return { atThreshold, afterExpiry: instance.getStats({}) };
  });

  await vi.waitFor(() => expect(records).toHaveLength(2));
  expect(records).toEqual([
    expect.objectContaining({
      service: 'agent-consumer',
      event: 'agent_coordinator.active_deliveries_high',
      data: {
        environment: 'prod',
        coordinatorId: coordinator.id.toString(),
        activeDeliveries: 48,
        databaseSizeBytes: atThreshold.databaseSizeBytes,
      },
    }),
    expect.objectContaining({
      service: 'agent-consumer',
      event: 'agent_coordinator.incomplete_days_present',
      data: {
        environment: 'prod',
        coordinatorId: coordinator.id.toString(),
        incompleteDays: 1,
        databaseSizeBytes: afterExpiry.databaseSizeBytes,
      },
    }),
  ]);
});

it('uploads drain-lease timing once when the coordinator recovers the expired gate', async () => {
  vi.useFakeTimers();
  const organization = orgId();
  const coordinator = coordinatorFor(organization);
  const records = captureAxiomRecords();
  await runInDurableObject(coordinator, async (instance, state) => {
    enableAxiom(instance);
    const delivery = reservation();
    instance.reserve(delivery);
    instance.complete({ deliveryId: delivery.deliveryId, payloadSha256: delivery.payloadSha256 });
    await state.storage.put('snapshot_org_id', organization);
    await state.storage.put('snapshot_dirty_since_ms', Date.now() - 15_000);
    expect(instance.requestSnapshot({})).toMatchObject({ status: 'draining' });
    vi.setSystemTime(Date.now() + 10_000);
    expect(instance.requestSnapshot({})).toMatchObject({ status: 'draining' });
    vi.setSystemTime(Date.now() + MAX_AGENT_SNAPSHOT_LEASE_MS - 10_000);
    expect(instance.getStats({}).gatePhase).toBe('open');
    expect(instance.getStats({}).gatePhase).toBe('open');
  });
  const { databaseSizeBytes } = await coordinator.getStats({});

  await vi.waitFor(() => expect(records).toHaveLength(1));
  expect(records[0]).toMatchObject({
    event: 'agent_snapshot.drain_lease_expired',
    data: {
      coordinatorId: coordinator.id.toString(),
      orgId: organization,
      drainDurationMs: MAX_AGENT_SNAPSHOT_LEASE_MS,
      gateDurationMs: MAX_AGENT_SNAPSHOT_LEASE_MS,
      dirtyAgeMs: MAX_AGENT_SNAPSHOT_LEASE_MS + 15_000,
      databaseSizeBytes,
    },
  });
});

it('reports both saturated slots and an inactive acquisition as separate reasons', async () => {
  const capacity = env.AGENT_SNAPSHOT_CAPACITY.getByName(orgId());
  await runInDurableObject(capacity, enableAxiom);
  const records = captureAxiomRecords();
  const key = { orgId: orgId(), generation: 1 };
  await expect(capacity.acquire(key)).resolves.toBe(false);

  const contenders = [orgId(), orgId(), key.orgId];
  for (const id of contenders) {
    const coordinator = coordinatorFor(id);
    const delivery = reservation();
    await coordinator.reserve(delivery);
    await coordinator.complete({
      deliveryId: delivery.deliveryId,
      payloadSha256: delivery.payloadSha256,
    });
    await coordinator.beginSnapshot({ claimId: 'claim-a' });
  }
  await expect(capacity.acquire({ orgId: contenders[0]!, generation: 1 })).resolves.toBe(true);
  await expect(capacity.acquire({ orgId: contenders[1]!, generation: 1 })).resolves.toBe(true);
  await expect(capacity.acquire(key)).resolves.toBe(false);

  await vi.waitFor(() => expect(records).toHaveLength(2));
  expect(records).toEqual(
    ['inactive_generation', 'all_slots_in_use'].map((reason, index) =>
      expect.objectContaining({
        event: 'agent_snapshot.capacity_saturated',
        data: { ...key, activeSlots: index * 2, reason, environment: 'prod' },
      }),
    ),
  );
});

it('uploads dead-letter storage size and counts blocked records without duplicating a retry', async () => {
  const store = env.AGENT_DEAD_LETTERS.getByName(orgId());
  await runInDurableObject(store, enableAxiom);
  const records = captureAxiomRecords();
  const payload = '{"body":"customer payload canary"}';
  await store.preserveDlq(payload, '{"reason":"dead_letter"}', 'dedupe-1');
  await store.preserveDlq(payload, '{"reason":"dead_letter"}', 'dedupe-1');
  await store.preserveDlq(payload, '{"reason":"dead_letter"}', 'dedupe-2');
  const bytes = await runInDurableObject(
    store,
    (_instance, state) => state.storage.sql.databaseSize,
  );

  await vi.waitFor(() => expect(records).toHaveLength(3));
  expect(records.map(({ data }) => data?.blockedCount)).toEqual([1, 1, 2]);
  expect(records.at(-1)).toMatchObject({
    event: 'agent_dead_letters.preserved',
    data: { blockedCount: 2, databaseSizeBytes: bytes, environment: 'prod' },
  });
  expect(JSON.stringify(records)).not.toContain('customer payload canary');
});
