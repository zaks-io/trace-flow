import { afterEach, describe, expect, it, vi } from 'vitest';
import { internal } from '../_generated/api';
import {
  CLEANUP_DEADLINE_MS,
  cleanupAgentSnapshots,
  cleanupAgentSnapshotsBatch,
  type OrgCleanupCompletion,
} from '../agentSnapshotCleanupLib';
import { initConvexTest } from './convexTest.setup';

const env = {
  TINYBIRD_HOST: 'https://tinybird.test',
  TINYBIRD_AGENT_SNAPSHOT_TOKEN: 'read',
  TINYBIRD_AGENT_SNAPSHOT_CLEANUP_TOKEN: 'admin',
};
const old = {
  SnapshotDay: '2026-09-10',
  SnapshotGeneration: 10,
  PublishedAt: '2026-09-13 00:00:00.000',
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

interface MockTransportOptions {
  rowsByOrg?: Record<string, unknown[] | Error>;
  defaultRows?: unknown[];
  failOnDeleteCall?: (callIndex: number, datasource: string, condition: string) => boolean;
  onPipeRequest?: (orgId: string, init?: RequestInit) => Promise<Response> | Response | undefined;
  onJobStatus?: (
    jobId: string,
    pollCount: number,
  ) => 'waiting' | 'working' | 'done' | 'error' | Response | undefined;
  now?: () => number;
}

function transport(rowsOrOptions: unknown[] | MockTransportOptions, failJob = false) {
  const options: MockTransportOptions = Array.isArray(rowsOrOptions)
    ? {
        defaultRows: rowsOrOptions,
        failOnDeleteCall: failJob ? () => true : undefined,
      }
    : rowsOrOptions;

  const deletes: { datasource: string; condition: string }[] = [];
  const pipeParams: URLSearchParams[] = [];
  const requests: string[] = [];
  const jobFailById = new Map<string, boolean>();
  const jobPolls = new Map<string, number>();
  const activeJobIds = new Set<string>();
  let jobs = 0;
  let maxActiveJobs = 0;
  vi.spyOn(Date, 'now').mockImplementation(
    options.now ?? (() => Date.parse('2026-09-13T01:00:00Z')),
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/pipes/')) {
        pipeParams.push(url.searchParams);
        const orgId = url.searchParams.get('org_id') ?? '';
        const custom = options.onPipeRequest?.(orgId, init);
        if (custom !== undefined) {
          return await custom;
        }
        const configured =
          options.rowsByOrg && orgId in options.rowsByOrg
            ? options.rowsByOrg[orgId]
            : (options.defaultRows ?? []);
        if (configured instanceof Error) {
          return new Response(configured.message, { status: 500 });
        }
        return Response.json({ data: configured });
      }
      if (url.pathname.endsWith('/delete')) {
        const datasource = url.pathname.split('/')[3]!;
        const condition = new URLSearchParams(String(init?.body)).get('delete_condition')!;
        const callIndex = deletes.length;
        requests.push(`delete:${datasource}`);
        deletes.push({ datasource, condition });
        const jobId = `job-${++jobs}`;
        activeJobIds.add(jobId);
        maxActiveJobs = Math.max(maxActiveJobs, activeJobIds.size);
        jobFailById.set(
          jobId,
          options.failOnDeleteCall?.(callIndex, datasource, condition) ?? false,
        );
        return Response.json({ job_id: jobId });
      }
      if (url.pathname.includes('/jobs/')) {
        const parts = url.pathname.split('/');
        const jobId = parts[parts.length - 1]!;
        const pollCount = (jobPolls.get(jobId) ?? 0) + 1;
        jobPolls.set(jobId, pollCount);
        requests.push(`status:${jobId}`);
        const custom = options.onJobStatus?.(jobId, pollCount);
        if (custom instanceof Response) {
          if (custom.status === 404) activeJobIds.delete(jobId);
          return custom;
        }
        const status = custom ?? ((jobFailById.get(jobId) ?? false) ? 'error' : 'done');
        if (status === 'done' || status === 'error') {
          activeJobIds.delete(jobId);
        }
        return Response.json({ job_id: jobId, status });
      }
      throw new Error('Unexpected cleanup request');
    }),
  );
  return {
    deletes,
    pipeParams,
    requests,
    maxActiveJobs: () => maxActiveJobs,
    activeJobCount: () => activeJobIds.size,
  };
}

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

    // Small byte cap forces [org-1, org-2] into chunk 1? Pick 300 so each org (~145 byte manifest)
    // gets at most 2 orgs per chunk (300 bytes) -> chunk 1 = [org-1], chunk 2 = [org-2], chunk 3 = [org-3]
    // Actually manifest for 1 org is ~141 bytes, 2 orgs is ~290 bytes -> cap 295 packs [org-1, org-2]
    // in chunk 1 and [org-3] in chunk 2.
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

  it('clears a terminally failed or expired pendingDeleteJobId and lets the next batch proceed', async () => {
    const finished: string[] = [];
    const { deletes } = transport({
      defaultRows: [old],
      onJobStatus: (jobId) => {
        if (jobId === 'job-prev-error') return 'error';
        if (jobId === 'job-prev-expired') return new Response('not found', { status: 404 });
        return 'done';
      },
    });

    const afterError = await cleanupAgentSnapshotsBatch(env, [{ orgId: 'org-a' }], {
      pendingDeleteJobId: 'job-prev-error',
      onDeleteJobFinished: async (jobId) => {
        finished.push(jobId);
      },
    });
    expect(afterError.failed).toEqual([]);
    expect(afterError.completed.map((entry) => entry.orgId)).toEqual(['org-a']);
    expect(finished[0]).toBe('job-prev-error');
    expect(deletes).toHaveLength(10);

    finished.length = 0;
    deletes.length = 0;
    const afterExpired = await cleanupAgentSnapshotsBatch(env, [{ orgId: 'org-a' }], {
      pendingDeleteJobId: 'job-prev-expired',
      onDeleteJobFinished: async (jobId) => {
        finished.push(jobId);
      },
    });
    expect(afterExpired.failed).toEqual([]);
    expect(afterExpired.completed.map((entry) => entry.orgId)).toEqual(['org-a']);
    expect(finished[0]).toBe('job-prev-expired');
    expect(deletes).toHaveLength(10);
  });

  it('clears pendingDeleteJobId immediately when a live delete job fails terminally', async () => {
    const started: string[] = [];
    const finished: string[] = [];
    transport([old], true);

    const result = await cleanupAgentSnapshotsBatch(env, [{ orgId: 'org-a' }], {
      onDeleteJobStarted: async (jobId) => {
        started.push(jobId);
      },
      onDeleteJobFinished: async (jobId) => {
        finished.push(jobId);
      },
    });

    expect(result.completed).toEqual([]);
    expect(result.failed).toEqual([{ orgId: 'org-a', error: 'Tinybird deletion job failed' }]);
    expect(started).toEqual(['job-1']);
    expect(finished).toEqual(['job-1']);
  });
});

describe('agentSnapshotCleanup Convex integration', () => {
  async function seedOrgs(count: number) {
    const t = initConvexTest();
    const orgIds = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        tokenIdentifier: 'https://auth.example/|auth0|cleanup-owner',
        email: 'cleanup@example.com',
        enabled: true,
      });
      const ids = [];
      for (let i = 0; i < count; i++) {
        ids.push(
          await ctx.db.insert('organizations', {
            name: `Org ${i}`,
            ownerId: userId,
          }),
        );
      }
      return ids;
    });
    return { t, orgIds };
  }

  it('schedules one batched cleanup per page of active orgs, excluding deleted and deleting orgs', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-09-13T01:00:00Z'));

    const { t, orgIds } = await seedOrgs(4);
    await t.run(async (ctx) => {
      await ctx.db.patch(orgIds[2]!, { deletionStartedAt: 100 });
      await ctx.db.patch(orgIds[3]!, { deletedAt: 200 });
    });

    await t.mutation(internal.agentSnapshotCleanup.schedulePage, {});
    const scheduled = await t.run((ctx) => ctx.db.system.query('_scheduled_functions').collect());
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.name).toBe('agentSnapshotCleanup:cleanupBatch');
    expect(scheduled[0]?.args).toEqual([{ orgIds: [orgIds[0], orgIds[1]] }]);
  });

  it('batches active orgs into O(10) deletes and persists fingerprints only for active completed orgs', async () => {
    vi.stubEnv('TINYBIRD_ADMIN_TOKEN', 'admin');
    vi.stubEnv('TINYBIRD_API_URL', 'https://tinybird.test');

    const { t, orgIds } = await seedOrgs(4);
    await t.run(async (ctx) => {
      await ctx.db.patch(orgIds[2]!, { deletionStartedAt: 100 });
      await ctx.db.patch(orgIds[3]!, { deletedAt: 200 });
    });

    const { deletes } = transport({
      rowsByOrg: {
        [String(orgIds[0])]: [old],
        [String(orgIds[1])]: [
          {
            SnapshotDay: '2026-09-11',
            SnapshotGeneration: 5,
            PublishedAt: '2026-09-13 00:00:00.000',
          },
        ],
      },
    });

    await t.action(internal.agentSnapshotCleanup.cleanupBatch, {
      orgIds: [orgIds[0]!, orgIds[1]!, orgIds[2]!, orgIds[3]!],
    });

    expect(deletes).toHaveLength(10);
    const updated = await t.run(async (ctx) => ({
      org0: await ctx.db.get(orgIds[0]!),
      org1: await ctx.db.get(orgIds[1]!),
      org2: await ctx.db.get(orgIds[2]!),
      org3: await ctx.db.get(orgIds[3]!),
    }));
    expect(updated.org0?.agentSnapshotCleanupFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(updated.org0?.agentSnapshotCleanupAt).toBeTypeOf('number');
    expect(updated.org1?.agentSnapshotCleanupFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(updated.org1?.agentSnapshotCleanupAt).toBeTypeOf('number');
    expect(updated.org2?.agentSnapshotCleanupFingerprint).toBeUndefined();
    expect(updated.org3?.agentSnapshotCleanupFingerprint).toBeUndefined();
  });

  it('does not advance fingerprints for failed organizations while preserving healthy sibling progress', async () => {
    vi.stubEnv('TINYBIRD_ADMIN_TOKEN', 'admin');
    vi.stubEnv('TINYBIRD_API_URL', 'https://tinybird.test');

    const { t, orgIds } = await seedOrgs(2);
    const { deletes } = transport({
      rowsByOrg: {
        [String(orgIds[0])]: [old],
        [String(orgIds[1])]: new Error('tinybird unavailable'),
      },
    });

    await expect(
      t.action(internal.agentSnapshotCleanup.cleanupBatch, {
        orgIds: [orgIds[0]!, orgIds[1]!],
      }),
    ).rejects.toThrow('Agent snapshot cleanup failed for 1 organization(s)');

    expect(deletes).toHaveLength(10);
    const after = await t.run(async (ctx) => ({
      org0: await ctx.db.get(orgIds[0]!),
      org1: await ctx.db.get(orgIds[1]!),
    }));
    expect(after.org0?.agentSnapshotCleanupFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(after.org1?.agentSnapshotCleanupFingerprint).toBeUndefined();
  });

  it('does not advance fingerprints when any datasource delete fails for a batch', async () => {
    vi.stubEnv('TINYBIRD_ADMIN_TOKEN', 'admin');
    vi.stubEnv('TINYBIRD_API_URL', 'https://tinybird.test');

    const { t, orgIds } = await seedOrgs(2);
    transport({
      rowsByOrg: {
        [String(orgIds[0])]: [old],
        [String(orgIds[1])]: [old],
      },
      // Fail on the 10th datasource (agent_snapshot_manifest)
      failOnDeleteCall: (_callIndex, datasource) => datasource === 'agent_snapshot_manifest',
    });

    await expect(
      t.action(internal.agentSnapshotCleanup.cleanupBatch, {
        orgIds: [orgIds[0]!, orgIds[1]!],
      }),
    ).rejects.toThrow('Agent snapshot cleanup failed for 2 organization(s)');

    const after = await t.run(async (ctx) => ({
      org0: await ctx.db.get(orgIds[0]!),
      org1: await ctx.db.get(orgIds[1]!),
    }));
    expect(after.org0?.agentSnapshotCleanupFingerprint).toBeUndefined();
    expect(after.org1?.agentSnapshotCleanupFingerprint).toBeUndefined();
  });

  it('paginates across >20 organizations and advances quickly past pages with only deleted orgs', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-09-13T01:00:00Z'));

    const { t, orgIds } = await seedOrgs(22);
    // Mark the entire first page (first 20 orgs) deleted so page 1 schedules only the next page
    await t.run(async (ctx) => {
      for (let i = 0; i < 20; i++) {
        await ctx.db.patch(orgIds[i]!, { deletedAt: 100 });
      }
    });

    await t.mutation(internal.agentSnapshotCleanup.schedulePage, {});
    const scheduledPage1 = await t.run((ctx) =>
      ctx.db.system.query('_scheduled_functions').collect(),
    );
    expect(scheduledPage1).toHaveLength(1);
    expect(scheduledPage1[0]?.name).toBe('agentSnapshotCleanup:schedulePage');
    const nextCursor = (scheduledPage1[0]?.args[0] as { cursor?: string | null })?.cursor;
    expect(typeof nextCursor).toBe('string');

    await t.mutation(internal.agentSnapshotCleanup.schedulePage, { cursor: nextCursor });
    const scheduledAll = await t.run((ctx) =>
      ctx.db.system.query('_scheduled_functions').collect(),
    );
    const batchCalls = scheduledAll.filter((fn) => fn.name === 'agentSnapshotCleanup:cleanupBatch');
    expect(batchCalls).toHaveLength(1);
    expect(batchCalls[0]?.args).toEqual([{ orgIds: [orgIds[20], orgIds[21]] }]);
  });

  it('prevents overlapping hourly sweeps, defers continuation while batch is active, and resumes interrupted cursors', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-09-13T01:00:00Z'));

    const { t, orgIds } = await seedOrgs(25);

    // Tick 1 starts page 1 (20 active orgs -> cleanupBatch + next schedulePage)
    await t.mutation(internal.agentSnapshotCleanup.schedulePage, {});
    const afterTick1 = await t.run((ctx) => ctx.db.system.query('_scheduled_functions').collect());
    expect(afterTick1).toHaveLength(2);
    const batch1 = afterTick1.find((fn) => fn.name === 'agentSnapshotCleanup:cleanupBatch')!;
    const page2 = afterTick1.find((fn) => fn.name === 'agentSnapshotCleanup:schedulePage')!;
    const page2Cursor = (page2.args[0] as { cursor?: string }).cursor!;
    expect(typeof page2Cursor).toBe('string');

    // A second root hourly tick while page 1's sweep is active is a no-op (no overlap)
    await t.mutation(internal.agentSnapshotCleanup.schedulePage, {});
    const afterOverlapTick = await t.run((ctx) =>
      ctx.db.system.query('_scheduled_functions').collect(),
    );
    expect(afterOverlapTick).toHaveLength(2);

    // Persist an in-flight Tinybird delete job ID and verify schedulePage patches never clobber it
    await t.mutation(internal.agentSnapshotCleanup.setPendingDeleteJob, {
      jobId: 'job-in-flight',
    });

    // If page 2 fires while batch 1 is still pending/in-progress, it defers instead of launching batch 2
    await t.mutation(internal.agentSnapshotCleanup.schedulePage, { cursor: page2Cursor });
    const afterDeferredPage2 = await t.run((ctx) =>
      ctx.db.system.query('_scheduled_functions').collect(),
    );
    expect(await t.query(internal.agentSnapshotCleanup.pendingDeleteJob, {})).toBe('job-in-flight');
    expect(
      afterDeferredPage2.filter((fn) => fn.name === 'agentSnapshotCleanup:cleanupBatch'),
    ).toHaveLength(1);
    expect(
      afterDeferredPage2.filter((fn) => fn.name === 'agentSnapshotCleanup:schedulePage'),
    ).toHaveLength(2);

    // Simulate batch 1 finishing and scheduled continuation being canceled/lost -> next hourly tick resumes from saved cursor
    await t.run(async (ctx) => {
      await ctx.scheduler.cancel(batch1._id);
      for (const fn of afterDeferredPage2) {
        if (fn.name === 'agentSnapshotCleanup:schedulePage') {
          await ctx.scheduler.cancel(fn._id);
        }
      }
    });

    await t.mutation(internal.agentSnapshotCleanup.schedulePage, {});
    const afterResumeTick = await t.run((ctx) =>
      ctx.db.system.query('_scheduled_functions').collect(),
    );
    const activeBatches = afterResumeTick.filter(
      (fn) => fn.name === 'agentSnapshotCleanup:cleanupBatch' && fn.state.kind === 'pending',
    );
    expect(activeBatches).toHaveLength(1);
    expect(activeBatches[0]?.args).toEqual([{ orgIds: orgIds.slice(20) }]);
  });

  it('persists an outliving Tinybird delete job ID and prevents the next batch from overlapping remote deletes', async () => {
    vi.stubEnv('TINYBIRD_ADMIN_TOKEN', 'admin');
    vi.stubEnv('TINYBIRD_API_URL', 'https://tinybird.test');

    const { t, orgIds } = await seedOrgs(2);
    let nowMs = Date.parse('2026-09-13T01:00:00Z');
    let remoteJob1Done = false;

    const { deletes, maxActiveJobs, activeJobCount } = transport({
      now: () => nowMs,
      rowsByOrg: {
        [String(orgIds[0])]: [old],
        [String(orgIds[1])]: [old],
      },
      onJobStatus: (jobId) => {
        if (jobId === 'job-1' && !remoteJob1Done) {
          // Simulate polling reaching the Convex batch deadline while Tinybird still reports working
          nowMs += CLEANUP_DEADLINE_MS;
          return 'working';
        }
        return 'done';
      },
    });

    // Batch 1 starts job-1 and times out while Tinybird job-1 is still working
    await expect(
      t.action(internal.agentSnapshotCleanup.cleanupBatch, { orgIds: [orgIds[0]!] }),
    ).rejects.toThrow('Tinybird deletion has not completed before its deadline');
    expect(deletes).toHaveLength(1);
    expect(activeJobCount()).toBe(1);
    expect(maxActiveJobs()).toBe(1);

    const stateAfterBatch1 = await t.run((ctx) =>
      ctx.db
        .query('agentSnapshotCleanupState')
        .withIndex('by_key', (q) => q.eq('key', 'singleton'))
        .first(),
    );
    expect(stateAfterBatch1?.pendingDeleteJobId).toBe('job-1');

    // Batch 2 starts while job-1 is still working remotely: must NOT submit any new delete
    await expect(
      t.action(internal.agentSnapshotCleanup.cleanupBatch, { orgIds: [orgIds[1]!] }),
    ).rejects.toThrow('Tinybird deletion has not completed before its deadline');
    expect(deletes).toHaveLength(1);
    expect(activeJobCount()).toBe(1);
    expect(maxActiveJobs()).toBe(1);

    const stateStillPending = await t.run((ctx) =>
      ctx.db
        .query('agentSnapshotCleanupState')
        .withIndex('by_key', (q) => q.eq('key', 'singleton'))
        .first(),
    );
    expect(stateStillPending?.pendingDeleteJobId).toBe('job-1');

    // Once remote job-1 reaches terminal 'done', the next batch clears it and runs cleanly with maxActiveJobs === 1
    remoteJob1Done = true;
    await t.action(internal.agentSnapshotCleanup.cleanupBatch, { orgIds: [orgIds[1]!] });
    expect(deletes).toHaveLength(11);
    expect(activeJobCount()).toBe(0);
    expect(maxActiveJobs()).toBe(1);

    const finalState = await t.run(async (ctx) => ({
      cleanupState: await ctx.db
        .query('agentSnapshotCleanupState')
        .withIndex('by_key', (q) => q.eq('key', 'singleton'))
        .first(),
      org0: await ctx.db.get(orgIds[0]!),
      org1: await ctx.db.get(orgIds[1]!),
    }));
    expect(finalState.cleanupState?.pendingDeleteJobId).toBeUndefined();
    expect(finalState.org0?.agentSnapshotCleanupFingerprint).toBeUndefined();
    expect(finalState.org1?.agentSnapshotCleanupFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });
});
