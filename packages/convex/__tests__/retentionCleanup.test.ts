import { afterEach, describe, expect, it, vi } from 'vitest';
import { internal } from '../_generated/api';
import { COST_ALERT_DELIVERY_RETENTION_MS } from '../costAlerts';
import { initConvexTest } from './convexTest.setup';

const DAY_MS = 24 * 60 * 60 * 1000;

afterEach(() => {
  vi.useRealTimers();
});

describe('costAlerts.cleanupOldDeliveries', () => {
  it('deletes deliveries older than 90 days and preserves recent deliveries', async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 11, 10, 4, 15, 0);
    vi.setSystemTime(now);

    const t = initConvexTest();
    const { orgId, channelId } = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        email: 'owner@example.com',
        enabled: true,
        tokenIdentifier: 'owner-user',
      });
      const orgId = await ctx.db.insert('organizations', {
        name: 'Org',
        ownerId: userId,
      });
      const channelId = await ctx.db.insert('costAlertChannels', {
        orgId,
        name: 'Email',
        enabled: true,
        config: { type: 'email', recipients: ['owner@example.com'] },
        createdByUserId: userId,
        createdAt: now,
        updatedAt: now,
      });
      return { orgId, channelId };
    });

    const staleAt = now - COST_ALERT_DELIVERY_RETENTION_MS - DAY_MS;
    const recentAt = now - 10 * DAY_MS;

    await t.run(async (ctx) => {
      await ctx.db.insert('costAlertDeliveries', {
        orgId,
        channelId,
        eventType: 'triggered',
        status: 'success',
        idempotencyKey: 'stale-1',
        payloadSummary: 'stale',
        attemptedAt: staleAt,
        deliveredAt: staleAt,
      });
      await ctx.db.insert('costAlertDeliveries', {
        orgId,
        channelId,
        eventType: 'recovered',
        status: 'failed',
        idempotencyKey: 'stale-2',
        payloadSummary: 'stale',
        attemptedAt: staleAt + 1000,
        error: 'timeout',
      });
      await ctx.db.insert('costAlertDeliveries', {
        orgId,
        channelId,
        eventType: 'triggered',
        status: 'success',
        idempotencyKey: 'recent-1',
        payloadSummary: 'recent',
        attemptedAt: recentAt,
        deliveredAt: recentAt,
      });
    });

    const result = await t.mutation(internal.costAlerts.cleanupOldDeliveries, {});
    expect(result).toEqual({ deleted: 2 });

    const remaining = await t.run((ctx) => ctx.db.query('costAlertDeliveries').collect());
    expect(remaining.map((row) => row.idempotencyKey)).toEqual(['recent-1']);
  });

  it('bounds deletion to 500 deliveries per run', async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 11, 10, 4, 15, 0);
    vi.setSystemTime(now);

    const t = initConvexTest();
    const { orgId, channelId } = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        email: 'owner@example.com',
        enabled: true,
        tokenIdentifier: 'owner-user',
      });
      const orgId = await ctx.db.insert('organizations', {
        name: 'Org',
        ownerId: userId,
      });
      const channelId = await ctx.db.insert('costAlertChannels', {
        orgId,
        name: 'Email',
        enabled: true,
        config: { type: 'email', recipients: ['owner@example.com'] },
        createdByUserId: userId,
        createdAt: now,
        updatedAt: now,
      });
      return { orgId, channelId };
    });

    const staleAt = now - COST_ALERT_DELIVERY_RETENTION_MS - DAY_MS;
    await t.run(async (ctx) => {
      for (let i = 0; i < 510; i++) {
        await ctx.db.insert('costAlertDeliveries', {
          orgId,
          channelId,
          eventType: 'triggered',
          status: 'success',
          idempotencyKey: `stale-${i}`,
          payloadSummary: 'stale',
          attemptedAt: staleAt + i,
          deliveredAt: staleAt + i,
        });
      }
    });

    expect(await t.mutation(internal.costAlerts.cleanupOldDeliveries, {})).toEqual({
      deleted: 500,
    });
    expect(await t.mutation(internal.costAlerts.cleanupOldDeliveries, {})).toEqual({
      deleted: 10,
    });
    expect(await t.run((ctx) => ctx.db.query('costAlertDeliveries').collect())).toEqual([]);
  });
});

describe('stripeEvents.cleanupOldEvents', () => {
  it('deletes old processed and failed events via by_status_processed_at while preserving recent and in-flight events', async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 11, 10, 4, 0, 0);
    vi.setSystemTime(now);

    const t = initConvexTest();
    const staleAt = now - 91 * DAY_MS;
    const recentAt = now - 10 * DAY_MS;

    await t.run(async (ctx) => {
      await ctx.db.insert('stripeEvents', {
        eventId: 'evt_old_processed',
        eventType: 'invoice.paid',
        status: 'processed',
        processedAt: staleAt,
      });
      await ctx.db.insert('stripeEvents', {
        eventId: 'evt_old_failed',
        eventType: 'invoice.paid',
        status: 'failed',
        processedAt: staleAt,
        error: 'boom',
      });
      await ctx.db.insert('stripeEvents', {
        eventId: 'evt_recent_processed',
        eventType: 'invoice.paid',
        status: 'processed',
        processedAt: recentAt,
      });
      await ctx.db.insert('stripeEvents', {
        eventId: 'evt_in_flight',
        eventType: 'invoice.paid',
        status: 'processing',
        processingStartedAt: staleAt,
      });
      await ctx.db.insert('stripeEvents', {
        eventId: 'evt_processed_missing_timestamp',
        eventType: 'invoice.paid',
        status: 'processed',
      });
    });

    const result = await t.mutation(internal.billing.stripeEvents.cleanupOldEvents, {});
    expect(result).toEqual({ deleted: 2 });

    const remaining = await t.run((ctx) => ctx.db.query('stripeEvents').collect());
    expect(remaining.map((row) => row.eventId).sort()).toEqual([
      'evt_in_flight',
      'evt_processed_missing_timestamp',
      'evt_recent_processed',
    ]);
  });
});
