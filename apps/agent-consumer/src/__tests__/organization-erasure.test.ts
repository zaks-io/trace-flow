import { describe, expect, it, vi } from 'vitest';
import { fetchPipe } from '@trace-flow/tinybird-client/read';
import type * as TinybirdRead from '@trace-flow/tinybird-client/read';
import type { AgentConsumerEnv } from '../context';
import { AGENT_DEAD_LETTERS_INSTANCE_NAME } from '../dead-letters';
import { eraseAgentOrganization } from '../organization-erasure';

vi.mock('@trace-flow/tinybird-client/read', async (importOriginal) => ({
  ...(await importOriginal<typeof TinybirdRead>()),
  fetchPipe: vi.fn(),
}));

function fixture(jobId?: string) {
  let settled = false;
  const intent = {
    generation: 1,
    target: 'agent_usage_daily_snapshots',
    copyAttempt: 16,
    startedAt: Date.now(),
    ...(jobId ? { jobId } : {}),
  };
  const coordinator = {
    beginErasure: vi.fn(async () => undefined),
    getOutstandingSnapshotCopyIntents: vi.fn(async () => [intent]),
    attachErasureSnapshotCopyJob: vi.fn(async () => undefined),
    settleErasureSnapshotCopyIntent: vi.fn(async () => {
      settled = true;
    }),
    abandonErasureSnapshot: vi.fn(async () => undefined),
    getErasureState: vi.fn(async () => ({ ready: settled })),
  };
  const discardOrganizationDlq = vi.fn(async () => ({
    deleted: 1,
    nextAfterId: null as number | null,
  }));
  const list = vi.fn(async ({ prefix }: { prefix: string }) => ({
    objects: [{ key: `${prefix}delivery` }],
    truncated: false,
  }));
  const remove = vi.fn(async () => undefined);
  const env = {
    TINYBIRD_HOST: 'https://tinybird.test',
    TINYBIRD_AGENT_SNAPSHOT_TOKEN: 'narrow-test-token',
    TINYBIRD_AGENT_SNAPSHOT_JOBS_TOKEN: 'narrow-test-token',
    AGENT_DELIVERY_COORDINATOR: { getByName: vi.fn(() => coordinator) },
    AGENT_DEAD_LETTERS: {
      getByName: vi.fn((name: string) => {
        if (name === AGENT_DEAD_LETTERS_INSTANCE_NAME) return { discardOrganizationDlq };
        throw new Error('Unexpected erasure scope');
      }),
    },
    AGENT_DELIVERIES: { list, delete: remove },
  } as unknown as AgentConsumerEnv;
  return { env, coordinator, discardOrganizationDlq, list, remove };
}

describe('agent organization erasure', () => {
  it('keeps an unknown Copy start unresolved when discovery finds no job', async () => {
    const f = fixture();
    vi.mocked(fetchPipe).mockResolvedValueOnce([]);
    expect(await eraseAgentOrganization(f.env, 'org-1')).toEqual({ ready: false });
    expect(f.coordinator.settleErasureSnapshotCopyIntent).not.toHaveBeenCalled();
    expect(f.env.AGENT_DEAD_LETTERS.getByName).not.toHaveBeenCalled();
    expect(f.remove).not.toHaveBeenCalled();
  });

  it('waits for discovered jobs to finish before deleting data', async () => {
    const f = fixture();
    vi.mocked(fetchPipe).mockResolvedValueOnce([{ job_id: 'job-1', status: 'working' }]);
    expect(await eraseAgentOrganization(f.env, 'org-1')).toEqual({ ready: false });
    expect(f.coordinator.attachErasureSnapshotCopyJob).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-1' }),
    );
    expect(f.env.AGENT_DEAD_LETTERS.getByName).not.toHaveBeenCalled();
  });

  it('removes only the requested tenant buffers after confirmed job termination', async () => {
    const f = fixture('job-1');
    vi.mocked(fetchPipe).mockResolvedValueOnce([{ job_id: 'job-1', status: 'done' }]);
    expect(await eraseAgentOrganization(f.env, 'org-1')).toEqual({ ready: true });
    expect(f.remove.mock.calls).toEqual([
      [['agent-deliveries/org-1/delivery']],
      [['agent-delivery-rows/org-1/delivery']],
    ]);
    expect(f.env.AGENT_DEAD_LETTERS.getByName).toHaveBeenCalledExactlyOnceWith(
      AGENT_DEAD_LETTERS_INSTANCE_NAME,
    );
    expect(f.discardOrganizationDlq).toHaveBeenCalledWith('org-1', {
      afterId: undefined,
      limit: 100,
    });
  });

  it('continues the shared DLQ scan without treating a partial page as complete', async () => {
    const f = fixture('job-1');
    vi.mocked(fetchPipe).mockResolvedValueOnce([{ job_id: 'job-1', status: 'done' }]);
    f.discardOrganizationDlq.mockResolvedValueOnce({ deleted: 0, nextAfterId: 200 });
    expect(await eraseAgentOrganization(f.env, 'org-1', 100)).toEqual({
      ready: false,
      nextAfterId: 200,
    });
    expect(f.discardOrganizationDlq).toHaveBeenCalledWith('org-1', { afterId: 100, limit: 100 });
    expect(f.remove).not.toHaveBeenCalled();
  });

  it('rejects a different job receipt instead of assuming the original job settled', async () => {
    const f = fixture('job-1');
    vi.mocked(fetchPipe).mockResolvedValueOnce([{ job_id: 'job-2', status: 'done' }]);
    await expect(eraseAgentOrganization(f.env, 'org-1')).rejects.toThrow('durable intent');
    expect(f.remove).not.toHaveBeenCalled();
  });
});
