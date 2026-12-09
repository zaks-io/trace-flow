import type { AgentIngestQueueFacts } from './agent-ingest';

/** Canonical queue fact categories across ingest and consumer Workers. */
export type AgentQueueFactCategory = keyof AgentIngestQueueFacts;

/**
 * Positional field that only feeds a row's natural key when `sourceId` is `null`
 * (see `apps/agent-ingest/src/ids.ts`). Once `sourceId` is present, position does not affect the
 * natural key; only Agent Ingest excludes `field` when comparing same-envelope duplicates
 * (`apps/agent-ingest/src/fact-identity-conflicts.ts`), whereas Agent Consumer hashes the full
 * versioned row and rejects same-revision rows that differ by position.
 */
export interface AgentFactIdentityPositionRule {
  readonly field: string;
  readonly sourceId: string;
}

/**
 * Per-category natural identity metadata shared by `apps/agent-ingest` and `apps/agent-consumer`.
 * Tinybird table/column wiring (`OrgId`, datasource names, partition timestamp columns) stays in
 * the consumer Worker.
 */
export interface AgentFactIdentityMetadata {
  readonly identityField: string;
  readonly position?: AgentFactIdentityPositionRule;
}

/** Canonical queue fact categories in delivery insert order. */
export const AGENT_QUEUE_FACT_CATEGORIES = [
  'messages',
  'tool_events',
  'file_events',
  'capability_snapshots',
  'pull_request_links',
  'review_unit_attributions',
] as const satisfies readonly AgentQueueFactCategory[];

export const AGENT_FACT_IDENTITY_METADATA = {
  messages: {
    identityField: 'message_pk',
    position: { field: 'turn_index', sourceId: 'vendor_message_id' },
  },
  tool_events: {
    identityField: 'tool_use_pk',
    position: { field: 'source_block_index', sourceId: 'tool_use_id' },
  },
  file_events: {
    identityField: 'file_event_pk',
  },
  capability_snapshots: {
    identityField: 'capability_snapshot_pk',
    position: { field: 'stable_turn_index', sourceId: 'source_snapshot_id' },
  },
  pull_request_links: {
    identityField: 'pull_request_link_pk',
    position: { field: 'stable_turn_index', sourceId: 'source_event_id' },
  },
  review_unit_attributions: {
    identityField: 'review_unit_attribution_pk',
  },
} as const satisfies Record<AgentQueueFactCategory, AgentFactIdentityMetadata>;
