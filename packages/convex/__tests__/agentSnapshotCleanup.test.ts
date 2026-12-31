import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupAgentSnapshots,
  cleanupAgentSnapshotsBatch,
  type DeleteSlotController,
  type OrgCleanupCompletion,
} from '../agentSnapshotCleanupLib';
import {
  cleanupTestEnv,
  createMemoryDeleteSlot,
  mockCleanupTransport,
  oldSnapshotPointer,
} from './agentSnapshotCleanup.helpers';

const env = cleanupTestEnv;
const old = oldSnapshotPointer;
const transport = mockCleanupTransport;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('superseded snapshot cleanup', () => {
  it('deletes only superseded generations after the reader grace, keeping cross-day commits whole', async () => {
    const { deletes, pipeParams, requests, maxActiveJobs } = transport([
      old,
      { SnapshotDay: '2026-09-12', SnapshotGeneration: 12, PublishedAt: '2026-09-13 00:59:00.000' },
    ]);
    const hash = await cleanupAgentSnapshots(env, "org'quoted", undefined, undefined);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(deletes).toHaveLength(10);
    expect(Object.fromEntries(pipeParams[0]!)).toMatchObject({
      oldest_day: '2025-09-13',
      today_day: '2026-09-13',
    });
    expect(deletes[0]!.condition).toContain("OrgId = 'org\\'quoted'");
    expect(deletes[0]!.condition).toContain(
      "SnapshotDay = '2026-09-10' AND SnapshotGeneration < 10",
    );
    expect(deletes[0]!.condition).not.toContain('2026-09-12');
    expect(deletes[9]!.condition).toContain(
      "arrayAll(day -> ((day = toDate('2026-09-10') AND SnapshotGeneration < 10)), SnapshotDays)",
    );
    expect(deletes[9]!.condition).not.toContain('2026-09-12');
    expect(requests).toEqual(
      deletes.flatMap((deletion, index) => [
        `delete:${deletion.datasource}`,
        `status:job-${index + 1}`,
      ]),
    );
    expect(maxActiveJobs()).toBe(1);
  });

  it('uses each day generation so a quiet baseline day does not prevent hot-day cleanup', async () => {
    const { deletes } = transport([
      { ...old, SnapshotDay: '2026-09-01', SnapshotGeneration: 1 },
      { ...old, SnapshotDay: '2026-09-12', SnapshotGeneration: 3 },
    ]);
    await cleanupAgentSnapshots(env, 'org', undefined, undefined);
    expect(deletes[9]!.condition).toBe(
      "OrgId = 'org' AND notEmpty(SnapshotDays) AND arrayAll(day -> ((day = toDate('2026-09-01') AND SnapshotGeneration < 1) OR (day = toDate('2026-09-12') AND SnapshotGeneration < 3)), SnapshotDays)",
    );
  });

  it('cleans an active day through the latest generation outside the reader grace', async () => {
    const { deletes, pipeParams } = transport([
      // Tinybird applies the cutoff before grouping, so generation 48 is the safe pointer
      // even though generations 49 and 50 were published during the ten-minute grace.
      {
        SnapshotDay: '2026-09-12',
        SnapshotGeneration: 48,
        PublishedAt: '2026-09-13 00:45:00.000',
      },
    ]);

    await cleanupAgentSnapshots(env, 'org', undefined, undefined);

    expect(pipeParams[0]!.get('cutoff_ms')).toBe(String(Date.parse('2026-09-13T00:50:00Z')));
    expect(deletes).toHaveLength(10);
    for (const { condition } of deletes) {
      expect(condition.match(/SnapshotGeneration < [0-9]+/g)).toEqual(['SnapshotGeneration < 48']);
    }
    expect(deletes[0]!.condition).toContain(
      "SnapshotDay = '2026-09-12' AND SnapshotGeneration < 48",
    );
    expect(deletes[9]!.condition).toContain(
      "day = toDate('2026-09-12') AND SnapshotGeneration < 48",
    );
  });

  it('skips a recent pointer if an older endpoint ignores the cutoff', async () => {
    const { deletes } = transport([
      { ...old, SnapshotGeneration: 50, PublishedAt: '2026-09-13 00:59:00.000' },
    ]);

    expect(await cleanupAgentSnapshots(env, 'org', undefined, undefined)).toBeNull();
    expect(deletes).toHaveLength(0);
  });

  it('skips unchanged pointers within a day and retries daily for late abandoned Copy writes', async () => {
    const { deletes } = transport([old]);
    const hash = await cleanupAgentSnapshots(env, 'org', undefined, undefined);
    deletes.length = 0;
    expect(await cleanupAgentSnapshots(env, 'org', hash!, Date.now())).toBeNull();
    expect(deletes).toHaveLength(0);
    await cleanupAgentSnapshots(env, 'org', hash!, Date.now() - 86_400_000);
    expect(deletes).toHaveLength(10);
  });

  it('does not report cleanup completion when a deletion job fails', async () => {
    const { deletes } = transport([old], true);
    await expect(cleanupAgentSnapshots(env, 'org', undefined, undefined)).rejects.toThrow(
      'deletion job failed',
    );
    expect(deletes).toHaveLength(1);
  });

  it('rejects duplicate day pointers before requesting any mutation', async () => {
    const { deletes } = transport([old, old]);
    await expect(cleanupAgentSnapshots(env, 'org', undefined, undefined)).rejects.toThrow(
      'bounded unique day set',
    );
    expect(deletes).toHaveLength(0);
  });

  it('batches multiple organizations into O(10) per-datasource deletes with SQL escaping and reader grace', async () => {
    // Seed exact unchanged fingerprint for org-unchanged first
    const seedTransport = transport([old]);
    const unchangedFingerprint = await cleanupAgentSnapshots(
      env,
      'org-unchanged',
      undefined,
      undefined,
    );
    expect(seedTransport.deletes).toHaveLength(10);

    const { deletes, maxActiveJobs } = transport({
      rowsByOrg: {
        'org-a': [
          {
            SnapshotDay: '2026-09-10',
            SnapshotGeneration: 4,
            PublishedAt: '2026-09-13 00:00:00.000',
          },
          // Within 10m reader grace — must be excluded
          {
            SnapshotDay: '2026-09-12',
            SnapshotGeneration: 9,
            PublishedAt: '2026-09-13 00:55:00.000',
          },
        ],
        "org'b\\line\n": [
          {
            SnapshotDay: '2026-09-11',
            SnapshotGeneration: 7,
            PublishedAt: '2026-09-13 00:10:00.000',
          },
        ],
        'org-unchanged': [old],
        'org-grace-only': [
          {
            SnapshotDay: '2026-09-12',
            SnapshotGeneration: 2,
            PublishedAt: '2026-09-13 00:55:00.000',
          },
        ],
      },
    });

    const result = await cleanupAgentSnapshotsBatch(env, [
      { orgId: 'org-a' },
      { orgId: 'org-a' }, // duplicate input should be deduplicated
      { orgId: "org'b\\line\n" },
      {
        orgId: 'org-unchanged',
        previousFingerprint: unchangedFingerprint!,
        previousCleanupAt: Date.now() - 60_000,
      },
      { orgId: 'org-grace-only' },
    ]);

    expect(result.failed).toEqual([]);
    expect(result.skipped).toBe(2);
    expect(result.completed.map((entry) => entry.orgId)).toEqual(['org-a', "org'b\\line\n"]);
    // 10 batched mutations total (9 targets + 1 manifest) instead of 20
    expect(deletes).toHaveLength(10);
    expect(maxActiveJobs()).toBe(1);
    expect(deletes[0]!.condition).toBe(
      "(OrgId = 'org-a' AND ((SnapshotDay = '2026-09-10' AND SnapshotGeneration < 4))) OR (OrgId = 'org\\'b\\\\line\\n' AND ((SnapshotDay = '2026-09-11' AND SnapshotGeneration < 7)))",
    );
    expect(deletes[0]!.condition).not.toContain('2026-09-12');
    expect(deletes[0]!.condition).not.toContain('org-unchanged');
    expect(deletes[9]!.datasource).toBe('agent_snapshot_manifest');
    expect(deletes[9]!.condition).toBe(
      "(OrgId = 'org-a' AND notEmpty(SnapshotDays) AND arrayAll(day -> ((day = toDate('2026-09-10') AND SnapshotGeneration < 4)), SnapshotDays)) OR (OrgId = 'org\\'b\\\\line\\n' AND notEmpty(SnapshotDays) AND arrayAll(day -> ((day = toDate('2026-09-11') AND SnapshotGeneration < 7)), SnapshotDays))",
    );
  });

  it('splits batches when combined SQL exceeds maxConditionBytes and isolates chunk/pointer failures', async () => {
    const persistedChunks: OrgCleanupCompletion[][] = [];
    const { deletes } = transport({
      rowsByOrg: {
        'org-1': [old],
        'org-bad-date': [
          {
            SnapshotDay: '2026-02-31',
            SnapshotGeneration: 5,
            PublishedAt: '2026-09-13 00:00:00.000',
          },
        ],
        'org-fetch-error': new Error('pipe boom'),
        'org-2': [
          {
            SnapshotDay: '2026-09-11',
            SnapshotGeneration: 6,
            PublishedAt: '2026-09-13 00:00:00.000',
          },
        ],
        'org-3': [
          {
            SnapshotDay: '2026-09-09',
            SnapshotGeneration: 8,
            PublishedAt: '2026-09-13 00:00:00.000',
          },
        ],
      },
      // Fail on chunk 2's second datasource delete (callIndex 11)
      failOnDeleteCall: (callIndex) => callIndex === 11,
    });

    const result = await cleanupAgentSnapshotsBatch(
      env,
      [
        { orgId: 'org-1' },
        { orgId: 'org-bad-date' },
        { orgId: 'org-fetch-error' },
        { orgId: 'org-2' },
        { orgId: 'org-3' },
      ],
      {
        maxConditionBytes: 300,
        onChunkCompleted: async (chunkCompleted) => {
          persistedChunks.push(chunkCompleted);
        },
      },
    );

    // Chunk 1 ([org-1, org-2]) completed all 10 datasources and persisted immediately
    expect(persistedChunks).toHaveLength(1);
    expect(persistedChunks[0]!.map((entry) => entry.orgId)).toEqual(['org-1', 'org-2']);
    expect(result.completed.map((entry) => entry.orgId)).toEqual(['org-1', 'org-2']);
    // Pointer errors (org-bad-date, org-fetch-error) and failed chunk 2 (org-3) are reported as failed
    expect(result.failed.map((entry) => entry.orgId)).toEqual([
      'org-bad-date',
      'org-fetch-error',
      'org-3',
    ]);
    // 10 deletes for chunk 1 + 2 deletes in chunk 2 (second fails)
    expect(deletes).toHaveLength(12);
    for (const del of deletes) {
      expect(new TextEncoder().encode(del.condition).byteLength).toBeLessThanOrEqual(300);
    }
  });

  it('aborts cleanly before issuing deletes when deadline has already passed', async () => {
    const { deletes } = transport([old]);
    const result = await cleanupAgentSnapshotsBatch(env, [{ orgId: 'org-a' }], {
      deadlineMs: Date.now(),
    });
    expect(result.completed).toEqual([]);
    expect(result.failed).toEqual([
      { orgId: 'org-a', error: 'Tinybird deletion has not completed before its deadline' },
    ]);
    expect(deletes).toHaveLength(0);
  });

  it('aborts a stalled pointer read via signal so healthy sibling orgs still complete deletes', async () => {
    let aborted = false;
    const { deletes } = transport({
      rowsByOrg: {
        'org-healthy': [old],
      },
      onPipeRequest: (orgId, init) => {
        if (orgId !== 'org-stalled') return undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            const reason: unknown = init.signal?.reason;
            reject(reason instanceof Error ? reason : new Error('aborted'));
          });
        });
      },
    });

    const result = await cleanupAgentSnapshotsBatch(
      env,
      [{ orgId: 'org-healthy' }, { orgId: 'org-stalled' }],
      {
        deadlineMs: Date.now() + 10_000,
        pointerFetchTimeoutMs: 50,
      },
    );

    expect(aborted).toBe(true);
    expect(result.failed).toEqual([
      { orgId: 'org-stalled', error: 'Snapshot cleanup pointer read timed out after 50ms' },
    ]);
    expect(result.completed.map((entry) => entry.orgId)).toEqual(['org-healthy']);
    expect(deletes).toHaveLength(10);
    expect(deletes[0]!.condition).toContain("OrgId = 'org-healthy'");
  });

  it('rejects an individual org whose predicate exceeds maxConditionBytes without blocking siblings', async () => {
    const { deletes } = transport({
      rowsByOrg: {
        'org-fits': [old],
        'org-oversized': [
          { ...old, SnapshotDay: '2026-09-01', SnapshotGeneration: 2 },
          { ...old, SnapshotDay: '2026-09-02', SnapshotGeneration: 3 },
          { ...old, SnapshotDay: '2026-09-03', SnapshotGeneration: 4 },
        ],
      },
    });

    // 100-byte cap rejects even the 1-day singleton (~142-byte manifest predicate)
    const tooSmall = await cleanupAgentSnapshotsBatch(env, [{ orgId: 'org-fits' }], {
      maxConditionBytes: 100,
    });
    expect(tooSmall.completed).toEqual([]);
    expect(tooSmall.failed).toEqual([
      {
        orgId: 'org-fits',
        error: 'Snapshot cleanup delete condition exceeds maxConditionBytes (100)',
      },
    ]);
    expect(deletes).toHaveLength(0);

    // 200-byte cap accepts the 1-day org while rejecting the 3-day oversized org individually
    const mixed = await cleanupAgentSnapshotsBatch(
      env,
      [{ orgId: 'org-fits' }, { orgId: 'org-oversized' }],
      { maxConditionBytes: 200 },
    );
    expect(mixed.completed.map((entry) => entry.orgId)).toEqual(['org-fits']);
    expect(mixed.failed).toEqual([
      {
        orgId: 'org-oversized',
        error: 'Snapshot cleanup delete condition exceeds maxConditionBytes (200)',
      },
    ]);
    expect(deletes).toHaveLength(10);
    for (const del of deletes) {
      expect(new TextEncoder().encode(del.condition).byteLength).toBeLessThanOrEqual(200);
    }
  });

  it('clears a terminally failed, cancelled, or expired pendingDeleteJobId and lets the next batch proceed', async () => {
    const { deletes } = transport({
      defaultRows: [old],
      onJobStatus: (jobId) => {
        if (jobId === 'job-prev-error') return 'error';
        if (jobId === 'job-prev-cancelled') return 'cancelled';
        if (jobId === 'job-prev-expired') return new Response('not found', { status: 404 });
        return 'done';
      },
    });

    for (const prevJobId of ['job-prev-error', 'job-prev-cancelled', 'job-prev-expired']) {
      deletes.length = 0;
      const slot = createMemoryDeleteSlot({
        jobId: prevJobId,
        owner: 'prior-owner',
        status: 'running',
      });
      const result = await cleanupAgentSnapshotsBatch(env, [{ orgId: 'org-a' }], {
        deleteSlot: slot.controller,
      });
      expect(result.failed).toEqual([]);
      expect(result.completed.map((entry) => entry.orgId)).toEqual(['org-a']);
      expect(slot.events[0]).toBe(`release:job:${prevJobId}`);
      expect(slot.state.jobId).toBeUndefined();
      expect(deletes).toHaveLength(10);
    }
  });

  it('clears the delete slot immediately on terminal failure or definitive 403 rejection, but marks uncertain on recordJob failure', async () => {
    const terminalSlot = createMemoryDeleteSlot();
    transport([old], true);

    const terminalResult = await cleanupAgentSnapshotsBatch(env, [{ orgId: 'org-a' }], {
      deleteSlot: terminalSlot.controller,
    });
    expect(terminalResult.completed).toEqual([]);
    expect(terminalResult.failed).toEqual([
      { orgId: 'org-a', error: 'Tinybird deletion job failed' },
    ]);
    expect(terminalSlot.events).toContain('record:job-1');
    expect(terminalSlot.events).toContain('release:job:job-1');
    expect(terminalSlot.state.jobId).toBeUndefined();
    expect(terminalSlot.state.owner).toBeUndefined();

    // Definitive HTTP 403 rejection releases the slot immediately
    const rejectedSlot = createMemoryDeleteSlot();
    transport({
      defaultRows: [old],
      onDeleteRequest: () => new Response('forbidden', { status: 403 }),
    });
    const rejectedResult = await cleanupAgentSnapshotsBatch(env, [{ orgId: 'org-a' }], {
      deleteSlot: rejectedSlot.controller,
    });
    expect(rejectedResult.failed[0]?.error).toBe('Tinybird row deletion failed: HTTP 403');
    expect(rejectedSlot.state.owner).toBeUndefined();
    expect(rejectedSlot.state.status).toBeUndefined();

    // Convex recordJob write failure after POST leaves slot uncertain so next batch reconciles via /v0/jobs
    let failNextRecord = true;
    const baseSlot = createMemoryDeleteSlot();
    const wrappedSlot: DeleteSlotController = {
      ...baseSlot.controller,
      recordJob: async (args) => {
        if (failNextRecord) {
          failNextRecord = false;
          throw new Error('Convex mutation write failed');
        }
        return baseSlot.controller.recordJob(args);
      },
    };
    const { deletes, maxActiveJobs, activeJobCount } = transport({
      defaultRows: [old],
    });
    const writeFailResult = await cleanupAgentSnapshotsBatch(env, [{ orgId: 'org-a' }], {
      deleteSlot: wrappedSlot,
    });
    expect(writeFailResult.failed[0]?.error).toBe('Convex mutation write failed');
    expect(baseSlot.state.status).toBe('uncertain');
    expect(activeJobCount()).toBe(1);
    expect(deletes).toHaveLength(1);

    // Next batch reconciles via GET /v0/jobs?kind=delete, waits for job-1 to finish, then runs its 10 deletes
    const recovered = await cleanupAgentSnapshotsBatch(env, [{ orgId: 'org-a' }], {
      deleteSlot: wrappedSlot,
    });
    expect(recovered.failed).toEqual([]);
    expect(recovered.completed.map((entry) => entry.orgId)).toEqual(['org-a']);
    expect(deletes).toHaveLength(11);
    expect(activeJobCount()).toBe(0);
    expect(maxActiveJobs()).toBe(1);
  });

  it('prioritizes never-cleaned and older-cleaned organizations first so later orgs cannot starve across sweeps', async () => {
    const persistedChunks: OrgCleanupCompletion[][] = [];
    const { deletes } = transport({
      rowsByOrg: {
        'org-recent': [old],
        'org-older': [old],
        'org-never': [old],
      },
      // Fail chunk 2 so only chunk 1 completes
      failOnDeleteCall: (callIndex) => callIndex === 10,
    });

    // Cap 200 bytes allows 1 org per chunk (~141 bytes manifest each)
    const result = await cleanupAgentSnapshotsBatch(
      env,
      [
        { orgId: 'org-recent', previousCleanupAt: Date.now() - 60_000 },
        { orgId: 'org-older', previousCleanupAt: Date.now() - 3_600_000 },
        { orgId: 'org-never' },
      ],
      {
        maxConditionBytes: 200,
        onChunkCompleted: async (chunkCompleted) => {
          persistedChunks.push(chunkCompleted);
        },
      },
    );

    // org-never (oldest/never cleaned) ran FIRST in chunk 1 ahead of org-recent
    expect(persistedChunks).toHaveLength(1);
    expect(persistedChunks[0]!.map((entry) => entry.orgId)).toEqual(['org-never']);
    expect(result.completed.map((entry) => entry.orgId)).toEqual(['org-never']);
    expect(result.failed.map((entry) => entry.orgId)).toEqual(['org-older', 'org-recent']);
    expect(deletes[0]!.condition).toContain("OrgId = 'org-never'");
  });
});
