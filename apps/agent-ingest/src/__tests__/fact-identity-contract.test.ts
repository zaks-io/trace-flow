import {
  AGENT_FACT_IDENTITY_METADATA,
  AGENT_QUEUE_FACT_CATEGORIES,
  type AgentIngestFacts,
  type AgentQueueFactCategory,
  type AgentReviewUnitAttributionQueueFact,
  type AgentSource,
  type RepoSource,
} from '@trace-flow/types';
import { describe, expect, it } from 'vitest';
import fixtureData from '../../../../fixtures/agent-fact-identity-vectors.json';
import {
  AgentFactIdentityConflictError,
  normalizeAgentFactIdentities,
} from '../fact-identity-conflicts';
import { assembleQueueFacts } from '../ids';

interface IdentityPair {
  fact_identity: string;
  pk: string;
}

type CollectorCategory = Exclude<AgentQueueFactCategory, 'review_unit_attributions'>;

const COLLECTOR_CATEGORIES: readonly CollectorCategory[] = [
  'messages',
  'tool_events',
  'file_events',
  'capability_snapshots',
  'pull_request_links',
];

interface IdentityVector {
  name: string;
  scenario: string;
  category: AgentQueueFactCategory;
  source: AgentSource;
  first: AgentIngestFacts;
  second: AgentIngestFacts;
  expected: {
    session_pk: string;
    repo_fingerprint: string;
    repo_source: RepoSource;
    collector: {
      first_identities: Record<CollectorCategory, IdentityPair[]>;
      second_identities: Record<CollectorCategory, IdentityPair[]>;
    };
    ingest: {
      same_envelope:
        | {
            outcome: 'accept';
            normalized_counts: Record<AgentQueueFactCategory, number>;
            winning_positions?: number[];
            check_reverse_order: boolean;
          }
        | {
            outcome: 'conflict';
            conflict_category: AgentQueueFactCategory;
            vendor_session_ids: string[];
            conflict_pks: string[];
          };
      first_review_unit_attributions: AgentReviewUnitAttributionQueueFact[];
      second_review_unit_attributions: AgentReviewUnitAttributionQueueFact[];
      combined_review_unit_attributions: AgentReviewUnitAttributionQueueFact[];
    };
  };
}

const fixture = fixtureData as unknown as { version: number; vectors: IdentityVector[] };

function combineFacts(a: AgentIngestFacts, b: AgentIngestFacts): AgentIngestFacts {
  return {
    messages: [...a.messages, ...b.messages],
    tool_events: [...a.tool_events, ...b.tool_events],
    file_events: [...a.file_events, ...b.file_events],
    capability_snapshots: [...a.capability_snapshots, ...b.capability_snapshots],
    pull_request_links: [...a.pull_request_links, ...b.pull_request_links],
  };
}

function positionsFor(
  category: AgentQueueFactCategory,
  facts: ReturnType<typeof normalizeAgentFactIdentities>,
): number[] | undefined {
  switch (category) {
    case 'messages':
      return facts.messages.map((m) => m.turn_index);
    case 'tool_events':
      return facts.tool_events.map((t) => t.source_block_index);
    case 'file_events':
      return facts.file_events.map((f) => f.source_block_index);
    case 'capability_snapshots':
      return facts.capability_snapshots.map((c) => c.stable_turn_index);
    case 'pull_request_links':
      return facts.pull_request_links.map((p) => p.stable_turn_index);
    case 'review_unit_attributions':
      return undefined;
  }
}

describe('shared cross-language agent fact identity contract (agent-ingest)', () => {
  it('loads the version-1 shared semantic vector corpus', () => {
    expect(fixture.version).toBe(1);
    expect(fixture.vectors.length).toBeGreaterThan(0);
  });

  for (const vector of fixture.vectors) {
    it(`verifies generated identities, conflicts, and review-unit attribution for ${vector.name}`, async () => {
      const { expected } = vector;

      // 1. Assemble and normalize each unit/revision independently.
      const firstAssembled = await assembleQueueFacts(vector.first, vector.source);
      const secondAssembled = await assembleQueueFacts(vector.second, vector.source);

      expect(firstAssembled.sessionPks).toEqual([expected.session_pk]);
      expect(secondAssembled.sessionPks).toEqual([expected.session_pk]);

      for (const [assembled, expectedIds] of [
        [firstAssembled.queueFacts, expected.collector.first_identities],
        [secondAssembled.queueFacts, expected.collector.second_identities],
      ] as const) {
        for (const category of COLLECTOR_CATEGORIES) {
          const pkField = AGENT_FACT_IDENTITY_METADATA[category].identityField;
          const rows = assembled[category] as unknown as Record<string, unknown>[];
          expect(rows.map((row) => row[pkField])).toEqual(expectedIds[category].map((e) => e.pk));
          for (const row of rows) {
            expect(row.session_pk).toBe(expected.session_pk);
            expect(row.repo_fingerprint).toBe(expected.repo_fingerprint);
            expect(row.repo_source).toBe(expected.repo_source);
          }
        }
      }

      const firstNormalized = normalizeAgentFactIdentities(firstAssembled.queueFacts);
      const secondNormalized = normalizeAgentFactIdentities(secondAssembled.queueFacts);

      // Server-derived review-unit attributions per revision.
      expect(firstNormalized.review_unit_attributions).toEqual(
        expected.ingest.first_review_unit_attributions,
      );
      expect(secondNormalized.review_unit_attributions).toEqual(
        expected.ingest.second_review_unit_attributions,
      );

      // 2. Combined same-envelope identity normalization & conflict behavior.
      const combinedAssembled = await assembleQueueFacts(
        combineFacts(vector.first, vector.second),
        vector.source,
      );
      const sameEnvelope = expected.ingest.same_envelope;

      if (sameEnvelope.outcome === 'accept') {
        const normalized = normalizeAgentFactIdentities(combinedAssembled.queueFacts);
        const counts = Object.fromEntries(
          AGENT_QUEUE_FACT_CATEGORIES.map((category) => [
            category,
            (normalized[category] ?? []).length,
          ]),
        );
        expect(counts).toEqual(sameEnvelope.normalized_counts);
        if (sameEnvelope.winning_positions) {
          expect(positionsFor(vector.category, normalized)).toEqual(sameEnvelope.winning_positions);
        }
        expect(normalized.review_unit_attributions).toEqual(
          expected.ingest.combined_review_unit_attributions,
        );

        if (sameEnvelope.check_reverse_order) {
          const reversedAssembled = await assembleQueueFacts(
            combineFacts(vector.second, vector.first),
            vector.source,
          );
          const reversedNormalized = normalizeAgentFactIdentities(reversedAssembled.queueFacts);
          if (sameEnvelope.winning_positions) {
            expect(positionsFor(vector.category, reversedNormalized)).toEqual(
              sameEnvelope.winning_positions,
            );
          }
          expect(reversedNormalized.review_unit_attributions).toEqual(
            expected.ingest.combined_review_unit_attributions,
          );
        }
      } else {
        let caught: unknown;
        try {
          normalizeAgentFactIdentities(combinedAssembled.queueFacts);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(AgentFactIdentityConflictError);
        const conflict = caught as AgentFactIdentityConflictError;
        expect(conflict.category).toBe(sameEnvelope.conflict_category);
        expect(conflict.vendorSessionIds).toEqual(sameEnvelope.vendor_session_ids);
        expect(conflict.conflicts.map((entry) => entry.identityPk)).toEqual(
          sameEnvelope.conflict_pks,
        );
      }
    });
  }
});
