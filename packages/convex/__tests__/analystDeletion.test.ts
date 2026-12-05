import { afterEach, describe, expect, it, vi } from 'vitest';
import { components, internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import type { ActionCtx } from '../_generated/server';
import { deleteAgentStreams } from '../admin/analystErasure';
import { initConvexTest } from './convexTest.setup';

async function seedMember(t: ReturnType<typeof initConvexTest>) {
  return t.run(async (ctx) => {
    const userId = await ctx.db.insert('users', {
      email: 'analyst@example.com',
      enabled: true,
      tokenIdentifier: 'analyst-user',
    });
    const orgId = await ctx.db.insert('organizations', { name: 'Org', ownerId: userId });
    await ctx.db.patch(userId, { orgId });
    return { userId, orgId };
  });
}

async function seedThread(
  thread: { stopRequestedAt?: number; status?: 'active' | 'archived' } = {},
) {
  const t = initConvexTest();
  const { userId, orgId } = await seedMember(t);
  const threadId = await t.run((ctx) =>
    ctx.db.insert('analystThreads', {
      creatorUserId: userId,
      orgId,
      agentThreadId: 'agent-thread',
      title: 'Question',
      status: thread.status ?? 'active',
      updatedAt: 1,
      stopRequestedAt: thread.stopRequestedAt,
    }),
  );
  return { t, userId, orgId, threadId };
}

function startDeletion(t: ReturnType<typeof initConvexTest>, orgId: Id<'organizations'>) {
  return t.run((ctx) => ctx.db.patch(orgId, { deletionStartedAt: Date.now() }));
}

describe('analyst.insertThread', () => {
  const args = (userId: Id<'users'>, orgId: Id<'organizations'>) => ({
    creatorUserId: userId,
    orgId,
    title: 'Question',
    now: 1,
  });

  it('creates the Agent conversation with the row that points at it', async () => {
    const t = initConvexTest();
    const { userId, orgId } = await seedMember(t);

    const threadId: Id<'analystThreads'> = await t.mutation(
      internal.analyst.insertThread,
      args(userId, orgId),
    );

    const agentThread = await t.run(async (ctx) => {
      const thread = await ctx.db.get(threadId);
      return ctx.runQuery(components.agent.threads.getThread, {
        threadId: thread!.agentThreadId,
      });
    });
    expect(agentThread).toMatchObject({ title: 'Question', userId });
  });

  it('creates no Agent conversation once organization deletion has started', async () => {
    const t = initConvexTest();
    const { userId, orgId } = await seedMember(t);
    await startDeletion(t, orgId);

    await expect(t.mutation(internal.analyst.insertThread, args(userId, orgId))).rejects.toThrow(
      'Active organization membership required',
    );
    const agentThreads = await t.run((ctx) =>
      ctx.runQuery(components.agent.threads.listThreadsByUserId, { userId }),
    );
    expect(agentThreads.page).toEqual([]);
  });
});

describe('analyst.shouldStopAnalystRunForAction', () => {
  const baselineAt = 1_000;
  const shouldStop = ({ t, userId, threadId }: Awaited<ReturnType<typeof seedThread>>) =>
    t.query(internal.analyst.shouldStopAnalystRunForAction, { threadId, userId, baselineAt });

  it('keeps a run going until its user asks to stop', async () => {
    expect(await shouldStop(await seedThread())).toBe(false);
    expect(await shouldStop(await seedThread({ stopRequestedAt: baselineAt + 1 }))).toBe(true);
  });

  it('stops a run once organization deletion starts, so it cannot write past the sweep', async () => {
    const seeded = await seedThread();
    await startDeletion(seeded.t, seeded.orgId);

    expect(await shouldStop(seeded)).toBe(true);
  });

  it('stops a run on a closed or removed thread', async () => {
    expect(await shouldStop(await seedThread({ status: 'archived' }))).toBe(true);

    const removed = await seedThread();
    await removed.t.run((ctx) => ctx.db.delete(removed.threadId));
    expect(await shouldStop(removed)).toBe(true);
  });
});

describe('deleteAgentStreams', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // Each listing is what the component returns on one poll; a stream stays listed until its
  // asynchronous delete removes its last page of deltas.
  function streamCtx(listings: string[][], onDelete: () => void = () => undefined) {
    const deleted: string[] = [];
    const ctx = {
      runQuery: async () => (listings.shift() ?? []).map((streamId) => ({ streamId })),
      runMutation: async (_: unknown, args: { streamId: string }) => {
        deleted.push(args.streamId);
        onDelete();
        return null;
      },
    } as unknown as ActionCtx;
    return { ctx, deleted };
  }

  it('starts each stream delete once and waits for multi-page streams to finish', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const { ctx, deleted } = streamCtx([['long', 'short'], ['long'], ['long'], []]);

    const finished = deleteAgentStreams(ctx, 'thread', Date.now() + 60_000);
    await vi.runAllTimersAsync();

    expect(await finished).toBe(true);
    expect(deleted).toEqual(['long', 'short']);
  });

  it('starts no further stream delete once the run budget is spent', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { ctx, deleted } = streamCtx([['first', 'second', 'third']], () => {
      now = 1_000;
    });

    expect(await deleteAgentStreams(ctx, 'thread', 1_000)).toBe(false);
    expect(deleted).toEqual(['first']);
  });
});
