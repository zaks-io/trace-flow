import * as Sentry from '@sentry/cloudflare';
import { expect, it, vi } from 'vitest';
import type { AgentConsumerEnv } from '../context';
import { processSnapshotQueue } from '../snapshot-queue';

it('records traceSnapshotRpc client spans beneath a snapshot queue transaction', async () => {
  const events: Sentry.Event[] = [];
  const client = new Sentry.CloudflareClient({
    dsn: 'https://public@example.test/1',
    integrations: [],
    stackParser: () => [],
    tracesSampleRate: 1,
    transport: () => ({
      send: async (envelope) => {
        for (const [header, payload] of envelope[1])
          if (header.type === 'transaction') events.push(payload as Sentry.Event);
        return { statusCode: 200 };
      },
      flush: async () => true,
    }),
  });
  client.init();
  const env = {
    AGENT_DELIVERY_COORDINATOR: {
      getByName: () => ({ getStats: async () => ({ erasureStarted: true }) }),
    },
  } as unknown as AgentConsumerEnv;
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
            attempts: 2,
            body: { type: 'agent-snapshot', org_id: 'org-1' },
            ack,
            retry,
          },
        ],
        ackAll: vi.fn(),
        retryAll: vi.fn(),
        metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      },
      env,
    );
  });
  await client.flush(1000);

  expect(ack).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
  const tx = events.find((event) => event.transaction === 'process agent-snapshot-prod');
  const root = tx?.contexts?.trace;
  expect(root?.data).toMatchObject({
    'trace_flow.snapshot.result': 'idle',
    'messaging.message.retry.count': 1,
  });
  expect(tx?.spans).toContainEqual(
    expect.objectContaining({
      op: 'rpc.client',
      description: 'AgentDeliveryCoordinator.getStats',
      trace_id: root?.trace_id,
      parent_span_id: root?.span_id,
      data: expect.objectContaining({
        'rpc.system': 'cloudflare-durable-objects',
        'rpc.service': 'AgentDeliveryCoordinator',
        'rpc.method': 'getStats',
      }),
    }),
  );
});
