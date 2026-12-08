import { afterEach, describe, expect, it, vi } from 'vitest';
import { internal } from '../_generated/api';
import { initConvexTest } from './convexTest.setup';

const HOUR_MS = 60 * 60 * 1000;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('cost alert monitor', () => {
  it('schedules the next evaluation from inside a scheduled evaluation', async () => {
    vi.useFakeTimers();
    // The alert fails to evaluate offline; the run still records the error and reschedules.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      }),
    );
    const t = initConvexTest();
    const { firstJob } = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        email: 'alerts@example.com',
        enabled: true,
        tokenIdentifier: 'alerts',
      });
      const orgId = await ctx.db.insert('organizations', { name: 'Alerts', ownerId: userId });
      await ctx.db.insert('costAlerts', {
        orgId,
        name: 'Spend alert',
        enabled: true,
        severity: 'warning',
        channelIds: [],
        cooldownMinutes: 60,
        notifyOnRecovery: false,
        condition: { type: 'absolute_spend_threshold', window: 'last_hour', thresholdUsd: 1 },
        createdByUserId: userId,
        updatedByUserId: userId,
        createdAt: 1,
        updatedAt: 1,
      });
      const firstJob = await ctx.scheduler.runAfter(
        0,
        internal.integrations.costAlerts.evaluateOrg,
        { orgId },
      );
      await ctx.db.insert('costAlertMonitors', {
        orgId,
        schedulerId: firstJob,
        nextEvaluationAt: Date.now(),
      });
      return { firstJob };
    });

    await vi.advanceTimersByTimeAsync(1);
    await t.finishInProgressScheduledFunctions();

    const { monitor, jobs } = await t.run(async (ctx) => ({
      monitor: await ctx.db.query('costAlertMonitors').unique(),
      jobs: await ctx.db.system.query('_scheduled_functions').collect(),
    }));
    expect(jobs.find((job) => job._id === firstJob)?.state.kind).toBe('success');
    expect(monitor?.lastError).toContain('Spend alert');
    expect(monitor?.schedulerId).not.toBe(firstJob);
    const nextJob = jobs.find((job) => job._id === monitor?.schedulerId);
    expect(nextJob?.state.kind).toBe('pending');
    expect(nextJob?.scheduledTime).toBeGreaterThanOrEqual(Date.now() + HOUR_MS);
    expect(nextJob?.scheduledTime).toBeLessThan(Date.now() + HOUR_MS + 1_000);
  });
});
