import * as Sentry from '@sentry/cloudflare';
import { afterEach, expect, it, vi } from 'vitest';
import type * as SnapshotTinybird from '../snapshot-tinybird';
import {
  publishSnapshotManifest,
  snapshotJobStatus,
  startSnapshotCopy,
} from '../snapshot-tinybird';
import { processSnapshotQueue } from '../snapshot-queue';
import { makeSnapshotRunner } from './snapshot-runner-fixture';

vi.mock('../snapshot-tinybird', async (importOriginal) => ({
  ...(await importOriginal<typeof SnapshotTinybird>()),
  startSnapshotCopy: vi.fn(),
  snapshotJobStatus: vi.fn(),
  publishSnapshotManifest: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('links coordinator and SnapshotCapacity acquire/release RPC spans to snapshot queue transactions', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-26T12:00:00Z'));
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.mocked(startSnapshotCopy).mockImplementation(
    async (_env, target) => `job-${target.replaceAll('_', '-')}`,
  );
  vi.mocked(snapshotJobStatus).mockResolvedValue('done');
  vi.mocked(publishSnapshotManifest).mockResolvedValue(undefined);

  const f = await makeSnapshotRunner();
  await f.coordinator.scheduleSnapshot({ orgId: f.orgId });

  const events: Sentry.Event[] = [];
  const client = new Sentry.CloudflareClient({
    dsn: 'https://public@example.test/1',
    integrations: [],
    stackParser: () => [],
    tracesSampleRate: 1,
    transport: () => ({
      send: async (envelope) => {
        for (const [header, payload] of envelope[1]) {
          if (header.type === 'transaction') events.push(payload as Sentry.Event);
        }
        return { statusCode: 200 };
      },
      flush: async () => true,
    }),
  });
  client.init();

  for (let step = 0; step < 30; step++) {
    const schedule = await f.coordinator.getSnapshotSchedule({});
    if (schedule.wakeAtMs === null) break;
    vi.setSystemTime(schedule.wakeAtMs);
    const ack = vi.fn();
    const retry = vi.fn();
    await Sentry.withScope(async (scope) => {
      scope.setClient(client);
      await processSnapshotQueue(
        {
          queue: 'agent-snapshot-prod',
          messages: [
            {
              id: crypto.randomUUID(),
              timestamp: new Date(),
              attempts: step === 0 ? 2 : 1,
              body: { type: 'agent-snapshot', org_id: f.orgId },
              ack,
              retry,
            },
          ],
          ackAll: vi.fn(),
          retryAll: vi.fn(),
          metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
        },
        f.env,
      );
    });
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  }
  await client.flush(1000);

  const transactions = events.filter(
    (event) => event.transaction === 'process agent-snapshot-prod',
  );
  expect(transactions.length).toBeGreaterThan(0);
  expect(transactions[0]?.contexts?.trace?.data).toMatchObject({
    'messaging.message.retry.count': 1,
  });
  expect(
    transactions.some(
      (event) => event.contexts?.trace?.data?.['trace_flow.snapshot.result'] === 'complete',
    ),
  ).toBe(true);

  const allRpcSpans = [];
  for (const tx of transactions) {
    const root = tx.contexts!.trace!;
    const rpcSpans = (tx.spans ?? []).filter((span) => span.op === 'rpc.client');
    expect(rpcSpans.length).toBeGreaterThan(0);
    expect(
      rpcSpans.every(
        (span) => span.trace_id === root.trace_id && span.parent_span_id === root.span_id,
      ),
    ).toBe(true);
    allRpcSpans.push(...rpcSpans);
  }
  const descriptions = new Set(allRpcSpans.map((span) => span.description));
  expect(descriptions).toContain('AgentDeliveryCoordinator.getStats');
  expect(descriptions).toContain('SnapshotCapacity.acquire');
  expect(descriptions).toContain('SnapshotCapacity.release');
  expect(JSON.stringify(events)).not.toMatch(/snapshot-token|read-token|tb-token/);
});
