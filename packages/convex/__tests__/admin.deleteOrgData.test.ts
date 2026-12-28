import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createThread, saveMessage } from '@convex-dev/agent';
import { LLM_API_KEY_DATASOURCES } from '../integrations/tinybird';
import { ANALYST_WRITE_WINDOW_MS } from '../admin/analystErasure';
import type * as StripeModule from '../billing/stripe';
import { api, components, internal } from '../_generated/api';
import { initConvexTest } from './convexTest.setup';

import { beginDeletionSweep } from './orgDeletion.setup';

const stripe = vi.hoisted(() => ({ cancel: vi.fn(), retrieve: vi.fn() }));
vi.mock('../billing/stripe', async (importOriginal) => ({
  ...(await importOriginal<typeof StripeModule>()),
  getStripeClient: () => ({ subscriptions: stripe }),
}));

function mockProviders() {
  const deletes = new Map<string, string | null>();
  const ingest = vi.fn(() => Response.json({ ready: true }));
  const tinybird = vi.fn((url: URL, init?: RequestInit) => {
    const match = /^\/v0\/datasources\/([^/]+)\/delete$/.exec(url.pathname);
    if (match) {
      deletes.set(match[1]!, new URLSearchParams(String(init?.body)).get('delete_condition'));
      return Response.json({ job_id: match[1]!.replaceAll('_', '-') });
    }
    const jobId = url.pathname.slice('/v0/jobs/'.length);
    return Response.json({ job_id: jobId, status: 'done' });
  });
  vi.stubEnv('AGENT_INGEST_URL', 'https://collector.example.com');
  vi.stubEnv('AGENT_INGEST_SHARED_SECRET', 'fixture-secret');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: URL | string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.host === 'collector.example.com') return ingest();
      if (url.pathname.startsWith('/v0/datasources/') || url.pathname.startsWith('/v0/jobs/')) {
        return tinybird(url, init);
      }
      throw new Error('Unexpected network call in organization deletion test');
    }),
  );
  return { ingest, tinybird, deletes };
}

// convex-test starts each transaction at or after the previous commit, so under frozen timers a
// failed attempt schedules its retry a few milliseconds past the test clock plus the backoff.
function expectRetryAfter(retryAt: number | undefined, delayMs: number): number {
  if (retryAt === undefined) throw new Error('Expected a scheduled retry');
  expect(retryAt - Date.now()).toBeGreaterThanOrEqual(delayMs);
  expect(retryAt - Date.now()).toBeLessThan(delayMs + 1_000);
  return retryAt;
}

async function seedOrg(t: ReturnType<typeof initConvexTest>, stripeSubscriptionId?: string) {
  const admin = t.withIdentity({ tokenIdentifier: 'deletion-admin' });
  const { orgId, ownerId } = await t.run(async (ctx) => {
    const ownerId = await ctx.db.insert('users', {
      email: 'deletion-admin@example.com',
      enabled: true,
      isAdmin: true,
      tokenIdentifier: 'deletion-admin',
    });
    const orgId = await ctx.db.insert('organizations', { name: 'Deleting', ownerId });
    if (stripeSubscriptionId !== undefined) {
      await ctx.db.insert('subscriptions', {
        orgId,
        status: 'active',
        tier: 'pro',
        monthlyUnits: 100,
        addonUnits: 0,
        currentPeriodStart: 1,
        currentPeriodEnd: 2,
        currentPeriodOverageSpentCents: 0,
        addonPurchaseCount: 0,
        stripeSubscriptionId,
      });
    }
    return { orgId, ownerId };
  });
  return { orgId, ownerId, admin };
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

describe('admin.deleteOrgData', () => {
  let providers: ReturnType<typeof mockProviders>;

  beforeEach(() => {
    providers = mockProviders();
    stripe.retrieve.mockReset();
    stripe.cancel.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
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
        const quota = { orgId: org, userId, provider: 'codex' as const, accountKey: sessionPk };
        await ctx.db.insert('providerQuotas', {
          ...quota,
          accountHint: null,
          plan: null,
          windows: [],
          observedAt: 1,
        });
        await ctx.db.insert('providerQuotaSamples', {
          ...quota,
          windowKey: 'codex/primary',
          usedPercent: 1,
          resetsAt: null,
          observedAt: 1,
        });
        await ctx.db.insert('yearRecaps', {
          orgId: org,
          userId,
          year: 2026,
          timeZone: 'UTC',
          status: 'building',
          requestedAt: 1,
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
    const run = await beginDeletionSweep(t, seeded.orgId);
    const batch = await t.mutation(internal.admin.orgDeletionRecords.deleteOrgRecordsBatch, run);
    await t.mutation(internal.admin.orgDeletion.confirmBillingErasure, run);
    await t.run(async (ctx) => {
      const deletion = await ctx.db.query('orgDeletions').unique();
      await ctx.db.patch(deletion!._id, { run: undefined });
    });
    expect(batch).toMatchObject({
      hasMore: false,
      counts: {
        analystUsage: 1,
        agentSessionOwners: 1,
        providerQuotas: 1,
        providerQuotaSamples: 1,
      },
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
      recaps: await ctx.db.query('yearRecaps').collect(),
      quotas: await ctx.db.query('providerQuotas').collect(),
      quotaSamples: await ctx.db.query('providerQuotaSamples').collect(),
      lateUsage: await ctx.db.query('usage').collect(),
      org: await ctx.db.get(seeded.orgId),
    }));
    expect(remaining.lateUsage).toEqual([]);
    expect(remaining.threads.map((thread) => thread.title)).toEqual(['retained-session']);
    expect(remaining.usage).toHaveLength(1);
    expect(remaining.owners.map((owner) => owner.sessionPk)).toEqual(['retained-session']);
    expect(remaining.recaps).toHaveLength(1);
    expect(remaining.recaps[0]?.orgId).not.toBe(seeded.orgId);
    for (const rows of [remaining.quotas, remaining.quotaSamples]) {
      expect(rows.map((row) => row.accountKey)).toEqual(['retained-session']);
    }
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

  it('preserves the Analyst pointer and retries a failed erasure up to five times', async () => {
    vi.useFakeTimers();
    const t = initConvexTest();
    const { orgId } = await seedRetiringOrg(
      t,
      Date.now() - ANALYST_WRITE_WINDOW_MS,
      'not-an-agent-thread',
    );
    const status = () => t.query(internal.admin.orgDeletion.getOrgDeletionStatus, { orgId });
    const run = () => t.action(internal.admin.analystErasure.eraseAnalystConversations, { orgId });
    providers.ingest.mockReturnValueOnce(new Response(null, { status: 503 }));
    await run();
    expect(await status()).toMatchObject({ step: 'agentIngestion', failed: true });
    const ingestionRetryAt = expectRetryAfter((await status())?.nextRunAt, 60_000);
    await run();
    expect(providers.ingest).toHaveBeenCalledTimes(1);
    vi.setSystemTime(ingestionRetryAt);
    await run();
    for (const minutes of [1, 2, 4, 8]) {
      const waiting = await status();
      expect(waiting).toMatchObject({ step: 'analyst', failed: true });
      const retryAt = expectRetryAfter(waiting?.nextRunAt, minutes * 60_000);
      // Run the scheduled handler at its due time without advancing other test scheduler jobs.
      vi.setSystemTime(retryAt);
      if (minutes === 8) {
        await expect(run()).rejects.toThrow('needs administrator attention at analyst');
      } else {
        await run();
      }
    }
    expect(await status()).toMatchObject({ step: 'analyst', failed: true });
    expect((await status())?.nextRunAt).toBeUndefined();
    expect(await t.run((ctx) => ctx.db.query('analystThreads').collect())).toHaveLength(1);
    expect((await t.run((ctx) => ctx.db.get(orgId)))?.deletedAt).toBeUndefined();
    expect(providers.ingest).toHaveBeenCalledTimes(2);

    // A late scheduled retry cannot start a new chain after the previous one was exhausted.
    await t.action(internal.admin.admin.deleteOrgDataScheduled, {
      orgId,
      scheduledFor: Date.now(),
    });
    expect((await status())?.nextRunAt).toBeUndefined();

    // Only an explicit administrator retry can start a fresh chain.
    await run();
    expect((await status())?.nextRunAt).toBeUndefined();
    const { admin } = await seedOrg(t);
    await admin.action(api.admin.admin.deleteOrgData, { orgId, reportProgress: true });
    expectRetryAfter((await status())?.nextRunAt, 60_000);
  });

  it('waits until an answer started before deletion can no longer write', async () => {
    vi.useFakeTimers();
    const t = initConvexTest();
    const deletionStartedAt = Date.now();
    const { orgId } = await seedRetiringOrg(t, deletionStartedAt);
    const eraseAt = deletionStartedAt + ANALYST_WRITE_WINDOW_MS;

    expect(await t.action(internal.admin.admin.deleteOrgDataScheduled, { orgId })).toMatchObject({
      step: 'analyst',
      nextRunAt: eraseAt,
    });
    await t.action(internal.admin.analystErasure.eraseAnalystConversations, { orgId });

    const state = await t.run(async (ctx) => ({
      threads: await ctx.db.query('analystThreads').collect(),
      org: await ctx.db.get(orgId),
      scheduled: (await ctx.db.system.query('_scheduled_functions').collect()).filter((job) =>
        job.name.includes('deleteOrgDataScheduled'),
      ),
    }));
    expect(state.threads).toHaveLength(1);
    expect(state.org?.deletedAt).toBeUndefined();
    expect(state.scheduled.map((job) => job.scheduledTime)).toEqual([eraseAt]);
    vi.setSystemTime(eraseAt);
    await vi.runOnlyPendingTimersAsync();
    await t.finishInProgressScheduledFunctions();
    expect((await t.run((ctx) => ctx.db.get(orgId)))?.deletedAt).toEqual(expect.any(Number));
    expect(providers.ingest).toHaveBeenCalledTimes(1);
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
    const run = await beginDeletionSweep(t, orgId);
    const first = await t.mutation(internal.admin.orgDeletionRecords.deleteOrgRecordsBatch, run);
    expect(first.hasMore).toBe(true);
    expect(await t.run((ctx) => ctx.db.query('analystSandboxRunEvents').collect())).toHaveLength(6);
    const second = await t.mutation(internal.admin.orgDeletionRecords.deleteOrgRecordsBatch, run);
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

    await t.mutation(internal.admin.orgDeletion.claimOrgDeletion, { orgId, runId: 'start' });
    const organization = await t.run((ctx) => ctx.db.get(orgId));

    expect(organization?.deletionStartedAt).toEqual(expect.any(Number));
    expect(organization?.agentIngestionMigrationId).toBe('bounded-agent-ingestion-v1');
  });

  it('leaves a failed Stripe cancellation pending and resumes without redoing confirmed work', async () => {
    const t = initConvexTest();
    const { orgId, ownerId, admin } = await seedOrg(t, 'sub_pending');
    const keyId = await t.run((ctx) =>
      ctx.db.insert('apiKeys', {
        analyticsKeyId: `sha256:${'1'.repeat(64)}`,
        keyPrefix: 'sk-test-',
        userId: ownerId,
        orgId,
        expiresAt: Date.now() + 60_000,
      }),
    );
    stripe.retrieve.mockResolvedValue({ id: 'sub_pending', status: 'active' });
    stripe.cancel.mockRejectedValueOnce(new Error('Cancellation response lost'));

    const first = await admin.action(api.admin.admin.deleteOrgData, {
      orgId,
      reportProgress: true,
    });
    expect(first).toMatchObject({
      step: 'billing',
      failed: true,
      stripe: 'pending',
      convexDeleted: { apiKeys: 1 },
    });
    expect(await admin.query(api.admin.admin.orgDeletionStatus, { orgId })).toEqual(first);
    expect(await t.run((ctx) => ctx.db.get(keyId))).toBeNull();
    expect(await t.run((ctx) => ctx.db.query('subscriptions').first())).toMatchObject({
      stripeSubscriptionId: 'sub_pending',
    });
    expect((await t.run((ctx) => ctx.db.get(orgId)))?.deletedAt).toBeUndefined();
    const tinybirdCalls = providers.tinybird.mock.calls.length;

    // A successful cancel whose reply was lost is reconciled by a Stripe read on retry.
    stripe.retrieve.mockResolvedValue({ id: 'sub_pending', status: 'canceled' });
    const second = await admin.action(api.admin.admin.deleteOrgData, {
      orgId,
      reportProgress: true,
    });
    expect(second).toMatchObject({
      step: 'complete',
      failed: false,
      stripe: 'canceled',
      convexDeleted: { apiKeys: 1 },
    });
    expect(stripe.cancel).toHaveBeenCalledExactlyOnceWith('sub_pending');
    expect(providers.ingest).toHaveBeenCalledTimes(1);
    expect(providers.tinybird).toHaveBeenCalledTimes(tinybirdCalls);
    expect(await t.run((ctx) => ctx.db.query('subscriptions').first())).toBeNull();
    const previousClient = await admin.action(api.admin.admin.deleteOrgData, { orgId });
    expect(previousClient).toMatchObject({
      tinybirdResults: { deleted: true, results: { otel_trace_spans: { success: true } } },
      stripeCanceled: true,
      analystErasureAt: null,
      convexDeleted: { apiKeys: 1 },
    });
  });

  it('does not treat an unknown Stripe ID as cancellation and retains the captured ID across writes', async () => {
    const t = initConvexTest();
    const { orgId, admin } = await seedOrg(t, 'sub_unknown');
    stripe.retrieve.mockRejectedValueOnce(
      Object.assign(new Error('Missing'), { code: 'resource_missing' }),
    );
    expect(
      await admin.action(api.admin.admin.deleteOrgData, { orgId, reportProgress: true }),
    ).toMatchObject({
      step: 'billing',
      stripe: 'pending',
      failed: true,
    });
    await t.run(async (ctx) => {
      const subscription = await ctx.db.query('subscriptions').first();
      await ctx.db.patch(subscription!._id, { stripeSubscriptionId: undefined });
    });
    stripe.retrieve.mockResolvedValueOnce({ id: 'sub_unknown', status: 'active' });
    stripe.cancel.mockResolvedValueOnce({ id: 'sub_unknown', status: 'canceled' });
    expect(
      await admin.action(api.admin.admin.deleteOrgData, { orgId, reportProgress: true }),
    ).toMatchObject({
      step: 'complete',
      stripe: 'canceled',
    });
    expect(stripe.cancel).toHaveBeenCalledExactlyOnceWith('sub_unknown');
  });

  it('lets only one public or scheduled attempt erase data and never changes completed progress', async () => {
    const t = initConvexTest();
    const { orgId, admin } = await seedOrg(t);
    let allowIngest!: (response: Response) => void;
    let ingestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      ingestStarted = resolve;
    });
    const response = new Promise<Response>((resolve) => {
      allowIngest = resolve;
    });
    const network = vi.mocked(fetch);
    network.mockImplementationOnce(async () => {
      expect((await t.run((ctx) => ctx.db.get(orgId)))?.deletionStartedAt).toEqual(
        expect.any(Number),
      );
      ingestStarted();
      return response;
    });

    const first = admin.action(api.admin.admin.deleteOrgData, { orgId, reportProgress: true });
    await started;
    expect(await t.action(internal.admin.admin.deleteOrgDataScheduled, { orgId })).toMatchObject({
      step: 'agentIngestion',
      leaseExpiresAt: expect.any(Number),
    });
    expect(network).toHaveBeenCalledTimes(1);
    allowIngest(Response.json({ ready: true }));
    const completed = await first;
    expect(completed).toMatchObject({ step: 'complete', stripe: 'no_subscription' });
    expect(stripe.retrieve).not.toHaveBeenCalled();

    const state = await t.run(async (ctx) => ({
      org: await ctx.db.get(orgId),
      deletion: await ctx.db.query('orgDeletions').unique(),
    }));
    expect(await t.action(internal.admin.admin.deleteOrgDataScheduled, { orgId })).toEqual(
      completed,
    );
    await t.mutation(internal.admin.orgDeletion.failOrgDeletion, { orgId, runId: 'stale' });
    expect(
      await t.run(async (ctx) => ({
        org: await ctx.db.get(orgId),
        deletion: await ctx.db.query('orgDeletions').unique(),
      })),
    ).toEqual(state);
  });

  it('checks a subscription that appears while Analyst erasure is waiting', async () => {
    vi.useFakeTimers();
    const t = initConvexTest();
    const startedAt = Date.now();
    const { orgId } = await seedRetiringOrg(t, startedAt);
    expect(await t.action(internal.admin.admin.deleteOrgDataScheduled, { orgId })).toMatchObject({
      step: 'analyst',
      stripe: 'no_subscription',
    });
    const subscriptionId = await t.run((ctx) =>
      ctx.db.insert('subscriptions', {
        orgId,
        status: 'active',
        tier: 'pro',
        monthlyUnits: 100,
        addonUnits: 0,
        currentPeriodStart: 1,
        currentPeriodEnd: 2,
        currentPeriodOverageSpentCents: 0,
        addonPurchaseCount: 0,
        stripeSubscriptionId: 'sub_late',
      }),
    );
    stripe.retrieve.mockRejectedValueOnce(new Error('Stripe timeout'));
    vi.setSystemTime(startedAt + ANALYST_WRITE_WINDOW_MS);
    const waiting = await t.action(internal.admin.admin.deleteOrgDataScheduled, { orgId });
    expect(waiting).toMatchObject({ step: 'finalSweep', stripe: 'pending', failed: true });
    expect(await t.run((ctx) => ctx.db.get(subscriptionId))).not.toBeNull();
    expect(await t.run((ctx) => ctx.db.query('analystThreads').collect())).toEqual([]);

    stripe.retrieve.mockResolvedValueOnce({ id: 'sub_late', status: 'active' });
    stripe.cancel.mockResolvedValueOnce({ id: 'sub_late', status: 'canceled' });
    vi.setSystemTime(expectRetryAfter(waiting?.nextRunAt, 60_000));
    expect(await t.action(internal.admin.admin.deleteOrgDataScheduled, { orgId })).toMatchObject({
      step: 'complete',
      stripe: 'canceled',
      failed: false,
    });
    expect(await t.run((ctx) => ctx.db.get(subscriptionId))).toBeNull();
    expect(stripe.cancel).toHaveBeenCalledExactlyOnceWith('sub_late');
    expect(providers.ingest).toHaveBeenCalledTimes(1);
  });

  it('recovers a terminated attempt after its lease expires and fences the old attempt', async () => {
    vi.useFakeTimers();
    const t = initConvexTest();
    const { orgId, admin } = await seedOrg(t);
    const previous = { orgId, runId: 'terminated' };
    expect(await t.mutation(internal.admin.orgDeletion.claimOrgDeletion, previous)).toBe(true);
    await t.mutation(internal.admin.orgDeletion.confirmExternalErasure, {
      ...previous,
      step: 'agentIngestion',
    });
    const pending = await admin.query(api.admin.admin.orgDeletionStatus, { orgId });
    expect(pending?.step).toBe('tinybird');
    await vi.advanceTimersByTimeAsync(pending!.leaseExpiresAt! - Date.now());
    await t.finishInProgressScheduledFunctions();
    expect(await admin.query(api.admin.admin.orgDeletionStatus, { orgId })).toMatchObject({
      step: 'tinybird',
      failed: true,
      nextRunAt: Date.now() + 60_000,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await t.finishInProgressScheduledFunctions();
    expect(await admin.query(api.admin.admin.orgDeletionStatus, { orgId })).toMatchObject({
      step: 'complete',
      stripe: 'no_subscription',
    });
    expect(providers.ingest).not.toHaveBeenCalled();
    await expect(
      t.mutation(internal.admin.orgDeletion.confirmExternalErasure, {
        ...previous,
        step: 'tinybird',
      }),
    ).rejects.toThrow('attempt is no longer active');
  });

  it('keeps active and removed key IDs through Tinybird retries, then sweeps both', async () => {
    vi.useFakeTimers();
    const t = initConvexTest();
    const { orgId, ownerId, admin } = await seedOrg(t);
    const keyId = await t.run((ctx) =>
      ctx.db.insert('apiKeys', {
        analyticsKeyId: `sha256:${'2'.repeat(64)}`,
        keyPrefix: 'sk-retry',
        userId: ownerId,
        orgId,
        expiresAt: Date.now() + 60_000,
      }),
    );
    const otherErasureId = await t.run(async (ctx) => {
      await ctx.db.patch(ownerId, { orgId });
      const otherOrg = await ctx.db.insert('organizations', { ownerId, name: 'Retained' });
      return ctx.db.insert('apiKeyErasures', {
        orgId: otherOrg,
        analyticsKeyId: `sha256:${'4'.repeat(64)}`,
        createdAt: 1,
        secondPassAt: 1 + 60 * 60_000,
      });
    });
    const removedHash = `sha256:${'3'.repeat(64)}`;
    const removedId = await t.run((ctx) =>
      ctx.db.insert('apiKeys', {
        analyticsKeyId: removedHash,
        keyPrefix: 'removed',
        orgId,
        userId: ownerId,
        expiresAt: Date.now() + 60_000,
      }),
    );
    await admin.mutation(api.apiKeys.remove, { id: removedId });
    const pending = () => t.query(internal.apiKeys.listPendingErasuresByOrgId, { orgId });
    providers.tinybird.mockReturnValueOnce(new Response(null, { status: 503 }));
    expect(
      await admin.action(api.admin.admin.deleteOrgData, { orgId, reportProgress: true }),
    ).toMatchObject({
      step: 'tinybird',
      failed: true,
    });
    expect(await t.run((ctx) => ctx.db.get(keyId))).not.toBeNull();
    expect(await pending()).toEqual([removedHash]);
    providers.deletes.clear();
    expect(
      await admin.action(api.admin.admin.deleteOrgData, { orgId, reportProgress: true }),
    ).toMatchObject({
      step: 'complete',
      convexDeleted: { apiKeys: 1 },
    });
    for (const datasource of LLM_API_KEY_DATASOURCES) {
      expect(providers.deletes.get(datasource)).toBe(
        `ApiKey IN ('sha256:${'2'.repeat(64)}','${removedHash}')`,
      );
    }
    expect(await pending()).toEqual([]);
    expect(await t.run((ctx) => ctx.db.get(otherErasureId))).not.toBeNull();
    expect(providers.ingest).toHaveBeenCalledTimes(1);
  });

  it('keeps later phases pending and automatically resumes after an ingestion outage', async () => {
    vi.useFakeTimers();
    const t = initConvexTest();
    const { orgId } = await seedOrg(t);
    providers.ingest.mockReturnValueOnce(new Response(null, { status: 503 }));
    const waiting = await t.action(internal.admin.admin.deleteOrgDataScheduled, { orgId });
    expect(waiting).toMatchObject({ step: 'agentIngestion', failed: true });
    const retryAt = expectRetryAfter(waiting?.nextRunAt, 60_000);
    expect(providers.tinybird).not.toHaveBeenCalled();
    expect(stripe.retrieve).not.toHaveBeenCalled();
    expect((await t.run((ctx) => ctx.db.get(orgId)))?.deletedAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(retryAt - Date.now());
    await t.finishInProgressScheduledFunctions();
    expect(await t.query(internal.admin.orgDeletion.getOrgDeletionStatus, { orgId })).toMatchObject(
      {
        step: 'complete',
        failed: false,
      },
    );
    expect(providers.ingest).toHaveBeenCalledTimes(2);
  });

  it("deletes all of a member's MCP refresh tokens before marking it removed, across batches", async () => {
    const t = initConvexTest();
    const { orgId, userId, membershipId } = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        email: 'tokens@example.com',
        enabled: true,
        tokenIdentifier: 'tokens',
      });
      const orgId = await ctx.db.insert('organizations', { name: 'Tokens', ownerId: userId });
      const membershipId = await ctx.db.insert('organizationMembers', {
        orgId,
        userId,
        role: 'owner',
        status: 'active',
        joinedAt: 1,
      });
      // One more refresh token than a batch can delete.
      for (let i = 0; i <= 500; i++) {
        await ctx.db.insert('mcpRefreshTokens', {
          hashedTokenId: `token-hash-${i}`,
          userId,
          auth0RefreshToken: `enc:v1:token-${i}`,
          encryptionVersion: 1,
          expiresAt: 100_000,
        });
      }
      return { orgId, userId, membershipId };
    });

    const run = await beginDeletionSweep(t, orgId);
    let batches = 0;
    let hasMore = true;
    while (hasMore) {
      ({ hasMore } = await t.mutation(
        internal.admin.orgDeletionRecords.deleteOrgRecordsBatch,
        run,
      ));
      batches++;
    }

    const state = await t.run(async (ctx) => ({
      tokens: await ctx.db
        .query('mcpRefreshTokens')
        .withIndex('by_user_id', (q) => q.eq('userId', userId))
        .collect(),
      membership: await ctx.db.get(membershipId),
    }));
    expect(batches).toBeGreaterThan(1);
    expect(state.tokens).toEqual([]);
    expect(state.membership).toMatchObject({ status: 'removed' });
  });

  it('keeps the MCP refresh tokens of a member who has already joined another organization', async () => {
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
      await ctx.db.insert('mcpRefreshTokens', {
        hashedTokenId: 'moved-member-token',
        userId,
        auth0RefreshToken: 'enc:v1:moved-token',
        encryptionVersion: 1,
        expiresAt: 100_000,
      });
      return { orgId, userId, membershipId };
    });

    const run = await beginDeletionSweep(t, orgId);
    const batch = await t.mutation(internal.admin.orgDeletionRecords.deleteOrgRecordsBatch, run);

    const state = await t.run(async (ctx) => ({
      tokens: await ctx.db
        .query('mcpRefreshTokens')
        .withIndex('by_user_id', (q) => q.eq('userId', userId))
        .collect(),
      membership: await ctx.db.get(membershipId),
    }));
    expect(batch.hasMore).toBe(false);
    expect(state.tokens).toHaveLength(1);
    expect(state.membership).toMatchObject({ status: 'removed' });
    const status = await t.query(internal.admin.orgDeletion.getOrgDeletionStatus, { orgId });
    expect(status?.convexDeleted.alerts).toBe(0);
  });

  it('deletes the recaps of a large organization a page at a time', async () => {
    const t = initConvexTest();
    const orgId = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        email: 'recaps@example.com',
        enabled: true,
        tokenIdentifier: 'recaps',
      });
      const org = await ctx.db.insert('organizations', { name: 'Recaps', ownerId: userId });
      const recap = { orgId: org, userId, timeZone: 'UTC', status: 'empty' as const };
      for (let year = 0; year < 150; year++) {
        await ctx.db.insert('yearRecaps', { ...recap, year, requestedAt: 1 });
      }
      return org;
    });
    const remaining = () =>
      t.run(async (ctx) => (await ctx.db.query('yearRecaps').collect()).length);

    const run = await beginDeletionSweep(t, orgId);
    const sweep = () => t.mutation(internal.admin.orgDeletionRecords.deleteOrgRecordsBatch, run);
    expect(await sweep()).toMatchObject({ hasMore: true });
    expect(await remaining()).toBe(50);
    expect(await sweep()).toMatchObject({ hasMore: false });
    expect(await remaining()).toBe(0);
  });

  it('preserves historical convexDeleted.alerts counts on pre-existing orgDeletions records', async () => {
    const t = initConvexTest();
    const orgId = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        email: 'legacy-count@example.com',
        enabled: true,
        tokenIdentifier: 'legacy-count',
      });
      return ctx.db.insert('organizations', { name: 'Legacy Count', ownerId: userId });
    });

    const run = await beginDeletionSweep(t, orgId);
    await t.run(async (ctx) => {
      const deletion = await ctx.db
        .query('orgDeletions')
        .withIndex('by_org', (q) => q.eq('orgId', orgId))
        .unique();
      if (!deletion) throw new Error('Expected deletion record');
      await ctx.db.patch(deletion._id, {
        convexDeleted: { ...deletion.convexDeleted, alerts: 2 },
      });
    });

    await t.mutation(internal.admin.orgDeletionRecords.deleteOrgRecordsBatch, run);
    const status = await t.query(internal.admin.orgDeletion.getOrgDeletionStatus, { orgId });
    expect(status?.convexDeleted.alerts).toBe(2);
  });
});
