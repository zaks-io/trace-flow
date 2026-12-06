import type { Queue, R2Bucket } from '@cloudflare/workers-types';
import {
  AGENT_DELIVERY_GROUP_SIZE,
  validateAgentIngestQueueMessage,
  type AgentDeliveryReference,
  type AgentDeliveryStagedReference,
  type AgentIngestQueueMessage,
} from '@trace-flow/types';
import { agentDeliveryRetryKey } from './agent-delivery-identity';
import { stageAgentDelivery, validateAgentDeliveryStagedReference } from './agent-delivery';
import { MAX_AGENT_ANALYTICS_DAY_BUCKETS } from './agent-retention';

export interface AgentDeliveryReceipts {
  canAcceptDeliveries(orgId: string): Promise<boolean>;
  getDeliveryReceipt(key: string, orgId: string): Promise<AgentDeliveryStagedReference | null>;
  registerDelivery(reference: AgentDeliveryStagedReference, days: string[]): Promise<number | null>;
}

interface AcceptanceStorage {
  AGENT_DELIVERIES: R2Bucket;
  AGENT_QUEUE: Queue<AgentDeliveryReference>;
  BODY_ENCRYPTION_ROOT_KEY: string;
  BODY_ENCRYPTION_KEY_ID: string;
}

/** Consumer-owned handoff. A lost reply can repeat any group without extending its retention. */
export async function acceptAgentDeliveryGroup(
  env: AcceptanceStorage,
  receipts: AgentDeliveryReceipts,
  messages: AgentIngestQueueMessage[],
  now = Date.now(),
): Promise<boolean> {
  if (!env.BODY_ENCRYPTION_KEY_ID?.trim())
    throw new Error('Agent delivery encryption key ID is required');
  if (
    !Array.isArray(messages) ||
    messages.length === 0 ||
    messages.length > AGENT_DELIVERY_GROUP_SIZE
  ) {
    throw new Error('Invalid delivery group size');
  }
  for (const message of messages) {
    if (
      validateAgentIngestQueueMessage(message) ||
      message.tenancy.org_id !== messages[0]!.tenancy.org_id
    ) {
      throw new Error('Invalid or mixed-tenant delivery group');
    }
  }
  if (!(await receipts.canAcceptDeliveries(messages[0]!.tenancy.org_id))) return false;
  const days = messages.map(deliveryDays);
  const staged = await settleGroup(
    messages.map(async (message) => {
      const key = await agentDeliveryRetryKey(message);
      const orgId = message.tenancy.org_id;
      const receipt = await reusableReceipt(receipts, key, orgId, now);
      if (receipt) return receipt;
      const reference = await stageAgentDelivery({
        storage: env.AGENT_DELIVERIES,
        message,
        encryption: {
          rootKeyBase64: env.BODY_ENCRYPTION_ROOT_KEY,
          keyId: env.BODY_ENCRYPTION_KEY_ID,
        },
        now,
        retryIdentity: true,
      });
      // Completion can delete the original bytes between lookup and conditional staging.
      const registered = await reusableReceipt(receipts, key, orgId, now);
      if (
        registered &&
        (registered.sha256 !== reference.sha256 ||
          registered.created_at !== reference.created_at ||
          registered.expires_at !== reference.expires_at)
      ) {
        await env.AGENT_DELIVERIES.delete(key);
      }
      return registered ?? reference;
    }),
  );
  const revisions = await settleGroup(
    staged.map((reference, i) => receipts.registerDelivery(reference, days[i]!)),
  );
  if (
    revisions.some(
      (revision) => revision !== null && (!Number.isSafeInteger(revision) || revision <= 0),
    )
  )
    throw new Error('Invalid delivery revision');
  if (revisions.includes(null)) return false;
  // Ten validated short references fit in one Queue batch. All registrations precede publication.
  await env.AGENT_QUEUE.sendBatch(
    staged.map((reference, i) => ({ body: { ...reference, delivery_revision: revisions[i]! } })),
  );
  return true;
}

async function reusableReceipt(
  receipts: AgentDeliveryReceipts,
  key: string,
  orgId: string,
  now: number,
) {
  const receipt = await receipts.getDeliveryReceipt(key, orgId);
  if (
    receipt &&
    (validateAgentDeliveryStagedReference(receipt) ||
      receipt.key !== key ||
      receipt.org_id !== orgId ||
      receipt.expires_at <= now)
  )
    throw new Error('Invalid delivery receipt');
  return receipt;
}

// Wait for sibling writes before responding to a failed group so retries see their durable results.
async function settleGroup<T>(work: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(work);
  return results.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

function deliveryDays(message: AgentIngestQueueMessage): string[] {
  const timestamps = [
    ...message.facts.messages.map((fact) => fact.event_at),
    ...message.facts.tool_events.map((fact) => fact.event_at),
    ...message.facts.file_events.map((fact) => fact.event_at),
    ...message.facts.capability_snapshots.map((fact) => fact.event_at),
    ...message.facts.pull_request_links.map((fact) => fact.event_at),
    ...(message.facts.review_unit_attributions ?? []).map((fact) => fact.decided_at),
  ];
  const days = [
    ...new Set(timestamps.map((timestamp) => new Date(timestamp).toISOString().slice(0, 10))),
  ].sort();
  if (days.length === 0 || days.length > MAX_AGENT_ANALYTICS_DAY_BUCKETS) {
    throw new Error('Agent delivery has an invalid retention-day set');
  }
  return days;
}
