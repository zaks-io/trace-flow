import { internalAction, internalMutation, type ActionCtx } from '../_generated/server';
import { v } from 'convex/values';
import { components, internal } from '../_generated/api';
import {
  deletionRunArgs,
  requireDeletionRun,
  scheduleDeletionRun,
  type DeletionRun,
} from './orgDeletionState';

// The Agent component accepts writes to a deleted thread, and an Analyst answer that started before
// deletion can keep writing until Convex ends its action: 30 minutes in the Convex runtime
// (https://docs.convex.dev/production/state/limits). No answer can start once deletion has begun.
export const ANALYST_WRITE_WINDOW_MS = 31 * 60_000;
const ERASURE_RUN_BUDGET_MS = 10 * 60_000;
// A message can be as large as Convex's 1 MiB document limit, so ten per transaction stays under the
// 16 MiB read limit.
const AGENT_MESSAGES_PER_PAGE = 10;
const AGENT_STREAM_STATES = ['streaming', 'finished', 'aborted'] as const;
const STREAM_DELETE_POLL_MS = 1_000;
const THREADS_PER_PAGE = 100;

// Previously scheduled jobs enter the same workflow as an admin retry, including legacy jobs
// without durable progress or a cancellation confirmation.
export const eraseAnalystConversations = internalAction({
  args: { orgId: v.id('organizations'), attempt: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { orgId }) => {
    await ctx.runAction(internal.admin.admin.deleteOrgDataScheduled, { orgId });
    return null;
  },
});

export const nextAnalystErasurePage = internalMutation({
  args: deletionRunArgs,
  returns: v.union(
    v.null(),
    v.array(v.object({ _id: v.id('analystThreads'), agentThreadId: v.string() })),
  ),
  handler: async (ctx, args) => {
    const { deletion, startedAt } = await requireDeletionRun(ctx, args);
    if (deletion.step !== 'analyst')
      throw new Error('Organization deletion is not erasing Analyst conversations');
    const threads = await ctx.db
      .query('analystThreads')
      .withIndex('by_org_id', (q) => q.eq('orgId', args.orgId))
      .take(THREADS_PER_PAGE);
    if (threads.length === 0) {
      await ctx.db.patch(deletion._id, { step: 'finalSweep', retryCount: 0 });
      return [];
    }

    const eraseAt = startedAt + ANALYST_WRITE_WINDOW_MS;
    if (Date.now() < eraseAt) {
      await scheduleDeletionRun(ctx, deletion, eraseAt);
      return null;
    }
    return threads.map(({ _id, agentThreadId }) => ({ _id, agentThreadId }));
  },
});

/** Deletes the local pointer only after the Agent component has erased the conversation. */
export const deleteAnalystThreadRecords = internalMutation({
  args: { ...deletionRunArgs, analystThreadId: v.id('analystThreads') },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { deletion, startedAt } = await requireDeletionRun(ctx, args);
    if (deletion.step !== 'analyst' || Date.now() < startedAt + ANALYST_WRITE_WINDOW_MS) {
      throw new Error('Analyst erasure is not ready');
    }
    const thread = await ctx.db.get(args.analystThreadId);
    if (thread?.orgId !== args.orgId)
      throw new Error('Analyst conversation does not belong to the organization');
    const usage = await ctx.db
      .query('analystUsageLedger')
      .withIndex('by_thread_agent', (q) => q.eq('analystThreadId', args.analystThreadId))
      .collect();
    for (const row of usage) await ctx.db.delete(row._id);
    await ctx.db.delete(thread._id);
    return null;
  },
});

export async function eraseOrganizationConversations(
  ctx: ActionCtx,
  run: DeletionRun,
  actionDeadline: number,
): Promise<void> {
  const deadline = Math.min(actionDeadline, Date.now() + ERASURE_RUN_BUDGET_MS);
  for (;;) {
    const threads = await ctx.runMutation(
      internal.admin.analystErasure.nextAnalystErasurePage,
      run,
    );
    if (!threads?.length) return;
    for (const thread of threads) {
      if (!(await eraseAgentThread(ctx, thread.agentThreadId, deadline))) {
        await ctx.runMutation(internal.admin.orgDeletion.deferOrgDeletion, run);
        return;
      }
      await ctx.runMutation(internal.admin.analystErasure.deleteAnalystThreadRecords, {
        ...run,
        analystThreadId: thread._id,
      });
    }
  }
}

/** Returns false when the deadline comes first; the next run resumes from what is left. */
async function eraseAgentThread(
  ctx: ActionCtx,
  threadId: string,
  deadline: number,
): Promise<boolean> {
  if (!(await deleteAgentStreams(ctx, threadId, deadline))) return false;
  if (!(await deleteAgentMessages(ctx, threadId, deadline))) return false;
  // Removes the now-empty thread itself.
  await ctx.runAction(components.agent.threads.deleteAllForThreadIdSync, {
    threadId,
    limit: AGENT_MESSAGES_PER_PAGE,
  });
  if (!(await isAgentThreadEmpty(ctx, threadId))) {
    throw new Error('An Analyst conversation still has data after erasure');
  }
  return true;
}

// The component's thread delete walks streams by state before order and can skip one, so each
// stream is deleted by id. The async delete removes one page of deltas per transaction and
// schedules the next page itself, keeping the stream until its last page is gone, so a stream
// that is still listed after its delete started is waited for rather than started again. A later
// run starts it again, which recovers a delete whose scheduled page failed. Two deletes of one
// stream are safe: each page deletes only deltas that still exist, and the stream row only if it
// is still there.
export async function deleteAgentStreams(
  ctx: ActionCtx,
  threadId: string,
  deadline: number,
): Promise<boolean> {
  const started = new Set<string>();
  for (;;) {
    const streams = await listAgentStreams(ctx, threadId);
    if (streams.length === 0) return true;
    const unstarted = streams.filter((stream) => !started.has(stream.streamId));
    if (unstarted.length === 0) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, STREAM_DELETE_POLL_MS));
    }
    for (const stream of unstarted) {
      if (Date.now() >= deadline) return false;
      started.add(stream.streamId);
      await ctx.runMutation(components.agent.streams.deleteStreamAsync, {
        streamId: stream.streamId,
      });
    }
  }
}

async function deleteAgentMessages(
  ctx: ActionCtx,
  threadId: string,
  deadline: number,
): Promise<boolean> {
  for (;;) {
    if (Date.now() >= deadline) return false;
    const { page } = await ctx.runQuery(components.agent.messages.listMessagesByThreadId, {
      threadId,
      order: 'asc',
      paginationOpts: { numItems: AGENT_MESSAGES_PER_PAGE, cursor: null },
    });
    if (page.length === 0) return true;
    await ctx.runMutation(components.agent.messages.deleteByIds, {
      messageIds: page.map((message) => message._id),
    });
  }
}

function listAgentStreams(ctx: ActionCtx, threadId: string) {
  return ctx.runQuery(components.agent.streams.list, {
    threadId,
    statuses: [...AGENT_STREAM_STATES],
  });
}

async function isAgentThreadEmpty(ctx: ActionCtx, threadId: string): Promise<boolean> {
  const [streams, messages] = await Promise.all([
    listAgentStreams(ctx, threadId),
    ctx.runQuery(components.agent.messages.listMessagesByThreadId, {
      threadId,
      order: 'asc',
      paginationOpts: { numItems: 1, cursor: null },
    }),
  ]);
  return streams.length === 0 && messages.page.length === 0;
}
