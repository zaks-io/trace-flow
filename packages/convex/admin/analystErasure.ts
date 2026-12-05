import {
  internalAction,
  internalMutation,
  internalQuery,
  type ActionCtx,
} from '../_generated/server';
import { v } from 'convex/values';
import { components, internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import { finalizeSweptOrgDeletion } from './admin';

// Organization deletion erases each Analyst conversation from the Agent component before the
// analystThreads row that points at it, and finalizes the organization only after the last one. A
// failure leaves the remaining rows for the next deletion run, so no conversation is orphaned.

// The Agent component accepts writes to a deleted thread, and an Analyst answer that started before
// deletion can keep writing until Convex ends its action: 30 minutes in the Convex runtime
// (https://docs.convex.dev/production/state/limits). No answer can start once deletion has begun,
// so erasing after this window leaves nothing that can still write.
export const ANALYST_WRITE_WINDOW_MS = 31 * 60_000;
// Each erasure run starts no new page after this budget, well inside its own action limit, and
// schedules the next run to resume from what is left.
const ERASURE_RUN_BUDGET_MS = 10 * 60_000;
// A message can be as large as Convex's 1 MiB document limit, so ten per transaction stays under the
// 16 MiB read limit.
const AGENT_MESSAGES_PER_PAGE = 10;
const AGENT_STREAM_STATES = ['streaming', 'finished', 'aborted'] as const;
const STREAM_DELETE_POLL_MS = 1_000;
const THREADS_PER_PAGE = 100;
// Convex runs a scheduled action at most once, so a failed run schedules its own retry, waiting
// 1, 2, 4 and 8 minutes. After the last attempt the organization stays pending until an admin
// runs the deletion again, which schedules erasure afresh.
const ERASURE_ATTEMPTS = 5;
const ERASURE_RETRY_BASE_MS = 60_000;

/**
 * Schedules erasure when the organization has Analyst conversations. Returns when it will run, or
 * null when there is nothing to erase.
 */
export const scheduleAnalystErasure = internalMutation({
  args: { orgId: v.id('organizations') },
  returns: v.union(v.null(), v.number()),
  handler: async (ctx, args) => {
    const org = await ctx.db.get(args.orgId);
    if (!org) throw new Error('Organization not found');
    // An overlapping deletion run already erased and finalized the organization.
    if (org.deletedAt !== undefined) return null;
    if (org.deletionStartedAt === undefined) {
      throw new Error('Organization deletion has not started');
    }
    const thread = await ctx.db
      .query('analystThreads')
      .withIndex('by_org_id', (q) => q.eq('orgId', args.orgId))
      .first();
    if (!thread) return null;

    const eraseAt = org.deletionStartedAt + ANALYST_WRITE_WINDOW_MS;
    await ctx.scheduler.runAt(eraseAt, internal.admin.analystErasure.eraseAnalystConversations, {
      orgId: args.orgId,
    });
    return eraseAt;
  },
});

/** Returns null once the organization is finalized, as when another erasure run finished it. */
export const listAnalystThreadsToErase = internalQuery({
  args: { orgId: v.id('organizations') },
  returns: v.union(
    v.null(),
    v.object({
      eraseAt: v.number(),
      threads: v.array(v.object({ _id: v.id('analystThreads'), agentThreadId: v.string() })),
    }),
  ),
  handler: async (ctx, args) => {
    const org = await ctx.db.get(args.orgId);
    if (!org) throw new Error('Organization not found');
    if (org.deletedAt !== undefined) return null;
    if (org.deletionStartedAt === undefined) {
      throw new Error('Organization deletion has not started');
    }
    const threads = await ctx.db
      .query('analystThreads')
      .withIndex('by_org_id', (q) => q.eq('orgId', args.orgId))
      .take(THREADS_PER_PAGE);
    return {
      eraseAt: org.deletionStartedAt + ANALYST_WRITE_WINDOW_MS,
      threads: threads.map(({ _id, agentThreadId }) => ({ _id, agentThreadId })),
    };
  },
});

/** Deletes the thread row with its usage totals, so a late usage step has nothing to attach to. */
export const deleteAnalystThreadRecords = internalMutation({
  args: { analystThreadId: v.id('analystThreads') },
  returns: v.null(),
  handler: async (ctx, args) => {
    const usage = await ctx.db
      .query('analystUsageLedger')
      .withIndex('by_thread_agent', (q) => q.eq('analystThreadId', args.analystThreadId))
      .collect();
    for (const row of usage) await ctx.db.delete(row._id);
    if (await ctx.db.get(args.analystThreadId)) await ctx.db.delete(args.analystThreadId);
    return null;
  },
});

export const eraseAnalystConversations = internalAction({
  args: { orgId: v.id('organizations'), attempt: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const attempt = args.attempt ?? 1;
    try {
      await eraseOrganizationConversations(ctx, args.orgId);
    } catch (error) {
      console.error(
        `Analyst erasure failed on attempt ${attempt} of ${ERASURE_ATTEMPTS}`,
        { orgId: args.orgId },
        error,
      );
      if (attempt < ERASURE_ATTEMPTS) {
        await ctx.scheduler.runAfter(
          ERASURE_RETRY_BASE_MS * 2 ** (attempt - 1),
          internal.admin.analystErasure.eraseAnalystConversations,
          { orgId: args.orgId, attempt: attempt + 1 },
        );
      }
      throw error;
    }
    return null;
  },
});

async function eraseOrganizationConversations(
  ctx: ActionCtx,
  orgId: Id<'organizations'>,
): Promise<void> {
  const deadline = Date.now() + ERASURE_RUN_BUDGET_MS;
  const next = internal.admin.analystErasure.eraseAnalystConversations;
  for (;;) {
    const page = await ctx.runQuery(internal.admin.analystErasure.listAnalystThreadsToErase, {
      orgId,
    });
    if (page === null) return;
    if (Date.now() < page.eraseAt) {
      await ctx.scheduler.runAt(page.eraseAt, next, { orgId });
      return;
    }
    if (page.threads.length === 0) break;

    for (const thread of page.threads) {
      if (!(await eraseAgentThread(ctx, thread.agentThreadId, deadline))) {
        await ctx.scheduler.runAfter(0, next, { orgId });
        return;
      }
      await ctx.runMutation(internal.admin.analystErasure.deleteAnalystThreadRecords, {
        analystThreadId: thread._id,
      });
    }
  }
  await finalizeSweptOrgDeletion(ctx, orgId);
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
