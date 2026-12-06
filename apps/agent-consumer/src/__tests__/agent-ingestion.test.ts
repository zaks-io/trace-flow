import { env } from 'cloudflare:workers';
import type { AgentDeliveryReference } from '@trace-flow/types';
import { queueMessage } from './factories';
import { createExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { MAX_ACTIVE_AGENT_DELIVERIES } from '../agent-delivery-coordinator-contract';
import type { AgentConsumerEnv } from '../context';
import { AgentIngestion } from '../index';

const OPEN_STATS = {
  gatePhase: 'open',
  activeDeliveries: 0,
  erasureStarted: false,
} as const;

function service(stats: {
  gatePhase: 'open' | 'draining' | 'snapshot';
  activeDeliveries: number;
  erasureStarted: boolean;
}) {
  const getStats = vi.fn(async () => stats);
  const getByName = vi.fn(() => ({ getStats }));
  const entrypoint = new AgentIngestion(createExecutionContext(), {
    AGENT_DELIVERY_COORDINATOR: { getByName },
  } as unknown as AgentConsumerEnv);
  return { entrypoint, getByName };
}

describe('AgentIngestion delivery admission', () => {
  it.each([
    { stats: OPEN_STATS, accepted: true },
    { stats: { ...OPEN_STATS, erasureStarted: true }, accepted: false },
    { stats: { ...OPEN_STATS, gatePhase: 'draining' as const }, accepted: false },
    {
      stats: { ...OPEN_STATS, activeDeliveries: MAX_ACTIVE_AGENT_DELIVERIES },
      accepted: false,
    },
  ])('returns $accepted for $stats', async ({ stats, accepted }) => {
    const { entrypoint, getByName } = service(stats);

    await expect(entrypoint.canAcceptDeliveries('org-1')).resolves.toBe(accepted);
    expect(getByName).toHaveBeenCalledWith('org:org-1');
  });

  it('rejects invalid organization identifiers before coordinator access', async () => {
    const { entrypoint, getByName } = service(OPEN_STATS);

    await expect(entrypoint.canAcceptDeliveries('org:1')).rejects.toThrow('agent shardId');
    expect(getByName).not.toHaveBeenCalled();
  });
});

it('refuses delivery acceptance when the encryption key ID is missing', async () => {
  const entrypoint = new AgentIngestion(createExecutionContext(), {
    ...env,
    BODY_ENCRYPTION_KEY_ID: '',
  });
  await expect(entrypoint.acceptDeliveries([queueMessage()])).rejects.toThrow(
    'encryption key ID is required',
  );
});

it('reuses the registered revision and original ciphertext after a lost publication response', async () => {
  const batches: AgentDeliveryReference[][] = [];
  const entrypoint = new AgentIngestion(createExecutionContext(), {
    ...env,
    AGENT_QUEUE: {
      sendBatch: async (items: { body: AgentDeliveryReference }[]) => {
        batches.push(items.map(({ body }) => body));
        if (batches.length === 1) throw new Error('reply lost');
      },
    },
  } as unknown as AgentConsumerEnv);
  const message = queueMessage();
  message.tenancy.org_id = `retry-${crypto.randomUUID()}`;
  await expect(entrypoint.acceptDeliveries([message])).rejects.toThrow('reply lost');
  const reference = batches[0]![0]!;
  const stored = await env.AGENT_DELIVERIES.get(reference.key);
  const original = await stored!.text();
  await expect(entrypoint.acceptDeliveries([message])).resolves.toBe(true);
  expect(batches[1]).toEqual(batches[0]);
  expect(reference.delivery_revision).toBeGreaterThan(0);
  expect(await (await env.AGENT_DELIVERIES.get(reference.key))!.text()).toBe(original);
});
