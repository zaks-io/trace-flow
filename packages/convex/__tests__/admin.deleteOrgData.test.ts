import { afterEach, describe, expect, it, vi } from 'vitest';
import { getFunctionName } from 'convex/server';
import { createThread, saveMessage } from '@convex-dev/agent';
import { deleteOrgData, deleteOrgDataScheduled } from '../admin/admin';
import { ANALYST_WRITE_WINDOW_MS } from '../admin/analystErasure';
import { components, internal } from '../_generated/api';
import { initConvexTest } from './convexTest.setup';

interface DeleteCounts {
  apiKeys: number;
  collectorCredentials: number;
  usage: number;
  addonPurchases: number;
  membersRemoved: number;
  invites: number;
  alerts: number;
  mcpSessions: number;
  mcpRefreshTokens: number;
  analystUsage: number;
  agentSessionOwners: number;
}

interface DeleteResult {
  tinybirdResults:
    | { deleted: false; reason: string }
    | { deleted: true; results: Record<string, { success: boolean; error?: string }> };
  convexDeleted: DeleteCounts;
  stripeCanceled: boolean;
  analystErasureAt: number | null;
}

type DeleteHandler = (
  ctx: ReturnType<typeof makeDeleteCtx>,
  args: { orgId: string },
) => Promise<DeleteResult>;

const emptyCounts = (): DeleteCounts => ({
  apiKeys: 0,
  collectorCredentials: 0,
  usage: 0,
  addonPurchases: 0,
  membersRemoved: 0,
  invites: 0,
  alerts: 0,
  mcpSessions: 0,
  mcpRefreshTokens: 0,
  analystUsage: 0,
  agentSessionOwners: 0,
});

function makeDeleteCtx(batchCounts: DeleteCounts[], analystErasureAt: number | null = null) {
  let queryCount = 0;
  let batchIndex = 0;

  return {
    auth: {
      getUserIdentity: vi.fn().mockResolvedValue({ subject: 'admin' }),
    },
    runAction: vi.fn().mockResolvedValue({ deleted: true, results: {} }),
    runQuery: vi.fn().mockImplementation(() => {
      queryCount++;
      if (queryCount === 1) return Promise.resolve({ _id: 'org_1' });
      if (queryCount === 2) return Promise.resolve(null);
      throw new Error(`Unexpected query ${queryCount}`);
    }),
    runMutation: vi.fn().mockImplementation((ref: Parameters<typeof getFunctionName>[0]) => {
      const name = getFunctionName(ref);
      if (name === 'admin/analystErasure:scheduleAnalystErasure') {
        return Promise.resolve(analystErasureAt);
      }
      if (name === 'admin/admin:deleteOrgRecordsBatch') {
        // Batches after the given ones are the final sweep, which finds nothing left.
        const counts = batchCounts[batchIndex] ?? emptyCounts();
        batchIndex++;
        return Promise.resolve({ counts, hasMore: batchIndex < batchCounts.length });
      }
      return Promise.resolve(null);
    }),
  };
}

function mutationNames(ctx: ReturnType<typeof makeDeleteCtx>) {
  return ctx.runMutation.mock.calls.map((call) => getFunctionName(call[0]));
}

async function seedRetiringOrg(
  t: ReturnType<typeof initConvexTest>,
  deletionStartedAt: number,
  agentThreadId?: string,
) {
  return t.run(async (ctx) => {
    const userId = await ctx.db.insert('users', {
      email: 'retiring@example.com',
      enabled: true,
      tokenIdentifier: 'retiring',
    });
    const orgId = await ctx.db.insert('organizations', {
      name: 'Retiring',
      ownerId: userId,
      deletionStartedAt,
    });
    const analystThreadId = await ctx.db.insert('analystThreads', {
      creatorUserId: userId,
      orgId,
      agentThreadId:
        agentThreadId ?? (await createThread(ctx, components.agent, { title: 'Question' })),
      title: 'Question',
      status: 'active',
      updatedAt: 1,
    });
    return { orgId, analystThreadId };
  });
}

const scheduledHandler = (deleteOrgDataScheduled as unknown as { _handler: DeleteHandler })
  ._handler;

describe('admin.deleteOrgData', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('deletes Analyst conversations, usage and Agent Session owners without touching another org', async () => {
    vi.useFakeTimers();
    const t = initConvexTest();
    const seeded = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        email: 'analyst@example.com',
        enabled: true,
        tokenIdentifier: 'analyst',
      });
      const orgId = await ctx.db.insert('organizations', {
        name: 'Retiring',
        ownerId: userId,
        deletionStartedAt: Date.now() - ANALYST_WRITE_WINDOW_MS,
      });
      const otherOrgId = await ctx.db.insert('organizations', {
        name: 'Retained',
        ownerId: userId,
      });
      const seedOrg = async (org: typeof orgId, sessionPk: string, messageCount: number) => {
        const agentThreadId = await createThread(ctx, components.agent, { title: sessionPk });
        for (let i = 0; i < messageCount; i++) {
          await saveMessage(ctx, components.agent, {
            threadId: agentThreadId,
            message: { role: 'user', content: `Question ${i} for ${sessionPk}` },
          });
        }
        // The component's own thread delete skips a streaming answer at an earlier order than an
        // aborted one, leaving its deltas behind.
        const streamIds = [];
        for (const [order, aborted] of [
          [1, false],
          [2, true],
        ] as const) {
          const streamId = await ctx.runMutation(components.agent.streams.create, {
            threadId: agentThreadId,
            order,
            stepOrder: 0,
          });
          await ctx.runMutation(components.agent.streams.addDelta, {
            streamId,
            start: 0,
            end: 1,
            parts: [{ type: 'text-delta', text: `Answer for ${sessionPk}` }],
          });
          if (aborted) {
            await ctx.runMutation(components.agent.streams.abort, { streamId, reason: 'test' });
          }
          streamIds.push(streamId);
        }
        const analystThreadId = await ctx.db.insert('analystThreads', {
          creatorUserId: userId,
          orgId: org,
          agentThreadId,
          title: sessionPk,
          status: 'active',
          updatedAt: 1,
        });
        await ctx.db.insert('analystUsageLedger', {
          analystThreadId,
          orgId: org,
          creatorUserId: userId,
          agent: 'analyst',
          totalTokens: 10,
          totalCost: 0.01,
          cacheReadTokens: 0,
          requests: 1,
          hasCost: true,
          updatedAt: 1,
        });
        await ctx.db.insert('agentSessionOwners', {
          orgId: org,
          sessionPk,
          userId,
          collectorId: 'collector',
          claimedAt: 1,
        });
        return { agentThreadId, streamIds };
      };
      return {
        orgId,
        deleted: await seedOrg(orgId, 'retiring-session', 25),
        kept: await seedOrg(otherOrgId, 'retained-session', 1),
      };
    });

    // Same order as deleteOrgDataImpl: record batches first, then conversations once the write
    // window has passed.
    const batch = await t.mutation(internal.admin.admin.deleteOrgRecordsBatch, {
      orgId: seeded.orgId,
    });
    expect(batch).toMatchObject({
      hasMore: false,
      counts: { analystUsage: 1, agentSessionOwners: 1 },
    });
    expect(await t.run((ctx) => ctx.db.query('analystThreads').collect())).toHaveLength(2);
    // A usage sync that lands while erasure waits is swept before the organization is finalized.
    await t.run((ctx) =>
      ctx.db.insert('usage', {
        orgId: seeded.orgId,
        periodStart: 1,
        periodEnd: 2,
        subscriptionUnitsUsed: 1,
        addonUnitsUsed: 0,
      }),
    );

    // Overlapping runs, as when an admin reruns deletion, erase the same conversations safely.
    await Promise.all([
      t.action(internal.admin.analystErasure.eraseAnalystConversations, { orgId: seeded.orgId }),
      t.action(internal.admin.analystErasure.eraseAnalystConversations, { orgId: seeded.orgId }),
    ]);

    const remaining = await t.run(async (ctx) => ({
      threads: await ctx.db.query('analystThreads').collect(),
      usage: await ctx.db.query('analystUsageLedger').collect(),
      owners: await ctx.db.query('agentSessionOwners').collect(),
      lateUsage: await ctx.db.query('usage').collect(),
      org: await ctx.db.get(seeded.orgId),
    }));
    expect(remaining.lateUsage).toEqual([]);
    expect(remaining.threads.map((thread) => thread.title)).toEqual(['retained-session']);
    expect(remaining.usage).toHaveLength(1);
    expect(remaining.owners.map((owner) => owner.sessionPk)).toEqual(['retained-session']);
    expect(remaining.org?.deletedAt).toEqual(expect.any(Number));
    // A run that starts after finalization changes nothing.
    await t.action(internal.admin.analystErasure.eraseAnalystConversations, {
      orgId: seeded.orgId,
    });
    expect((await t.run((ctx) => ctx.db.get(seeded.orgId)))?.deletedAt).toBe(
      remaining.org?.deletedAt,
    );
    const threadState = ({ agentThreadId, streamIds }: typeof seeded.deleted) =>
      t.run(async (ctx) => ({
        thread: await ctx.runQuery(components.agent.threads.getThread, {
          threadId: agentThreadId,
        }),
        messages: (
          await ctx.runQuery(components.agent.messages.listMessagesByThreadId, {
            threadId: agentThreadId,
            order: 'asc',
            paginationOpts: { numItems: 100, cursor: null },
          })
        ).page.length,
        streams: (
          await ctx.runQuery(components.agent.streams.list, {
            threadId: agentThreadId,
            statuses: ['streaming', 'finished', 'aborted'],
          })
        ).length,
        deltas: (
          await ctx.runQuery(components.agent.streams.listDeltas, {
            threadId: agentThreadId,
            cursors: streamIds.map((streamId) => ({ streamId, cursor: 0 })),
          })
        ).length,
      }));
    expect(await threadState(seeded.deleted)).toEqual({
      thread: null,
      messages: 0,
      streams: 0,
      deltas: 0,
    });
    expect(await threadState(seeded.kept)).toMatchObject({
      thread: expect.objectContaining({ _id: seeded.kept.agentThreadId }),
      messages: 1,
      streams: 2,
      deltas: 2,
    });
  });

  it('keeps the Analyst thread row and the organization when a conversation cannot be erased', async () => {
    vi.useFakeTimers();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const t = initConvexTest();
    const { orgId } = await seedRetiringOrg(
      t,
      Date.now() - ANALYST_WRITE_WINDOW_MS,
      'not-an-agent-thread',
    );
    const erasureJobs = () =>
      t.run(async (ctx) =>
        (await ctx.db.system.query('_scheduled_functions').collect())
          .filter((job) => job.name.includes('eraseAnalystConversations'))
          .map((job) => job.args[0]),
      );

    await expect(
      t.action(internal.admin.analystErasure.eraseAnalystConversations, { orgId }),
    ).rejects.toThrow();
    expect(await t.run((ctx) => ctx.db.query('analystThreads').collect())).toHaveLength(1);
    expect((await t.run((ctx) => ctx.db.get(orgId)))?.deletedAt).toBeUndefined();
    expect(await erasureJobs()).toEqual([{ orgId, attempt: 2 }]);
    expect(logged).toHaveBeenCalledWith(
      'Analyst erasure failed on attempt 1 of 5',
      { orgId },
      expect.anything(),
    );

    // The last attempt schedules no further retry.
    await expect(
      t.action(internal.admin.analystErasure.eraseAnalystConversations, { orgId, attempt: 5 }),
    ).rejects.toThrow();
    expect(await erasureJobs()).toHaveLength(1);
    logged.mockRestore();
  });

  it('stops at its time budget and leaves the rest to the next run', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const t = initConvexTest();
    const { orgId } = await seedRetiringOrg(t, Date.now() - ANALYST_WRITE_WINDOW_MS);
    await t.run(async (ctx) => {
      const [thread] = await ctx.db.query('analystThreads').collect();
      await saveMessage(ctx, components.agent, {
        threadId: thread!.agentThreadId,
        message: { role: 'user', content: 'Question' },
      });
    });
    // Every clock reading lands a full budget later, so the first page check finds it spent.
    const start = Date.now();
    let readings = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => start + readings++ * 10 * 60_000);

    await t.action(internal.admin.analystErasure.eraseAnalystConversations, { orgId });

    vi.mocked(Date.now).mockRestore();
    const state = await t.run(async (ctx) => ({
      threads: await ctx.db.query('analystThreads').collect(),
      org: await ctx.db.get(orgId),
      next: (await ctx.db.system.query('_scheduled_functions').collect()).filter((job) =>
        job.name.includes('eraseAnalystConversations'),
      ),
    }));
    expect(state.threads).toHaveLength(1);
    expect(state.org?.deletedAt).toBeUndefined();
    expect(state.next.map((job) => job.args[0])).toEqual([{ orgId }]);
  });

  it('waits until an answer started before deletion can no longer write', async () => {
    vi.useFakeTimers();
    const t = initConvexTest();
    const deletionStartedAt = Date.now();
    const { orgId } = await seedRetiringOrg(t, deletionStartedAt);
    const eraseAt = deletionStartedAt + ANALYST_WRITE_WINDOW_MS;

    expect(await t.mutation(internal.admin.analystErasure.scheduleAnalystErasure, { orgId })).toBe(
      eraseAt,
    );
    // Run early, erasure only reschedules itself for the end of the window.
    await t.action(internal.admin.analystErasure.eraseAnalystConversations, { orgId });

    const state = await t.run(async (ctx) => ({
      threads: await ctx.db.query('analystThreads').collect(),
      org: await ctx.db.get(orgId),
      scheduled: (await ctx.db.system.query('_scheduled_functions').collect()).filter((job) =>
        job.name.includes('eraseAnalystConversations'),
      ),
    }));
    expect(state.threads).toHaveLength(1);
    expect(state.org?.deletedAt).toBeUndefined();
    expect(state.scheduled.map((job) => job.scheduledTime)).toEqual([eraseAt, eraseAt]);
  });

  it('schedules no Analyst erasure for an organization without conversations', async () => {
    const t = initConvexTest();
    const orgId = await t.run(async (ctx) => {
      const ownerId = await ctx.db.insert('users', {
        email: 'quiet@example.com',
        enabled: true,
        tokenIdentifier: 'quiet',
      });
      return ctx.db.insert('organizations', { name: 'Quiet', ownerId, deletionStartedAt: 1 });
    });

    expect(
      await t.mutation(internal.admin.analystErasure.scheduleAnalystErasure, { orgId }),
    ).toBeNull();
  });

  it('deletes legacy runtime rows in bounded batches without touching another org', async () => {
    const t = initConvexTest();
    const { orgId, otherRunId } = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        email: 'legacy@example.com',
        enabled: true,
        tokenIdentifier: 'legacy',
      });
      const orgId = await ctx.db.insert('organizations', { name: 'Retiring', ownerId: userId });
      const otherOrgId = await ctx.db.insert('organizations', {
        name: 'Retained',
        ownerId: userId,
      });
      const threadId = await ctx.db.insert('analystThreads', {
        creatorUserId: userId,
        orgId,
        agentThreadId: await createThread(ctx, components.agent, { title: 'Legacy' }),
        title: 'Legacy',
        status: 'active',
        updatedAt: 1,
        sandboxBackup: { id: 'snapshots/legacy/backup', dir: '/workspace', updatedAt: 1 },
      });
      const run = {
        analystThreadId: threadId,
        creatorUserId: userId,
        sandboxId: 'legacy',
        prompt: 'Old request',
        status: 'completed' as const,
        runTokenHash: 'legacy-hash',
        maxRuntimeMs: 1,
        updatedAt: 1,
        nextSeq: 0,
      };
      const runId = await ctx.db.insert('analystSandboxRuns', { ...run, orgId });
      const otherRunId = await ctx.db.insert('analystSandboxRuns', { ...run, orgId: otherOrgId });
      for (let seq = 0; seq < 505; seq++) {
        await ctx.db.insert('analystSandboxRunEvents', {
          runId,
          analystThreadId: threadId,
          creatorUserId: userId,
          orgId,
          seq,
          type: 'status',
          emittedAt: 1,
        });
      }
      await ctx.db.insert('analystSandboxRunEvents', {
        runId: otherRunId,
        analystThreadId: threadId,
        creatorUserId: userId,
        orgId: otherOrgId,
        seq: 0,
        type: 'status',
        emittedAt: 1,
      });
      return { orgId, otherRunId };
    });
    const first = await t.mutation(internal.admin.admin.deleteOrgRecordsBatch, { orgId });
    expect(first.hasMore).toBe(true);
    expect(await t.run((ctx) => ctx.db.query('analystSandboxRunEvents').collect())).toHaveLength(6);
    const second = await t.mutation(internal.admin.admin.deleteOrgRecordsBatch, { orgId });
    expect(second.hasMore).toBe(false);
    expect(await t.run((ctx) => ctx.db.query('analystSandboxRuns').collect())).toEqual([
      expect.objectContaining({ _id: otherRunId }),
    ]);
    expect(await t.run((ctx) => ctx.db.query('analystSandboxRunEvents').collect())).toEqual([
      expect.objectContaining({ runId: otherRunId }),
    ]);
  });

  it('starts deletion when the retained migration schema field is still present', async () => {
    const t = initConvexTest();
    const orgId = await t.run(async (ctx) => {
      const ownerId = await ctx.db.insert('users', {
        email: 'owner@example.com',
        tokenIdentifier: 'deletion-owner',
        enabled: true,
      });
      return ctx.db.insert('organizations', {
        name: 'Deletion',
        ownerId,
        agentIngestionMigrationId: 'bounded-agent-ingestion-v1',
      });
    });

    await t.mutation(internal.admin.admin.beginOrgDeletion, { orgId });
    const organization = await t.run((ctx) => ctx.db.get(orgId));

    expect(organization?.deletionStartedAt).toEqual(expect.any(Number));
    expect(organization?.agentIngestionMigrationId).toBe('bounded-agent-ingestion-v1');
  });

  it('reports zero Collector Credentials when scheduled deletion finds an already-deleted org', async () => {
    const ctx = makeDeleteCtx([]);
    ctx.runQuery.mockResolvedValueOnce(null);

    const result = await scheduledHandler(ctx, { orgId: 'org_1' });

    expect(result.convexDeleted.collectorCredentials).toBe(0);
    expect(ctx.runMutation).not.toHaveBeenCalled();
  });

  it('accumulates Collector Credential counts across deletion batches', async () => {
    const firstBatch = { ...emptyCounts(), apiKeys: 498, collectorCredentials: 2 };
    const secondBatch = { ...emptyCounts(), collectorCredentials: 3, usage: 4 };
    const ctx = makeDeleteCtx([firstBatch, secondBatch]);

    const result = await scheduledHandler(ctx, { orgId: 'org_1' });

    expect(result.convexDeleted).toEqual({
      ...emptyCounts(),
      apiKeys: 498,
      collectorCredentials: 5,
      usage: 4,
    });
  });

  it('reports Collector Credential counts from the public admin action', async () => {
    const ctx = makeDeleteCtx([{ ...emptyCounts(), collectorCredentials: 2 }]);
    ctx.runQuery.mockReset().mockResolvedValueOnce(true).mockResolvedValueOnce(null);
    const handler = (deleteOrgData as unknown as { _handler: DeleteHandler })._handler;

    const result = await handler(ctx, { orgId: 'org_1' });

    expect(result.convexDeleted.collectorCredentials).toBe(2);
  });

  it('starts organization deletion before the ingestion erasure action', async () => {
    const ctx = makeDeleteCtx([emptyCounts()]);
    const handler = (deleteOrgData as unknown as { _handler: DeleteHandler })._handler;

    await handler(ctx, { orgId: 'org_1' });

    expect(ctx.runMutation.mock.calls[0]?.[1]).toEqual({ orgId: 'org_1' });
    expect(ctx.runMutation.mock.invocationCallOrder[0]).toBeLessThan(
      ctx.runAction.mock.invocationCallOrder[0]!,
    );
  });

  it('drains agent ingestion before deleting Tinybird data', async () => {
    const ctx = makeDeleteCtx([emptyCounts()]);
    const handler = (deleteOrgData as unknown as { _handler: DeleteHandler })._handler;
    await handler(ctx, { orgId: 'org_1' });
    expect(ctx.runAction.mock.calls.map((call) => getFunctionName(call[0]))).toEqual([
      'agentIngestionErasure:eraseOrganization',
      'integrations/tinybird:deleteOrgTraces',
    ]);
    expect(ctx.runMutation.mock.invocationCallOrder[1]).toBeGreaterThan(
      ctx.runAction.mock.invocationCallOrder[1]!,
    );
  });

  it('finalizes at once, after a final sweep, when the organization has no Analyst conversations', async () => {
    const ctx = makeDeleteCtx([emptyCounts()]);
    const result = await scheduledHandler(ctx, { orgId: 'org_1' });

    expect(mutationNames(ctx)).toEqual([
      'admin/admin:beginOrgDeletion',
      'admin/admin:deleteOrgRecordsBatch',
      'admin/analystErasure:scheduleAnalystErasure',
      'admin/admin:deleteOrgRecordsBatch',
      'admin/admin:finalizeOrgDeletion',
    ]);
    expect(result.analystErasureAt).toBeNull();
  });

  it('leaves finalizing to Analyst erasure while answers may still be writing', async () => {
    const ctx = makeDeleteCtx([emptyCounts()], 1_234);
    const result = await scheduledHandler(ctx, { orgId: 'org_1' });

    expect(mutationNames(ctx)).not.toContain('admin/admin:finalizeOrgDeletion');
    expect(result.analystErasureAt).toBe(1_234);
  });

  it('keeps the first deletion time when another erasure run finalized the organization', async () => {
    const t = initConvexTest();
    const orgId = await t.run(async (ctx) => {
      const ownerId = await ctx.db.insert('users', {
        email: 'finalized@example.com',
        enabled: true,
        tokenIdentifier: 'finalized',
      });
      return ctx.db.insert('organizations', { name: 'Finalized', ownerId, deletedAt: 1_234 });
    });

    const batch = await t.mutation(internal.admin.admin.deleteOrgRecordsBatch, { orgId });
    const erasureAt = await t.mutation(internal.admin.analystErasure.scheduleAnalystErasure, {
      orgId,
    });
    await t.mutation(internal.admin.admin.finalizeOrgDeletion, { orgId });

    expect(batch).toEqual({ counts: emptyCounts(), hasMore: false });
    expect(erasureAt).toBeNull();
    expect(await t.run((ctx) => ctx.db.get(orgId))).toMatchObject({ deletedAt: 1_234 });
  });

  it("deletes all of a member's alerts before marking it removed, across batches", async () => {
    const t = initConvexTest();
    const { orgId, userId, membershipId } = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        email: 'alerts@example.com',
        enabled: true,
        tokenIdentifier: 'alerts',
      });
      const orgId = await ctx.db.insert('organizations', { name: 'Alerts', ownerId: userId });
      const membershipId = await ctx.db.insert('organizationMembers', {
        orgId,
        userId,
        role: 'owner',
        status: 'active',
        joinedAt: 1,
      });
      // One more alert than a batch can delete.
      for (let i = 0; i <= 500; i++) {
        await ctx.db.insert('alerts', {
          name: `Alert ${i}`,
          field: 'cost',
          operator: '>',
          value: i,
          severity: 'warning',
          enabled: true,
          userId,
          createdAt: 1,
          updatedAt: 1,
        });
      }
      return { orgId, userId, membershipId };
    });

    let batches = 0;
    let hasMore = true;
    while (hasMore) {
      ({ hasMore } = await t.mutation(internal.admin.admin.deleteOrgRecordsBatch, { orgId }));
      batches++;
    }

    const state = await t.run(async (ctx) => ({
      alerts: await ctx.db
        .query('alerts')
        .withIndex('by_user_id', (q) => q.eq('userId', userId))
        .collect(),
      membership: await ctx.db.get(membershipId),
    }));
    expect(batches).toBeGreaterThan(1);
    expect(state.alerts).toEqual([]);
    expect(state.membership).toMatchObject({ status: 'removed' });
  });

  it('keeps the alerts of a member who has already joined another organization', async () => {
    const t = initConvexTest();
    const { orgId, userId, membershipId } = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        email: 'moved@example.com',
        enabled: true,
        tokenIdentifier: 'moved',
      });
      const orgId = await ctx.db.insert('organizations', { name: 'Retiring', ownerId: userId });
      const newOrgId = await ctx.db.insert('organizations', { name: 'New', ownerId: userId });
      await ctx.db.patch(userId, { orgId: newOrgId });
      const membershipId = await ctx.db.insert('organizationMembers', {
        orgId,
        userId,
        role: 'owner',
        status: 'active',
        joinedAt: 1,
      });
      await ctx.db.insert('alerts', {
        name: 'Alert in the new organization',
        field: 'cost',
        operator: '>',
        value: 1,
        severity: 'warning',
        enabled: true,
        userId,
        createdAt: 1,
        updatedAt: 1,
      });
      return { orgId, userId, membershipId };
    });

    const batch = await t.mutation(internal.admin.admin.deleteOrgRecordsBatch, { orgId });

    const state = await t.run(async (ctx) => ({
      alerts: await ctx.db
        .query('alerts')
        .withIndex('by_user_id', (q) => q.eq('userId', userId))
        .collect(),
      membership: await ctx.db.get(membershipId),
    }));
    expect(batch.hasMore).toBe(false);
    expect(state.alerts).toHaveLength(1);
    expect(state.membership).toMatchObject({ status: 'removed' });
  });

  it('does not delete analytics or finalize the organization while ingestion is still writing', async () => {
    const ctx = makeDeleteCtx([emptyCounts()]);
    ctx.runAction.mockRejectedValueOnce(new Error('Outstanding ingestion writes'));
    await expect(scheduledHandler(ctx, { orgId: 'org_1' })).rejects.toThrow(
      'Outstanding ingestion writes',
    );
    expect(ctx.runAction).toHaveBeenCalledTimes(1);
    expect(ctx.runMutation).toHaveBeenCalledTimes(1);
  });
});
