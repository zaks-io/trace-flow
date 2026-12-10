import { env as workerEnv } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import {
  MAX_AGENT_SNAPSHOT_DAYS,
  MAX_AGENT_SNAPSHOT_LEASE_MS,
  type ReserveAgentDeliveryInput,
} from '../agent-delivery-coordinator-contract';
import { AgentDeliveryCoordinator } from '../agent-delivery-coordinator';
import type { AgentConsumerEnv } from '../context';
import { captureAxiomRecords, enableAxiom } from './axiom-telemetry-fixture';
import { finishSnapshotCopies } from './snapshot-coordinator-helpers';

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

it('starts a new dirty period after loading a clean coordinator left by an older release', async () => {
  const orgId = crypto.randomUUID();
  await runInDurableObject(coordinatorFor(orgId), async (_instance, state) => {
    const oldTime = Date.now() - 3_600_000;
    state.storage.kv.put('snapshot_dirty_since_ms', oldTime);
    await state.storage.setAlarm(Date.now() + 10_000);
    const upgraded = new AgentDeliveryCoordinator(state, env);
    const delivery = reservation();
    upgraded.reserve(delivery);
    await upgraded.finishDelivery({
      deliveryId: delivery.deliveryId,
      payloadSha256: delivery.payloadSha256,
      orgId,
      hasReservation: true,
      plannedDirtyDays: delivery.dirtyDays,
    });
    expect((await upgraded.getSnapshotSchedule({})).dirtySinceMs).toBeGreaterThan(oldTime);
  });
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

it('resets dirtyAgeMs atomically when publication clears all dirty days before the next alarm', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-01T12:00:00Z'));
  const organization = orgId();
  const coordinator = coordinatorFor(organization);
  const records = captureAxiomRecords();
  const firstDirtySinceMs = Date.now();
  const firstFinishedAtMs = firstDirtySinceMs + 5 * 60_000;
  const secondDirtySinceMs = firstFinishedAtMs + 30_000;
  const secondFinishedAtMs = secondDirtySinceMs + 2 * 60_000;

  await runInDurableObject(coordinator, async (instance, state) => {
    enableAxiom(instance);
    try {
      const first = reservation('delivery-1');
      expect(instance.reserve(first)).toMatchObject({ status: 'reserved' });
      await instance.finishDelivery({
        deliveryId: first.deliveryId,
        payloadSha256: first.payloadSha256,
        orgId: organization,
        hasReservation: true,
        plannedDirtyDays: first.dirtyDays,
      });
      expect(await instance.getSnapshotSchedule({})).toMatchObject({
        dirtySinceMs: firstDirtySinceMs,
      });

      vi.setSystemTime(firstFinishedAtMs);
      expect(instance.beginSnapshot({ claimId: 'claim-1' })).toMatchObject({ generation: 1 });
      finishSnapshotCopies(instance, 1, 'claim-1');
      // Pending alarm has not fired yet, but publication cleared all dirty days and reset the clock.
      expect(await state.storage.getAlarm()).not.toBeNull();
      expect(instance.getStats({})).toMatchObject({ gatePhase: 'open', dirtyDays: 0 });
      expect(await instance.getSnapshotSchedule({})).toMatchObject({ dirtySinceMs: null });

      // A retried finishDelivery after publication must not resurrect a phantom dirty timestamp.
      await instance.finishDelivery({
        deliveryId: first.deliveryId,
        payloadSha256: first.payloadSha256,
        orgId: organization,
        hasReservation: false,
        plannedDirtyDays: first.dirtyDays,
      });
      expect(await instance.getSnapshotSchedule({})).toMatchObject({ dirtySinceMs: null });

      vi.setSystemTime(secondDirtySinceMs);
      const second = reservation('delivery-2');
      expect(instance.reserve(second)).toMatchObject({ status: 'reserved' });
      await instance.finishDelivery({
        deliveryId: second.deliveryId,
        payloadSha256: second.payloadSha256,
        orgId: organization,
        hasReservation: true,
        plannedDirtyDays: second.dirtyDays,
      });
      expect(await instance.getSnapshotSchedule({})).toMatchObject({
        dirtySinceMs: secondDirtySinceMs,
      });

      vi.setSystemTime(secondFinishedAtMs);
      expect(instance.beginSnapshot({ claimId: 'claim-2' })).toMatchObject({ generation: 2 });
      finishSnapshotCopies(instance, 2, 'claim-2');
      expect(await instance.getSnapshotSchedule({})).toMatchObject({ dirtySinceMs: null });
    } finally {
      await state.storage.deleteAlarm();
    }
  });

  await vi.waitFor(() => expect(records).toHaveLength(2));
  expect(records).toEqual([
    expect.objectContaining({
      event: 'agent_snapshot.published',
      data: expect.objectContaining({
        orgId: organization,
        generation: 1,
        dirtyAgeMs: firstFinishedAtMs - firstDirtySinceMs,
      }),
    }),
    expect.objectContaining({
      event: 'agent_snapshot.published',
      data: expect.objectContaining({
        orgId: organization,
        generation: 2,
        dirtyAgeMs: secondFinishedAtMs - secondDirtySinceMs,
      }),
    }),
  ]);
});

it('retains dirtyAgeMs across publication while remaining dirty or incomplete days are outstanding', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-15T12:00:00Z'));
  const organization = orgId();
  const coordinator = coordinatorFor(organization);
  const records = captureAxiomRecords();

  const overflowStartMs = Date.now();
  const overflowDays = Array.from({ length: MAX_AGENT_SNAPSHOT_DAYS + 2 }, (_, index) =>
    new Date(overflowStartMs - index * 86_400_000).toISOString().slice(0, 10),
  ).sort();
  const gen1FinishedAtMs = overflowStartMs + 4 * 60_000;
  const gen2FinishedAtMs = overflowStartMs + 8 * 60_000;

  const incompleteStartMs = gen2FinishedAtMs + 60_000;
  const gen3FinishedAtMs = incompleteStartMs + 3 * 60_000;
  const gen4FinishedAtMs = incompleteStartMs + 7 * 60_000;

  await runInDurableObject(coordinator, async (instance, state) => {
    enableAxiom(instance);
    try {
      const overflow: ReserveAgentDeliveryInput = {
        ...reservation('delivery-overflow'),
        dirtyDays: overflowDays,
      };
      expect(instance.reserve(overflow)).toMatchObject({ status: 'reserved' });
      await instance.finishDelivery({
        deliveryId: overflow.deliveryId,
        payloadSha256: overflow.payloadSha256,
        orgId: organization,
        hasReservation: true,
        plannedDirtyDays: overflow.dirtyDays,
      });

      vi.setSystemTime(gen1FinishedAtMs);
      expect(instance.beginSnapshot({ claimId: 'claim-1' })).toMatchObject({ generation: 1 });
      finishSnapshotCopies(instance, 1, 'claim-1');
      expect(instance.getStats({})).toMatchObject({ dirtyDays: 2, incompleteDays: 0 });
      expect(await instance.getSnapshotSchedule({})).toMatchObject({
        dirtySinceMs: overflowStartMs,
      });

      // A new delivery while older dirty days remain must keep the older dirty timestamp.
      vi.setSystemTime(gen1FinishedAtMs + 15_000);
      const piggyback = reservation('delivery-piggyback');
      expect(instance.reserve(piggyback)).toMatchObject({ status: 'reserved' });
      await instance.finishDelivery({
        deliveryId: piggyback.deliveryId,
        payloadSha256: piggyback.payloadSha256,
        orgId: organization,
        hasReservation: true,
        plannedDirtyDays: piggyback.dirtyDays,
      });
      expect(await instance.getSnapshotSchedule({})).toMatchObject({
        dirtySinceMs: overflowStartMs,
      });

      vi.setSystemTime(gen2FinishedAtMs);
      expect(instance.beginSnapshot({ claimId: 'claim-2' })).toMatchObject({ generation: 2 });
      finishSnapshotCopies(instance, 2, 'claim-2');
      expect(instance.getStats({})).toMatchObject({ dirtyDays: 0, incompleteDays: 0 });
      expect(await instance.getSnapshotSchedule({})).toMatchObject({ dirtySinceMs: null });

      // Now verify an incomplete day remaining after publication also preserves dirtySinceMs.
      vi.setSystemTime(incompleteStartMs);
      const completeDay = '2026-10-14';
      const incompleteDay = '2026-10-15';
      const completeDelivery: ReserveAgentDeliveryInput = {
        ...reservation('delivery-complete'),
        dirtyDays: [completeDay],
      };
      expect(instance.reserve(completeDelivery)).toMatchObject({ status: 'reserved' });
      await instance.finishDelivery({
        deliveryId: completeDelivery.deliveryId,
        payloadSha256: completeDelivery.payloadSha256,
        orgId: organization,
        hasReservation: true,
        plannedDirtyDays: completeDelivery.dirtyDays,
      });
      const expiringDelivery: ReserveAgentDeliveryInput = {
        ...reservation('delivery-incomplete'),
        dirtyDays: [incompleteDay],
      };
      expect(instance.reserve(expiringDelivery)).toMatchObject({ status: 'reserved' });
      vi.setSystemTime(expiringDelivery.expiresAtMs);
      instance.expire({
        deliveryId: expiringDelivery.deliveryId,
        payloadSha256: expiringDelivery.payloadSha256,
      });

      vi.setSystemTime(gen3FinishedAtMs);
      expect(instance.beginSnapshot({ claimId: 'claim-3' })).toEqual({
        generation: 3,
        dirtyDays: [completeDay],
      });
      finishSnapshotCopies(instance, 3, 'claim-3');
      expect(instance.getStats({})).toMatchObject({ dirtyDays: 1, incompleteDays: 1 });
      expect(await instance.getSnapshotSchedule({})).toMatchObject({
        dirtySinceMs: incompleteStartMs,
      });
      // An idle alarm when only incomplete days remain must still preserve dirtySinceMs.
      await instance.alarm();
      expect(await instance.getSnapshotSchedule({})).toMatchObject({
        dirtySinceMs: incompleteStartMs,
      });

      instance.resolveIncompleteDays({ dirtyDays: [incompleteDay] });
      vi.setSystemTime(gen4FinishedAtMs);
      expect(instance.beginSnapshot({ claimId: 'claim-4' })).toEqual({
        generation: 4,
        dirtyDays: [incompleteDay],
      });
      finishSnapshotCopies(instance, 4, 'claim-4');
      expect(instance.getStats({})).toMatchObject({ dirtyDays: 0, incompleteDays: 0 });
      expect(await instance.getSnapshotSchedule({})).toMatchObject({ dirtySinceMs: null });

      // Retention pruning that removes the last remaining dirty day must also clear dirtySinceMs.
      const prunedDelivery = reservation('delivery-pruned');
      expect(instance.reserve(prunedDelivery)).toMatchObject({ status: 'reserved' });
      await instance.finishDelivery({
        deliveryId: prunedDelivery.deliveryId,
        payloadSha256: prunedDelivery.payloadSha256,
        orgId: organization,
        hasReservation: true,
        plannedDirtyDays: prunedDelivery.dirtyDays,
      });
      expect(await instance.getSnapshotSchedule({})).toMatchObject({
        dirtySinceMs: gen4FinishedAtMs,
      });
      vi.setSystemTime(gen4FinishedAtMs + 366 * 86_400_000);
      expect(instance.getStats({})).toMatchObject({ dirtyDays: 0, incompleteDays: 0 });
      expect(await instance.getSnapshotSchedule({})).toMatchObject({ dirtySinceMs: null });
    } finally {
      await state.storage.deleteAlarm();
    }
  });

  await vi.waitFor(() =>
    expect(records.filter(({ event }) => event === 'agent_snapshot.published')).toHaveLength(4),
  );
  const published = records.filter(({ event }) => event === 'agent_snapshot.published');
  expect(
    published.map(({ data }) => ({ generation: data?.generation, dirtyAgeMs: data?.dirtyAgeMs })),
  ).toEqual([
    { generation: 1, dirtyAgeMs: gen1FinishedAtMs - overflowStartMs },
    { generation: 2, dirtyAgeMs: gen2FinishedAtMs - overflowStartMs },
    { generation: 3, dirtyAgeMs: gen3FinishedAtMs - incompleteStartMs },
    { generation: 4, dirtyAgeMs: gen4FinishedAtMs - incompleteStartMs },
  ]);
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
