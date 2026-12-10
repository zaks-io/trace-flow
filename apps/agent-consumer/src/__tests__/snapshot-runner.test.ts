import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SnapshotTinybird from '../snapshot-tinybird';
import { runAgentSnapshot } from '../snapshot-runner';
import {
  AGENT_SNAPSHOT_TARGETS,
  discoverSnapshotCopy,
  publishSnapshotManifest,
  SnapshotCopyStartRejectedError,
  snapshotJobStatus,
  startSnapshotCopy,
} from '../snapshot-tinybird';
import { makeSnapshotRunner } from './snapshot-runner-fixture';
import { axiomBindings, captureAxiomRecords } from './axiom-telemetry-fixture';

vi.mock('../snapshot-tinybird', async (importOriginal) => ({
  ...(await importOriginal<typeof SnapshotTinybird>()),
  publishSnapshotManifest: vi.fn(),
  discoverSnapshotCopy: vi.fn(),
  snapshotJobStatus: vi.fn(),
  startSnapshotCopy: vi.fn(),
}));

describe('durable snapshot runner', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-01T12:00:00Z'));
    vi.mocked(startSnapshotCopy)
      .mockReset()
      .mockImplementation(async (_env, target) => `job-${target.replaceAll('_', '-')}`);
    vi.mocked(snapshotJobStatus).mockReset().mockResolvedValue('done');
    vi.mocked(publishSnapshotManifest).mockReset().mockResolvedValue(undefined);
    vi.mocked(discoverSnapshotCopy).mockReset().mockResolvedValue(null);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('retries the losing concurrent start without starting a second Copy or releasing the owner', async () => {
    const f = await makeSnapshotRunner();
    const initial = await f.coordinator.getStats({});
    let reads = 0;
    const coordinator = new Proxy(f.coordinator, {
      get(target, name) {
        if (name === 'getStats')
          return () => (++reads <= 2 ? Promise.resolve(initial) : target.getStats({}));
        return Reflect.get(target, name);
      },
    });
    const env = {
      ...f.env,
      AGENT_DELIVERY_COORDINATOR: {
        getByName: () => coordinator,
      } as unknown as typeof f.env.AGENT_DELIVERY_COORDINATOR,
    };

    const results = await Promise.all([
      runAgentSnapshot(env, f.orgId),
      runAgentSnapshot(env, f.orgId),
    ]);

    expect(results).toEqual(
      expect.arrayContaining([
        { status: 'retry', reason: 'gate-active' },
        expect.objectContaining({ status: 'continued', generation: 1 }),
      ]),
    );
    expect(startSnapshotCopy).toHaveBeenCalledOnce();
    expect(f.capacity.acquire).toHaveBeenCalledOnce();
    expect(f.capacity.release).not.toHaveBeenCalled();
    expect(await f.coordinator.getStats({})).toMatchObject({
      lastSnapshotGeneration: 1,
      activeSnapshotGeneration: 1,
      gatePhase: 'snapshot',
    });
  });

  it('schedules one Copy at a time and atomically publishes after all nine finish', async () => {
    const f = await makeSnapshotRunner();
    await f.coordinator.scheduleSnapshot({ orgId: f.orgId });
    const started = Date.now();
    expect(await f.wake()).toMatchObject({ status: 'continued', nextCopyIndex: 0 });
    expect(startSnapshotCopy).toHaveBeenCalledOnce();
    expect(snapshotJobStatus).not.toHaveBeenCalled();
    expect(await runAgentSnapshot(f.env, f.orgId)).toEqual({ status: 'scheduled' });
    expect(await f.finish()).toMatchObject({ status: 'complete' });
    expect(Date.now() - started).toBeLessThan(5 * 60_000);
    expect(startSnapshotCopy).toHaveBeenCalledTimes(9);
    expect(snapshotJobStatus).toHaveBeenCalledTimes(9);
    expect(discoverSnapshotCopy).not.toHaveBeenCalled();
    expect(publishSnapshotManifest).toHaveBeenCalledOnce();
    expect(f.queueSend).not.toHaveBeenCalled();
    expect(f.capacity.release).toHaveBeenCalledWith({ orgId: f.orgId, generation: 1 });
    expect(await f.coordinator.getStats({})).toMatchObject({ gatePhase: 'open', dirtyDays: 0 });
  });

  it('flushes Copy checks and publication timing across separate drain and snapshot runs', async () => {
    const records = captureAxiomRecords();
    const f = await makeSnapshotRunner(undefined, axiomBindings);
    await f.coordinator.scheduleSnapshot({ orgId: f.orgId });
    const dirtySinceMs = Date.now();
    vi.setSystemTime(dirtySinceMs + 60_000);
    const drainStartedAt = Date.now();
    await f.coordinator.requestSnapshot({});
    vi.setSystemTime(drainStartedAt + 12_000);
    expect(await f.finish()).toMatchObject({ status: 'complete' });

    const { databaseSizeBytes } = await f.coordinator.getStats({});
    const checks = records.filter(({ event }) => event === 'agent_snapshot.check');
    expect(checks).toHaveLength(9);
    expect(checks[0]).toMatchObject({
      service: 'agent-consumer',
      runtime: 'cloudflare-worker',
      data: {
        orgId: f.orgId,
        generation: 1,
        copyIndex: 0,
        status: 'done',
        recovery: false,
        statusChecks: 1,
        recoveryChecks: 0,
      },
    });
    const published = records.filter(({ event }) => event === 'agent_snapshot.published');
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      service: 'agent-consumer',
      runtime: 'durable-object',
      data: {
        orgId: f.orgId,
        generation: 1,
        capturedDays: 1,
        drainDurationMs: 12_000,
        gateDurationMs: Date.now() - drainStartedAt,
        dirtyAgeMs: Date.now() - dirtySinceMs,
        databaseSizeBytes,
      },
    });
  });

  it('emits bounded agent_snapshot.check attempts for unsuccessful receipt discovery until blocked', async () => {
    const records = captureAxiomRecords();
    vi.mocked(startSnapshotCopy).mockRejectedValueOnce(new Error('connection closed'));
    const f = await makeSnapshotRunner(undefined, axiomBindings);

    expect(await f.finish()).toEqual({ status: 'blocked' });
    expect(discoverSnapshotCopy).toHaveBeenCalledTimes(3);

    const checks = records.filter(({ event }) => event === 'agent_snapshot.check');
    expect(checks).toHaveLength(3);
    expect(checks).toEqual([
      expect.objectContaining({
        service: 'agent-consumer',
        runtime: 'cloudflare-worker',
        data: expect.objectContaining({
          orgId: f.orgId,
          environment: 'prod',
          generation: 1,
          copyIndex: 0,
          recovery: true,
          status: 'not_found',
          statusChecks: 0,
          recoveryChecks: 1,
        }),
      }),
      expect.objectContaining({
        data: expect.objectContaining({
          orgId: f.orgId,
          generation: 1,
          copyIndex: 0,
          recovery: true,
          status: 'not_found',
          statusChecks: 0,
          recoveryChecks: 2,
        }),
      }),
      expect.objectContaining({
        data: expect.objectContaining({
          orgId: f.orgId,
          generation: 1,
          copyIndex: 0,
          recovery: true,
          status: 'not_found',
          statusChecks: 0,
          recoveryChecks: 3,
        }),
      }),
    ]);
    expect(checks.some(({ data }) => data?.status === 'error')).toBe(false);
    expect(Math.max(...checks.map(({ data }) => Number(data?.recoveryChecks ?? 0)))).toBe(3);
  });

  it('emits agent_snapshot.check for unavailable job status and transient lookup failures', async () => {
    const records = captureAxiomRecords();
    const firstJobId = `job-${AGENT_SNAPSHOT_TARGETS[0].replaceAll('_', '-')}`;
    vi.mocked(snapshotJobStatus).mockResolvedValueOnce(null);
    vi.mocked(discoverSnapshotCopy)
      .mockRejectedValueOnce(new Error('provider 503'))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: firstJobId, status: 'done' });
    const f = await makeSnapshotRunner(undefined, axiomBindings);

    expect(await f.finish()).toMatchObject({ status: 'complete', generation: 1 });

    const firstCopyChecks = records.filter(
      ({ event, data }) => event === 'agent_snapshot.check' && data?.copyIndex === 0,
    );
    expect(firstCopyChecks).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          orgId: f.orgId,
          generation: 1,
          copyIndex: 0,
          recovery: false,
          status: 'unavailable',
          statusChecks: 1,
          recoveryChecks: 0,
        }),
      }),
      expect.objectContaining({
        data: expect.objectContaining({
          orgId: f.orgId,
          generation: 1,
          copyIndex: 0,
          recovery: true,
          status: 'lookup_failed',
          statusChecks: 1,
          recoveryChecks: 1,
        }),
      }),
      expect.objectContaining({
        data: expect.objectContaining({
          orgId: f.orgId,
          generation: 1,
          copyIndex: 0,
          recovery: true,
          status: 'not_found',
          statusChecks: 1,
          recoveryChecks: 2,
        }),
      }),
      expect.objectContaining({
        data: expect.objectContaining({
          orgId: f.orgId,
          generation: 1,
          copyIndex: 0,
          recovery: true,
          status: 'done',
          statusChecks: 1,
          recoveryChecks: 3,
        }),
      }),
    ]);
    expect(firstCopyChecks.some(({ data }) => data?.status === 'error')).toBe(false);
  });

  it('logs a recovered Copy failure even when attaching its receipt fails', async () => {
    const records = captureAxiomRecords();
    const f = await makeSnapshotRunner(undefined, axiomBindings);
    vi.mocked(startSnapshotCopy).mockRejectedValueOnce(new Error('response lost'));
    await f.wake();
    vi.mocked(discoverSnapshotCopy).mockResolvedValueOnce({ id: 'recovered-job', status: 'error' });
    const attach = vi.fn().mockRejectedValue(new Error('claim expired'));
    const coordinator = new Proxy(f.coordinator, {
      get(target, name) {
        return name === 'attachSnapshotCopyJob' ? attach : Reflect.get(target, name);
      },
    });
    vi.spyOn(f.env.AGENT_DELIVERY_COORDINATOR, 'getByName').mockReturnValue(coordinator);

    await f.wake();

    expect(attach).toHaveBeenCalledOnce();
    const checks = records.filter(({ event }) => event === 'agent_snapshot.check');
    expect(checks).toHaveLength(1);
    expect(checks[0]?.data).toMatchObject({ status: 'error', recovery: true, recoveryChecks: 1 });
  });

  it('resets dirtyAgeMs for a new delivery arriving after publication clears all dirty days', async () => {
    const records = captureAxiomRecords();
    const f = await makeSnapshotRunner(undefined, axiomBindings);
    await f.coordinator.scheduleSnapshot({ orgId: f.orgId });
    const firstDirtySinceMs = Date.now();
    expect(await f.finish()).toMatchObject({ status: 'complete', generation: 1 });
    const firstFinishedAtMs = Date.now();
    expect(await f.coordinator.getSnapshotSchedule({})).toMatchObject({ dirtySinceMs: null });

    vi.setSystemTime(firstFinishedAtMs + 45_000);
    const secondDirtySinceMs = Date.now();
    const day = new Date(secondDirtySinceMs).toISOString().slice(0, 10);
    const payloadSha256 = 'b'.repeat(64);
    await f.coordinator.reserve({
      deliveryId: 'delivery-2',
      payloadSha256,
      dirtyDays: [day],
      createdAtMs: secondDirtySinceMs,
      expiresAtMs: secondDirtySinceMs + 60_000,
    });
    await f.coordinator.finishDelivery({
      deliveryId: 'delivery-2',
      payloadSha256,
      orgId: f.orgId,
      hasReservation: true,
      plannedDirtyDays: [day],
    });
    expect(await f.coordinator.getSnapshotSchedule({})).toMatchObject({
      dirtySinceMs: secondDirtySinceMs,
    });

    expect(await f.finish()).toMatchObject({ status: 'complete', generation: 2 });
    const secondFinishedAtMs = Date.now();

    const published = records.filter(({ event }) => event === 'agent_snapshot.published');
    expect(published).toHaveLength(2);
    expect(published[0]).toMatchObject({
      data: {
        orgId: f.orgId,
        generation: 1,
        dirtyAgeMs: firstFinishedAtMs - firstDirtySinceMs,
      },
    });
    expect(published[1]).toMatchObject({
      data: {
        orgId: f.orgId,
        generation: 2,
        dirtyAgeMs: secondFinishedAtMs - secondDirtySinceMs,
      },
    });
  });

  it('returns without polling and fences duplicate wake-ups for a running job', async () => {
    vi.mocked(snapshotJobStatus).mockResolvedValue('working');
    const f = await makeSnapshotRunner();
    await f.wake();
    await f.wake();
    expect(snapshotJobStatus).toHaveBeenCalledOnce();
    await runAgentSnapshot(f.env, f.orgId);
    await runAgentSnapshot(f.env, f.orgId);
    expect(snapshotJobStatus).toHaveBeenCalledOnce();
    expect(publishSnapshotManifest).not.toHaveBeenCalled();
    expect(f.capacity.release).not.toHaveBeenCalled();
    expect(await f.coordinator.getStats({})).toMatchObject({ gatePhase: 'snapshot' });
  });

  it('blocks an indefinitely running job after its persisted check budget', async () => {
    vi.mocked(snapshotJobStatus).mockResolvedValue('working');
    const f = await makeSnapshotRunner();
    expect(await f.finish()).toEqual({ status: 'blocked' });
    expect(snapshotJobStatus).toHaveBeenCalledTimes(15);
    expect(discoverSnapshotCopy).not.toHaveBeenCalled();
    expect(publishSnapshotManifest).not.toHaveBeenCalled();
    expect(f.capacity.release).not.toHaveBeenCalled();
  });

  it('recovers a lost start response once, without submitting the Copy twice', async () => {
    vi.mocked(startSnapshotCopy).mockRejectedValueOnce(new Error('connection closed'));
    vi.mocked(discoverSnapshotCopy).mockResolvedValueOnce({
      id: 'recovered-job',
      status: 'working',
    });
    const f = await makeSnapshotRunner();
    await f.wake();
    expect(publishSnapshotManifest).not.toHaveBeenCalled();
    expect(await f.finish()).toMatchObject({ status: 'complete' });
    expect(discoverSnapshotCopy).toHaveBeenCalledOnce();
    expect(startSnapshotCopy).toHaveBeenCalledTimes(9);
    expect(snapshotJobStatus).toHaveBeenCalledWith(f.env, 'recovered-job');
  });

  it('preserves a submitted Copy when continuation scheduling fails and finishes on retry', async () => {
    const f = await makeSnapshotRunner();
    let schedulingCalls = 0;
    const coordinator = new Proxy(f.coordinator, {
      get(target, name) {
        if (name === 'scheduleSnapshotContinuation')
          return async (...args: Parameters<typeof target.scheduleSnapshotContinuation>) => {
            if (++schedulingCalls === 2) throw new Error('Continuation RPC failed');
            return target.scheduleSnapshotContinuation(...args);
          };
        return Reflect.get(target, name);
      },
    });
    f.env.AGENT_DELIVERY_COORDINATOR = {
      getByName: () => coordinator,
    } as unknown as typeof f.env.AGENT_DELIVERY_COORDINATOR;

    await expect(f.wake()).rejects.toThrow();
    expect(startSnapshotCopy).toHaveBeenCalledOnce();
    expect(await f.coordinator.getOutstandingSnapshotCopyIntents({})).toEqual([
      expect.objectContaining({
        generation: 1,
        jobId: `job-${AGENT_SNAPSHOT_TARGETS[0].replaceAll('_', '-')}`,
      }),
    ]);
    expect(await f.finish()).toMatchObject({ status: 'complete', generation: 1 });
    expect(startSnapshotCopy).toHaveBeenCalledTimes(9);
    expect(discoverSnapshotCopy).not.toHaveBeenCalled();
    expect(await f.coordinator.getStats({})).toMatchObject({ gatePhase: 'open', dirtyDays: 0 });
  });

  it('bounds ambiguous-start recovery and resumes the same receipt after operator intervention', async () => {
    vi.mocked(startSnapshotCopy).mockRejectedValueOnce(new Error('connection closed'));
    const f = await makeSnapshotRunner();
    expect(await f.finish()).toEqual({ status: 'blocked' });
    expect(discoverSnapshotCopy).toHaveBeenCalledTimes(3);
    expect(startSnapshotCopy).toHaveBeenCalledOnce();
    const state = await f.coordinator.getSnapshotSchedule({});
    expect(state.check?.blockedReason).toContain('receipt');
    await f.coordinator.resumeSnapshot({
      orgId: f.orgId,
      generation: 1,
      reason: 'Provider receipt now available',
    });
    vi.mocked(discoverSnapshotCopy).mockResolvedValueOnce({ id: 'recovered-job', status: 'done' });
    expect(await f.finish()).toMatchObject({ status: 'complete' });
    expect(startSnapshotCopy).toHaveBeenCalledTimes(9);
  });

  it('uses exceptional recovery for a missing Jobs API receipt, not on every pending response', async () => {
    vi.mocked(snapshotJobStatus).mockResolvedValueOnce(null);
    vi.mocked(discoverSnapshotCopy).mockResolvedValueOnce({
      id: `job-${AGENT_SNAPSHOT_TARGETS[0].replaceAll('_', '-')}`,
      status: 'done',
    });
    const f = await makeSnapshotRunner();
    await f.wake();
    await f.wake();
    expect(discoverSnapshotCopy).not.toHaveBeenCalled();
    expect(await f.finish()).toMatchObject({ status: 'complete' });
    expect(discoverSnapshotCopy).toHaveBeenCalledOnce();
  });

  it('blocks a terminal job across queue retries and new dirty scheduling until operator resume', async () => {
    vi.mocked(snapshotJobStatus).mockResolvedValueOnce('error');
    const f = await makeSnapshotRunner();
    await f.wake();
    await expect(f.wake()).rejects.toThrow('Copy job');
    expect(publishSnapshotManifest).not.toHaveBeenCalled();
    expect(await f.coordinator.getStats({})).toMatchObject({ gatePhase: 'open', dirtyDays: 1 });
    expect(await f.coordinator.getSnapshotSchedule({})).toMatchObject({
      failure: { generation: 1, reason: expect.stringContaining('job') },
    });
    expect(f.capacity.release).toHaveBeenCalledOnce();
    await f.coordinator.scheduleSnapshot({ orgId: f.orgId });
    for (let attempt = 0; attempt < 3; attempt += 1)
      expect(await runAgentSnapshot(f.env, f.orgId)).toEqual({ status: 'blocked' });
    await expect(f.coordinator.beginSnapshot({ claimId: 'unexpected' })).rejects.toThrow(
      'operator recovery',
    );
    expect(startSnapshotCopy).toHaveBeenCalledOnce();
    await f.coordinator.resumeSnapshot({
      orgId: f.orgId,
      generation: 1,
      reason: 'Provider job failure investigated',
    });
    expect(await f.finish()).toMatchObject({ status: 'complete', generation: 2 });
    expect(startSnapshotCopy).toHaveBeenCalledTimes(10);
  });

  it('blocks a rejected start without retaining an intent, then resumes a new generation', async () => {
    vi.mocked(startSnapshotCopy).mockRejectedValueOnce(new SnapshotCopyStartRejectedError(400));
    const f = await makeSnapshotRunner();
    await expect(f.wake()).rejects.toThrow('HTTP 400');
    expect(await f.coordinator.getOutstandingSnapshotCopyIntents({})).toEqual([]);
    expect(await f.coordinator.getStats({})).toMatchObject({ gatePhase: 'open', dirtyDays: 1 });
    expect(await f.coordinator.getSnapshotSchedule({})).toMatchObject({
      failure: { generation: 1, reason: 'Snapshot Copy start failed: HTTP 400' },
    });
    expect(f.capacity.release).toHaveBeenCalledOnce();
    await f.coordinator.scheduleSnapshotContinuation({ orgId: f.orgId });
    expect(await f.wake()).toEqual({ status: 'blocked' });
    expect(startSnapshotCopy).toHaveBeenCalledOnce();
    await f.coordinator.resumeSnapshot({
      orgId: f.orgId,
      generation: 1,
      reason: 'Provider request corrected',
    });
    expect(await f.finish()).toMatchObject({ status: 'complete', generation: 2 });
  });

  it('does not start any Copy without a durable capacity slot', async () => {
    const f = await makeSnapshotRunner();
    f.capacity.acquire.mockResolvedValue(false);
    expect(await f.wake()).toMatchObject({ status: 'scheduled' });
    expect(await f.coordinator.getStats({})).toMatchObject({
      gatePhase: 'open',
      dirtyDays: 1,
      activeSnapshotGeneration: null,
    });
    expect(startSnapshotCopy).not.toHaveBeenCalled();
    expect(snapshotJobStatus).not.toHaveBeenCalled();
    f.capacity.acquire.mockResolvedValue(true);
    expect(await f.finish()).toMatchObject({ status: 'complete' });
  });

  it('retries manifest publication with the same timestamp and without rerunning Copies', async () => {
    vi.mocked(publishSnapshotManifest).mockRejectedValueOnce(new Error('lost manifest response'));
    const f = await makeSnapshotRunner();
    expect(await f.finish()).toMatchObject({ status: 'complete' });
    expect(startSnapshotCopy).toHaveBeenCalledTimes(9);
    const calls = vi.mocked(publishSnapshotManifest).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]![1]).toEqual(calls[1]![1]);
  });

  it('does not continue a snapshot once erasure starts', async () => {
    const f = await makeSnapshotRunner();
    await f.wake();
    await f.coordinator.beginErasure({});
    expect(await f.wake()).toEqual({ status: 'idle' });
    expect(snapshotJobStatus).not.toHaveBeenCalled();
    expect(f.capacity.release).not.toHaveBeenCalled();
  });
});
