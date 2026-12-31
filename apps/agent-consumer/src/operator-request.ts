import type { AgentDeliveryStagedReference } from '@trace-flow/types';
import { MAX_AGENT_DELIVERY_AGE_MS, agentDeliveryIdentityId, sha256Hex } from '@trace-flow/utils';
import { retainedDayBounds } from './agent-delivery-coordinator-validation';

/** Facts the operator tools accept as keys. Anything else could break a comma-joined lookup. */
export const FACT_PK_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

export function exactRecord(
  value: unknown,
  keys: string[],
  label: string,
): Record<string, unknown> {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(keys)
  )
    throw new Error(`Invalid ${label}`);
  return value as Record<string, unknown>;
}

export function validateOperatorDay(day: unknown, label: string, now: number): string {
  if (
    typeof day !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    !Number.isFinite(Date.parse(`${day}T00:00:00.000Z`)) ||
    new Date(`${day}T00:00:00.000Z`).toISOString().slice(0, 10) !== day
  )
    throw new Error(`${label} day must use YYYY-MM-DD`);
  // A request can wait until its delivery expires. A day that leaves retention first would hold up
  // every later upload, because its write plan could never be accepted.
  if (
    day < retainedDayBounds(now + MAX_AGENT_DELIVERY_AGE_MS).oldestDirtyDay ||
    day > retainedDayBounds(now).todayDirtyDay
  )
    throw new Error(`${label} day is outside the retained window or about to leave it`);
  return day;
}

export function validateOperatorReason(reason: unknown, label: string): string {
  if (typeof reason !== 'string' || reason.trim().length < 8 || reason.length > 512)
    throw new Error(`${label} requires a reason`);
  return reason;
}

/** The same request always maps to the same delivery, so a repeated call cannot run it twice. */
export async function operatorDeliveryReference(
  kind: 'agent-fact-removal-v1' | 'agent-message-repricing-v1',
  orgId: string,
  request: object,
  now: number,
): Promise<AgentDeliveryStagedReference> {
  const sha256 = await sha256Hex(JSON.stringify(request));
  const id = await agentDeliveryIdentityId([kind, orgId, sha256]);
  return {
    type: 'agent-delivery',
    version: 1,
    key: `agent-deliveries/${orgId}/${id}`,
    org_id: orgId,
    sha256,
    created_at: now,
    expires_at: now + MAX_AGENT_DELIVERY_AGE_MS,
  };
}
