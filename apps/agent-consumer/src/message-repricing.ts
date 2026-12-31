import { AGENT_SOURCES } from '@trace-flow/types';
import type { AgentDeliveryStagedReference, AgentSource } from '@trace-flow/types';
import { parseModelPricing, type ModelPricing } from '@trace-flow/pricing';
import { fetchPipe } from '@trace-flow/tinybird-client/read';
import { MAX_PRICED_DELIVERY_BYTES, versionDeliveryRows, type DeliveryRows } from './delivery-rows';
import { emptyAccumulator, factPartitionKey } from './facts';
import {
  FACT_PK_PATTERN,
  exactRecord,
  operatorDeliveryReference,
  validateOperatorDay,
  validateOperatorReason,
} from './operator-request';
import { TOKEN_FIELDS, messageCostUsd, type MessageTokens } from './pricing';
import { toClickhouseDateTime64 } from './rows';

/** The last message of a page, which the next page starts after. */
export interface MessageCursor {
  sessionPk: string;
  messagePk: string;
}

/**
 * An operator's request to price one page of messages that were stored without a cost. The rates are
 * explicit, because the price when the message was sent can differ from today's catalog.
 */
export interface MessageRepricing {
  day: string;
  source: AgentSource;
  model: string;
  pricing: ModelPricing;
  after: MessageCursor | null;
  reason: string;
}

export interface MessageRepricingTotals {
  messages: number;
  costUsd: number;
  /** Where the next page starts, or null when this is the last one. */
  next: MessageCursor | null;
}

interface MessageRepricingEnv {
  TINYBIRD_HOST: string;
  TINYBIRD_AGENT_DELIVERY_READ_TOKEN: string;
}

type Row = Record<string, unknown>;

/** The LIMIT of agent_unpriced_message_rows. */
export const MESSAGES_PER_REPRICING = 200;

export function validateMessageRepricing(value: unknown, now: number): MessageRepricing {
  const input = exactRecord(
    value,
    ['after', 'day', 'model', 'pricing', 'reason', 'source'],
    'message repricing',
  );
  if (!AGENT_SOURCES.includes(input.source as AgentSource))
    throw new Error('Message repricing requires a coding-agent source');
  if (typeof input.model !== 'string' || input.model.trim() === '' || input.model.length > 256)
    throw new Error('Message repricing requires a model');
  let after: MessageCursor | null = null;
  if (input.after !== null) {
    const { sessionPk, messagePk } = exactRecord(
      input.after,
      ['messagePk', 'sessionPk'],
      'message cursor',
    );
    if (
      typeof sessionPk !== 'string' ||
      !FACT_PK_PATTERN.test(sessionPk) ||
      typeof messagePk !== 'string' ||
      !FACT_PK_PATTERN.test(messagePk)
    )
      throw new Error('Invalid message cursor');
    after = { sessionPk, messagePk };
  }
  // A fixed key order, because the request's identity is a hash of it.
  return {
    day: validateOperatorDay(input.day, 'Message repricing', now),
    source: input.source as AgentSource,
    model: input.model,
    pricing: parseModelPricing(input.pricing),
    after,
    reason: validateOperatorReason(input.reason, 'Message repricing'),
  };
}

export function messageRepricingReference(
  orgId: string,
  repricing: MessageRepricing,
  now: number,
): Promise<AgentDeliveryStagedReference> {
  return operatorDeliveryReference('agent-message-repricing-v1', orgId, repricing, now);
}

/** Reads the page's live rows and gives each its cost. Every other column stays as stored. */
export async function priceUnpricedMessages(
  env: MessageRepricingEnv,
  orgId: string,
  repricing: MessageRepricing,
): Promise<{ rows: Row[]; totals: MessageRepricingTotals }> {
  const { day, source, model, pricing, after } = repricing;
  const stored = await fetchPipe<Row>({
    baseUrl: env.TINYBIRD_HOST,
    token: env.TINYBIRD_AGENT_DELIVERY_READ_TOKEN,
    pipe: 'agent_unpriced_message_rows',
    method: 'POST',
    params: {
      org_id: orgId,
      day,
      source,
      model,
      after_session_pk: after?.sessionPk ?? '',
      after_message_pk: after?.messagePk ?? '',
    },
    requireData: true,
    schema: { parse: (value) => value as Row },
  });
  if (stored.length > MESSAGES_PER_REPRICING) throw new Error('Unpriced message page is too long');
  const seen = new Set<string>();
  const rows = stored.map((row) => {
    const key = messageKey(row);
    if (
      seen.has(key) ||
      row.OrgId !== orgId ||
      row.source !== source ||
      row.model !== model ||
      row.role !== 'assistant' ||
      row.IsDeleted !== 0 ||
      row.cost_usd !== null ||
      row.token_coverage === 'missing' ||
      factPartitionKey('messages', row) !== day ||
      TOKEN_FIELDS.some((field) => !Number.isSafeInteger(row[field]) || Number(row[field]) < 0)
    )
      throw new Error('Unexpected unpriced message lookup response');
    seen.add(key);
    return { ...row, cost_usd: messageCostUsd(row as unknown as MessageTokens, pricing) };
  });
  const last = stored.length === MESSAGES_PER_REPRICING ? stored.at(-1)! : null;
  return {
    rows,
    totals: {
      messages: rows.length,
      // Each cost is a whole number of microdollars, so round away the error of adding fractions.
      costUsd: Number(rows.reduce((sum, { cost_usd }) => sum + cost_usd, 0).toFixed(6)),
      next: last && {
        sessionPk: String(last.session_pk),
        messagePk: String(last.message_pk),
      },
    },
  };
}

/** Why these rows cannot go in one delivery, or null. Leaves room for the envelope fields. */
export function repricingSizeRefusal(rows: Row[]): string | null {
  const bytes = new TextEncoder().encode(JSON.stringify(rows)).byteLength;
  return bytes > MAX_PRICED_DELIVERY_BYTES * 0.9 ? 'the rows are too large for one delivery' : null;
}

export const messageKey = (row: Row) => `${String(row.session_pk)}\x1f${String(row.message_pk)}`;

/** The same rows with a cost and a new revision. An empty list is a delivery that writes nothing. */
export function messageRepricingDelivery(
  messages: Row[],
  contract: { orgId: string; revision: number; expiresAt: number; createdAt: number },
): Promise<DeliveryRows> {
  const { createdAt, ...delivery } = contract;
  const rows = emptyAccumulator();
  rows.messages = messages.map((row) => {
    if (Number(row.DeliverySequence) >= delivery.revision)
      throw new Error('Unpriced message already has this or a later delivery revision');
    return { ...row, IngestedAt: toClickhouseDateTime64(createdAt) };
  });
  return versionDeliveryRows(rows, delivery);
}
