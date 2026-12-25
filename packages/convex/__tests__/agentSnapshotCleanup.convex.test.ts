import { afterEach, describe, expect, it, vi } from 'vitest';
import { internal } from '../_generated/api';
import { CLEANUP_DEADLINE_MS } from '../agentSnapshotCleanupLib';
import { mockCleanupTransport, oldSnapshotPointer } from './agentSnapshotCleanup.helpers';
import { initConvexTest } from './convexTest.setup';

const old = oldSnapshotPointer;
const transport = mockCleanupTransport;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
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
    // Wait: assert raw Tinybird response body text is NEVER forwarded into Convex action errors
    const { deletes } = transport({
      rowsByOrg: {
        [String(orgIds[0])]: [old],
        [String(orgIds[1])]: new Error('sensitive raw upstream body secret-payload'),
      },
    });

    let thrownMessage = '';
    try {
      await t.action(internal.agentSnapshotCleanup.cleanupBatch, {
        orgIds: [orgIds[0]!, orgIds[1]!],
      });
    } catch (error) {
      thrownMessage = error instanceof Error ? error.message : String(error);
    }
    expect(thrownMessage).toBe(
      'Agent snapshot cleanup failed for 1 organization(s): Tinybird snapshot pointer query failed: HTTP 500',
    );
    expect(thrownMessage).not.toContain('secret-payload');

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
    const claim = await t.mutation(internal.agentSnapshotCleanup.claimDeleteSlot, {
      owner: 'owner-1',
      datasource: 'agent_snapshot_manifest',
      leaseDurationMs: CLEANUP_DEADLINE_MS,
    });
    expect(claim).toEqual({ kind: 'claimed' });
    await t.mutation(internal.agentSnapshotCleanup.recordDeleteJob, {
      owner: 'owner-1',
      jobId: 'job-in-flight',
    });

    // If page 2 fires while batch 1 is still pending/in-progress, it defers instead of launching batch 2
    await t.mutation(internal.agentSnapshotCleanup.schedulePage, { cursor: page2Cursor });
    const afterDeferredPage2 = await t.run((ctx) =>
      ctx.db.system.query('_scheduled_functions').collect(),
    );
    expect(await t.query(internal.agentSnapshotCleanup.inspectDeleteSlot, {})).toEqual({
      kind: 'wait_job',
      jobId: 'job-in-flight',
    });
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

  it('serializes concurrent legacy cleanup and cleanupBatch via the atomic delete slot even after both inspect idle', async () => {
    vi.stubEnv('TINYBIRD_ADMIN_TOKEN', 'admin');
    vi.stubEnv('TINYBIRD_API_URL', 'https://tinybird.test');

    const { t, orgIds } = await seedOrgs(2);
    let pipeCalls = 0;
    let releasePipes!: () => void;
    const bothPassedInspect = new Promise<void>((resolve) => {
      releasePipes = resolve;
    });
    let allowFirstPostToFinish!: () => void;
    const gateFirstPost = new Promise<void>((resolve) => {
      allowFirstPostToFinish = resolve;
    });

    const { deletes, maxActiveJobs } = transport({
      rowsByOrg: {
        [String(orgIds[0])]: [old],
        [String(orgIds[1])]: [old],
      },
      onPipeRequest: async (orgId) => {
        pipeCalls++;
        if (pipeCalls === 2) {
          releasePipes();
        }
        await bothPassedInspect;
        return Response.json({
          data: orgId === String(orgIds[0]) || orgId === String(orgIds[1]) ? [old] : [],
        });
      },
      onDeleteRequest: async (callIndex, _datasource, _condition, { startRemoteJob }) => {
        if (callIndex === 0) {
          const jobId = startRemoteJob();
          await gateFirstPost;
          return Response.json({ job_id: jobId });
        }
        return undefined;
      },
    });

    const runAction = (promise: Promise<null>) =>
      promise.then(
        () => ({ ok: true as const }),
        (reason: unknown) => {
          // Once the racing loser hits the atomic busy guard, release the winner's in-flight POST
          allowFirstPostToFinish();
          return {
            ok: false as const,
            message: reason instanceof Error ? reason.message : String(reason),
          };
        },
      );

    // Launch both simultaneously so both see inspectDeleteSlot === 'idle' before racing on claimDeleteSlot
    const results = await Promise.all([
      runAction(t.action(internal.agentSnapshotCleanup.cleanup, { orgId: orgIds[0]! })),
      runAction(t.action(internal.agentSnapshotCleanup.cleanupBatch, { orgIds: [orgIds[1]!] })),
    ]);

    const succeeded = results.filter((result) => result.ok);
    const failed = results.filter((result) => !result.ok);
    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.message).toContain('Another snapshot cleanup delete is already in progress');
    expect(deletes).toHaveLength(10);
    expect(maxActiveJobs()).toBe(1);
  });

  it('reconciles an uncertain delete whose POST timed out after Tinybird started the job', async () => {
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
      onDeleteRequest: (callIndex, _datasource, _condition, { startRemoteJob }) => {
        if (callIndex === 0) {
          // Tinybird accepts and starts job-1, then the HTTP response times out before receipt reaches Convex
          startRemoteJob();
          return Promise.reject(new Error('POST timed out waiting for Tinybird response'));
        }
        return undefined;
      },
      onJobStatus: (jobId) => {
        if (jobId === 'job-1' && !remoteJob1Done) {
          nowMs += CLEANUP_DEADLINE_MS;
          return 'working';
        }
        return 'done';
      },
    });

    // Batch 1 loses the POST response after Tinybird started job-1
    await expect(
      t.action(internal.agentSnapshotCleanup.cleanupBatch, { orgIds: [orgIds[0]!] }),
    ).rejects.toThrow('POST timed out waiting for Tinybird response');
    expect(deletes).toHaveLength(1);
    expect(activeJobCount()).toBe(1);
    expect(maxActiveJobs()).toBe(1);

    const uncertainState = await t.run((ctx) =>
      ctx.db
        .query('agentSnapshotCleanupState')
        .withIndex('by_key', (q) => q.eq('key', 'singleton'))
        .first(),
    );
    expect(uncertainState?.pendingDeleteStatus).toBe('uncertain');
    expect(uncertainState?.pendingDeleteJobId).toBeUndefined();

    // Batch 2 reconciles via GET /v0/jobs?kind=delete_data, finds job-1 still working, keeps uncertain state, and submits 0 new deletes
    await expect(
      t.action(internal.agentSnapshotCleanup.cleanupBatch, { orgIds: [orgIds[1]!] }),
    ).rejects.toThrow('Tinybird deletion has not completed before its deadline');
    expect(deletes).toHaveLength(1);
    expect(activeJobCount()).toBe(1);
    expect(maxActiveJobs()).toBe(1);

    const stillUncertainState = await t.run((ctx) =>
      ctx.db
        .query('agentSnapshotCleanupState')
        .withIndex('by_key', (q) => q.eq('key', 'singleton'))
        .first(),
    );
    expect(stillUncertainState?.pendingDeleteStatus).toBe('uncertain');
    expect(stillUncertainState?.pendingDeleteJobId).toBeUndefined();

    // Once job-1 finishes remotely, Batch 2 confirms zero active delete_data jobs, clears the slot, and completes all 10 deletes cleanly
    remoteJob1Done = true;
    await t.action(internal.agentSnapshotCleanup.cleanupBatch, { orgIds: [orgIds[1]!] });
    expect(deletes).toHaveLength(11);
    expect(activeJobCount()).toBe(0);
    expect(maxActiveJobs()).toBe(1);
  });

  it('retains uncertain reconciliation across retries when multiple active delete_data jobs exist', async () => {
    vi.stubEnv('TINYBIRD_ADMIN_TOKEN', 'admin');
    vi.stubEnv('TINYBIRD_API_URL', 'https://tinybird.test');

    const { t, orgIds } = await seedOrgs(2);
    let nowMs = Date.parse('2026-09-13T01:00:00Z');
    let job1Done = false;
    let jobExtraDone = false;

    const { deletes, maxActiveJobs, finishRemoteJob } = transport({
      now: () => nowMs,
      rowsByOrg: {
        [String(orgIds[0])]: [old],
        [String(orgIds[1])]: [old],
      },
      onDeleteRequest: (callIndex, _datasource, _condition, { startRemoteJob }) => {
        if (callIndex === 0) {
          startRemoteJob();
          return Promise.reject(new Error('POST timed out waiting for Tinybird response'));
        }
        return undefined;
      },
      onJobsList: () =>
        Response.json({
          jobs: [
            {
              id: 'job-1',
              kind: 'delete_data',
              status: job1Done ? 'done' : 'working',
              created_at: '2026-09-13 01:00:00.000000',
              datasource: null,
            },
            {
              id: 'job-extra',
              kind: 'delete_data',
              status: jobExtraDone ? 'done' : 'working',
              created_at: '2026-09-13 01:00:01.000000',
              datasource: null,
            },
          ],
        }),
      onJobStatus: (jobId) => {
        if (jobId === 'job-1' && !job1Done) {
          nowMs += CLEANUP_DEADLINE_MS;
          return 'working';
        }
        if (jobId === 'job-extra' && !jobExtraDone) {
          nowMs += CLEANUP_DEADLINE_MS;
          return 'working';
        }
        return 'done';
      },
    });

    await expect(
      t.action(internal.agentSnapshotCleanup.cleanupBatch, { orgIds: [orgIds[0]!] }),
    ).rejects.toThrow('POST timed out waiting for Tinybird response');
    expect(deletes).toHaveLength(1);

    // Retry 1 times out waiting on job-1; slot stays 'uncertain' instead of collapsing to job-1 alone
    await expect(
      t.action(internal.agentSnapshotCleanup.cleanupBatch, { orgIds: [orgIds[1]!] }),
    ).rejects.toThrow('Tinybird deletion has not completed before its deadline');
    expect(deletes).toHaveLength(1);

    // Even after job-1 finishes, retry 2 re-lists and MUST still block on job-extra with 0 new deletes
    job1Done = true;
    finishRemoteJob('job-1');
    await expect(
      t.action(internal.agentSnapshotCleanup.cleanupBatch, { orgIds: [orgIds[1]!] }),
    ).rejects.toThrow('Tinybird deletion has not completed before its deadline');
    expect(deletes).toHaveLength(1);
    expect(maxActiveJobs()).toBe(1);

    // Once both job-1 and job-extra are terminal, retry 3 releases the uncertain slot and completes cleanly
    jobExtraDone = true;
    await t.action(internal.agentSnapshotCleanup.cleanupBatch, { orgIds: [orgIds[1]!] });
    expect(deletes).toHaveLength(11);
    expect(maxActiveJobs()).toBe(1);
  });

  it('retains the uncertain delete slot when a full 100-job page does not cover the submission window', async () => {
    vi.stubEnv('TINYBIRD_ADMIN_TOKEN', 'admin');
    vi.stubEnv('TINYBIRD_API_URL', 'https://tinybird.test');

    const { t, orgIds } = await seedOrgs(2);
    let submittedAtMs = Date.now();

    const { deletes, maxActiveJobs } = transport({
      rowsByOrg: {
        [String(orgIds[0])]: [old],
        [String(orgIds[1])]: [old],
      },
      onDeleteRequest: (callIndex, _datasource, _condition, { startRemoteJob }) => {
        if (callIndex === 0) {
          startRemoteJob();
          return Promise.reject(new Error('POST timed out waiting for Tinybird response'));
        }
        return undefined;
      },
      onJobsList: () =>
        Response.json({
          jobs: Array.from({ length: 100 }, (_, index) => ({
            id: `newer-done-${index}`,
            kind: 'delete_data',
            status: 'done',
            created_at: new Date(submittedAtMs + (600 - index) * 1_000)
              .toISOString()
              .replace('T', ' ')
              .replace('Z', ''),
            datasource: { name: 'otel_trace_spans' },
          })),
        }),
    });

    await expect(
      t.action(internal.agentSnapshotCleanup.cleanupBatch, { orgIds: [orgIds[0]!] }),
    ).rejects.toThrow('POST timed out waiting for Tinybird response');

    const stateAfterPost = await t.run((ctx) =>
      ctx.db
        .query('agentSnapshotCleanupState')
        .withIndex('by_key', (q) => q.eq('key', 'singleton'))
        .first(),
    );
    expect(stateAfterPost?.pendingDeleteStatus).toBe('uncertain');
    expect(stateAfterPost?.pendingDeleteStartedAt).toBeTypeOf('number');
    submittedAtMs = stateAfterPost!.pendingDeleteStartedAt!;

    // Full 100-job page of newer done jobs cannot prove the uncertain delete isn't displaced -> must keep locked
    await expect(
      t.action(internal.agentSnapshotCleanup.cleanupBatch, { orgIds: [orgIds[1]!] }),
    ).rejects.toThrow('agentSnapshotCleanup:forceReleaseDeleteSlot');
    expect(deletes).toHaveLength(1);
    expect(maxActiveJobs()).toBe(1);
    const inspected = await t.query(internal.agentSnapshotCleanup.inspectDeleteSlot, {});
    expect(inspected).toMatchObject({ kind: 'reconcile' });

    // Operator recovery mutation requires matching expectedOwner and clears the wedged uncertain slot
    expect(
      await t.mutation(internal.agentSnapshotCleanup.forceReleaseDeleteSlot, {
        expectedOwner: 'wrong-owner',
      }),
    ).toBe(false);
    expect(
      await t.mutation(internal.agentSnapshotCleanup.forceReleaseDeleteSlot, {
        expectedOwner: stateAfterPost!.pendingDeleteOwner!,
      }),
    ).toBe(true);
    expect(await t.query(internal.agentSnapshotCleanup.inspectDeleteSlot, {})).toEqual({
      kind: 'idle',
    });
  });

  it('keeps the delete slot locked on indeterminate job status until a recognized terminal status arrives', async () => {
    vi.stubEnv('TINYBIRD_ADMIN_TOKEN', 'admin');
    vi.stubEnv('TINYBIRD_API_URL', 'https://tinybird.test');

    const { t, orgIds } = await seedOrgs(2);
    let statusMode: 'missing' | 'unknown' | 'done' = 'unknown';

    const { deletes, maxActiveJobs, activeJobCount, finishRemoteJob } = transport({
      rowsByOrg: {
        [String(orgIds[0])]: [old],
        [String(orgIds[1])]: [old],
      },
      onJobStatus: (jobId) => {
        if (jobId === 'job-1') {
          if (statusMode === 'unknown') {
            return Response.json({ job_id: 'job-1', status: 'mystery' });
          }
          if (statusMode === 'missing') {
            return Response.json({ job_id: 'job-1' });
          }
        }
        return 'done';
      },
    });

    // Batch 1 gets an unrecognized status -> must NOT clear pendingDeleteJobId
    await expect(
      t.action(internal.agentSnapshotCleanup.cleanupBatch, { orgIds: [orgIds[0]!] }),
    ).rejects.toThrow('Tinybird deletion status returned an unexpected status');
    expect(deletes).toHaveLength(1);
    expect(activeJobCount()).toBe(1);
    expect(await t.query(internal.agentSnapshotCleanup.inspectDeleteSlot, {})).toEqual({
      kind: 'wait_job',
      jobId: 'job-1',
    });

    // Batch 2 gets a missing status -> still must NOT clear or submit a second delete
    statusMode = 'missing';
    await expect(
      t.action(internal.agentSnapshotCleanup.cleanupBatch, { orgIds: [orgIds[1]!] }),
    ).rejects.toThrow('agentSnapshotCleanup:forceReleaseDeleteSlot');
    expect(deletes).toHaveLength(1);
    expect(activeJobCount()).toBe(1);
    expect(maxActiveJobs()).toBe(1);

    // Operator recovery rejects wrong expectedJobId or expectedOwner-only without expectedJobId,
    // and clears ONLY when expectedJobId matches the exact recorded job
    expect(
      await t.mutation(internal.agentSnapshotCleanup.forceReleaseDeleteSlot, {
        expectedJobId: 'job-wrong',
      }),
    ).toBe(false);
    expect(
      await t.mutation(internal.agentSnapshotCleanup.forceReleaseDeleteSlot, {
        expectedOwner: 'any-owner',
      }),
    ).toBe(false);

    // Simulate operator confirming job-1 is terminal remotely, then releasing by exact expectedJobId
    finishRemoteJob('job-1');
    expect(
      await t.mutation(internal.agentSnapshotCleanup.forceReleaseDeleteSlot, {
        expectedJobId: 'job-1',
      }),
    ).toBe(true);
    expect(await t.query(internal.agentSnapshotCleanup.inspectDeleteSlot, {})).toEqual({
      kind: 'idle',
    });

    statusMode = 'done';
    await t.action(internal.agentSnapshotCleanup.cleanupBatch, { orgIds: [orgIds[1]!] });
    expect(deletes).toHaveLength(11);
    expect(activeJobCount()).toBe(0);
    expect(maxActiveJobs()).toBe(1);
  });
});
