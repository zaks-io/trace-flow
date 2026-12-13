import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SnapshotTinybird from '../snapshot-tinybird';
import {
  AGENT_SNAPSHOT_TARGETS,
  discoverSnapshotCopy,
  startSnapshotCopy,
} from '../snapshot-tinybird';
import { makeSnapshotRunner } from './snapshot-runner-fixture';

vi.mock('../snapshot-tinybird', async (importOriginal) => ({
  ...(await importOriginal<typeof SnapshotTinybird>()),
  publishSnapshotManifest: vi.fn(),
  discoverSnapshotCopy: vi.fn(),
  snapshotJobStatus: vi.fn(async () => 'done'),
  startSnapshotCopy: vi.fn(),
}));

describe('snapshot model grouping', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-01T12:00:00Z'));
    vi.mocked(startSnapshotCopy)
      .mockReset()
      .mockImplementation(async (_env, target) => `job-${target.replaceAll('_', '-')}`);
    vi.mocked(discoverSnapshotCopy)
      .mockReset()
      .mockResolvedValue({ id: 'recovered', status: 'done' });
  });
  afterEach(() => vi.useRealTimers());

  const claim = { claimId: 'old-runner', generation: 1 };
  const intent = () => ({
    ...claim,
    target: AGENT_SNAPSHOT_TARGETS[0],
    copyAttempt: 1,
    copyIndex: 0,
    startedAt: Date.now(),
  });

  it('migrates an active legacy generation with an unresolved Copy, then groups only the next generation', async () => {
    const f = await makeSnapshotRunner();
    const { coordinator } = f;
    await coordinator.beginSnapshot({ claimId: claim.claimId });
    await coordinator.recordSnapshotCopyIntent(intent());
    await coordinator.releaseSnapshotClaim(claim);
    // Restore the exact pre-upgrade table shape before instantiating the upgraded coordinator.
    await f.withStorage((storage) => {
      storage.sql.exec('ALTER TABLE snapshot_progress DROP COLUMN grouping_version');
    });
    expect(await f.finish()).toMatchObject({ status: 'complete', generation: 1 });
    expect(discoverSnapshotCopy).toHaveBeenCalledWith(
      f.env,
      f.orgId,
      expect.objectContaining({
        target: AGENT_SNAPSHOT_TARGETS[0],
        generation: 1,
        copyAttempt: 1,
      }),
      1,
    );
    const starts = vi.mocked(startSnapshotCopy).mock.calls;
    expect(starts.map(([, target, copy]) => [target, copy.groupingVersion])).toEqual(
      AGENT_SNAPSHOT_TARGETS.slice(1).map((target) => [target, 1]),
    );

    const delivery = { deliveryId: 'delivery-2', payloadSha256: 'b'.repeat(64) };
    await coordinator.reserve({
      ...delivery,
      dirtyDays: ['2026-10-01'],
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
    });
    await coordinator.complete(delivery);
    expect(await f.finish()).toMatchObject({ status: 'complete', generation: 2 });
    expect(
      starts
        .slice(AGENT_SNAPSHOT_TARGETS.length - 1)
        .map(([, target, copy]) => [target, copy.groupingVersion]),
    ).toEqual(AGENT_SNAPSHOT_TARGETS.map((target) => [target, 2]));
  });

  it('refuses incompatible starts before persisting an intent and keeps the pin across claims', async () => {
    const { coordinator } = await makeSnapshotRunner();
    await expect(
      coordinator.beginSnapshot({ claimId: claim.claimId, groupingVersion: 3 as 2 }),
    ).rejects.toThrow('invalid snapshot grouping version');
    await coordinator.beginSnapshot({ claimId: claim.claimId, groupingVersion: 2 });
    await expect(coordinator.recordSnapshotCopyIntent(intent())).rejects.toThrow(
      'grouping version',
    );
    await expect(
      coordinator.recordSnapshotCopyIntent({ ...intent(), groupingVersion: 1 }),
    ).rejects.toThrow('grouping version');
    expect(await coordinator.getOutstandingSnapshotCopyIntents({})).toEqual([]);
    expect(await coordinator.renewSnapshotClaim(claim)).toMatchObject({ groupingVersion: 2 });
    expect(await coordinator.releaseSnapshotClaim(claim)).toMatchObject({ groupingVersion: 2 });
    expect(await coordinator.claimSnapshot({ claimId: 'legacy' })).toBeNull();
    expect(
      await coordinator.claimSnapshot({ claimId: 'replacement', maxGroupingVersion: 2 }),
    ).toMatchObject({
      groupingVersion: 2,
      generation: 1,
      nextCopyIndex: 0,
    });
  });

  it('fails closed on an unknown stored version before starting any Copy', async () => {
    const f = await makeSnapshotRunner();
    await f.coordinator.beginSnapshot({ claimId: claim.claimId, groupingVersion: 2 });
    await f.coordinator.releaseSnapshotClaim(claim);
    await f.withStorage((storage) => {
      storage.sql.exec('UPDATE snapshot_progress SET grouping_version = 3');
    });
    await expect(f.wake()).rejects.toThrow('invalid snapshot grouping version');
    expect(startSnapshotCopy).not.toHaveBeenCalled();
  });
});
