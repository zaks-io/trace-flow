import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
  AGENT_QUEUE_FACT_CATEGORIES,
  validateAgentIngestEnvelope,
  type AgentIngestBatch,
  type AgentIngestEnvelope,
  type AgentIngestFacts,
  type AgentQueueFactCategory,
  type AgentSource,
} from '../index';

/**
 * The Rust mirror (`packages/collector-contracts`) serializes the same fixtures and asserts
 * field-equality. Here the TS side validates them through the runtime wire contract validator so
 * any serde/TS rename or schema drift fails immediately.
 */
const repoRoot = new URL('../../../../', import.meta.url);
const readFixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`fixtures/${name}`, repoRoot), 'utf8'));

describe('AgentIngestEnvelope contract fixture', () => {
  const envelope = readFixture('agent-envelope.sample.json') as AgentIngestEnvelope;

  it('passes wire validation with all five fact arrays populated and no legacy raw slots', () => {
    expect(validateAgentIngestEnvelope(envelope)).toBeNull();
    expect(envelope.facts.messages.length).toBeGreaterThan(0);
    expect(envelope.facts.tool_events.length).toBeGreaterThan(0);
    expect(envelope.facts.file_events.length).toBeGreaterThan(0);
    expect(envelope.facts.capability_snapshots.length).toBeGreaterThan(0);
    expect(envelope.facts.pull_request_links.length).toBeGreaterThan(0);
    expect(envelope).not.toHaveProperty('raw_session_bundles');
    const json = JSON.stringify(envelope);
    expect(json).not.toContain('raw_upload_requested');
    expect(json).not.toContain('raw_session_bundles');
  });
});

interface SharedIdentityVector {
  name: string;
  scenario: string;
  category: AgentQueueFactCategory;
  source: AgentSource;
  first: AgentIngestFacts;
  second: AgentIngestFacts;
}

describe('shared agent fact identity contract vectors', () => {
  it('validates every shared semantic identity vector against the wire envelope contract', () => {
    const fixture = readFixture('agent-fact-identity-vectors.json') as {
      version: number;
      batch: Omit<AgentIngestBatch, 'source'>;
      vectors: SharedIdentityVector[];
    };

    expect(fixture.version).toBe(1);
    expect(fixture.vectors.length).toBeGreaterThan(0);

    const coveredCategories = new Set<string>();
    const coveredScenarios = new Set<string>();

    for (const vector of fixture.vectors) {
      coveredCategories.add(vector.category);
      coveredScenarios.add(vector.scenario);
      expect(AGENT_QUEUE_FACT_CATEGORIES).toContain(vector.category);

      const batch: AgentIngestBatch = { ...fixture.batch, source: vector.source };
      expect(validateAgentIngestEnvelope({ batch, facts: vector.first })).toBeNull();
      expect(validateAgentIngestEnvelope({ batch, facts: vector.second })).toBeNull();
      expect(
        validateAgentIngestEnvelope({
          batch,
          facts: {
            messages: [...vector.first.messages, ...vector.second.messages],
            tool_events: [...vector.first.tool_events, ...vector.second.tool_events],
            file_events: [...vector.first.file_events, ...vector.second.file_events],
            capability_snapshots: [
              ...vector.first.capability_snapshots,
              ...vector.second.capability_snapshots,
            ],
            pull_request_links: [
              ...vector.first.pull_request_links,
              ...vector.second.pull_request_links,
            ],
          },
        }),
      ).toBeNull();
    }

    for (const category of AGENT_QUEUE_FACT_CATEGORIES) {
      expect(coveredCategories.has(category)).toBe(true);
    }
    for (const scenario of [
      'present_vendor_id_position_repeat',
      'absent_vendor_id_position_repeat',
      'correction_changed_content',
      'server_review_unit_attribution',
    ]) {
      expect(coveredScenarios.has(scenario)).toBe(true);
    }
  });
});
