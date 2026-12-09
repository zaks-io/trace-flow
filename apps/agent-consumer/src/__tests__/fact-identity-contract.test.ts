import {
  AGENT_FACT_IDENTITY_METADATA,
  type AgentIngestBatch,
  type AgentIngestFacts,
  type AgentIngestQueueFacts,
  type AgentIngestQueueMessage,
  type AgentQueueFactCategory,
  type AgentReviewUnitAttributionQueueFact,
  type AgentSource,
  type RepoSource,
} from '@trace-flow/types';
import { describe, expect, it } from 'vitest';
import fixtureData from '../../../../fixtures/agent-fact-identity-vectors.json';
import { accumulateMessage } from '../consumer';
import { priceDelivery, versionDeliveryRows } from '../delivery-rows';
import {
  CATEGORIES,
  ROW_IDENTITY_FIELDS,
  emptyAccumulator,
  factPartitionKey,
  rowIdentity,
  type Accumulator,
} from '../facts';
import { PriceCache } from '../pricing';
import { makeKv } from './harness';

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
      first_review_unit_attributions: AgentReviewUnitAttributionQueueFact[];
      second_review_unit_attributions: AgentReviewUnitAttributionQueueFact[];
      combined_review_unit_attributions: AgentReviewUnitAttributionQueueFact[];
    };
    consumer: {
      same_target_row_identity: boolean;
      same_revision_outcome: 'accept' | 'conflict';
      distinct_content_hash: boolean;
      review_unit_partition_days: string[];
    };
  };
}

const fixture = fixtureData as unknown as {
  version: number;
  batch: Omit<AgentIngestBatch, 'source'>;
  vectors: IdentityVector[];
};

const ORG_ID = 'org-identity-contract';
const ENQUEUED_AT_MS = 1_748_180_100_000;
const EXPIRES_AT_MS = ENQUEUED_AT_MS + 3_600_000;

function toQueueFacts(
  raw: AgentIngestFacts,
  identities: Record<CollectorCategory, IdentityPair[]>,
  sessionPk: string,
  repoFingerprint: string,
  repoSource: RepoSource,
  reviewUnitAttributions: AgentReviewUnitAttributionQueueFact[],
): AgentIngestQueueFacts {
  return {
    messages: raw.messages.map((fact, index) => ({
      ...fact,
      session_pk: sessionPk,
      message_pk: identities.messages[index]!.pk,
      repo_fingerprint: repoFingerprint,
      repo_source: repoSource,
    })),
    tool_events: raw.tool_events.map((fact, index) => ({
      ...fact,
      session_pk: sessionPk,
      tool_use_pk: identities.tool_events[index]!.pk,
      repo_fingerprint: repoFingerprint,
      repo_source: repoSource,
    })),
    file_events: raw.file_events.map((fact, index) => ({
      ...fact,
      session_pk: sessionPk,
      file_event_pk: identities.file_events[index]!.pk,
      repo_fingerprint: repoFingerprint,
      repo_source: repoSource,
    })),
    capability_snapshots: raw.capability_snapshots.map((fact, index) => ({
      ...fact,
      session_pk: sessionPk,
      capability_snapshot_pk: identities.capability_snapshots[index]!.pk,
      repo_fingerprint: repoFingerprint,
      repo_source: repoSource,
    })),
    pull_request_links: raw.pull_request_links.map((fact, index) => ({
      ...fact,
      session_pk: sessionPk,
      pull_request_link_pk: identities.pull_request_links[index]!.pk,
      repo_fingerprint: repoFingerprint,
      repo_source: repoSource,
    })),
    review_unit_attributions: reviewUnitAttributions,
  };
}

function buildQueueMessage(
  source: AgentSource,
  facts: AgentIngestQueueFacts,
  enqueuedAt = ENQUEUED_AT_MS,
): AgentIngestQueueMessage {
  return {
    type: 'agent',
    source,
    parser_version: fixture.batch.parser_version,
    desktop_version: fixture.batch.desktop_version,
    collector_batch_id: fixture.batch.collector_batch_id,
    tenancy: {
      org_id: ORG_ID,
      user_id: 'user-identity-contract',
      collector_id: 'collector-identity-contract',
      collector_credential_id: 'cred-identity-contract',
    },
    facts,
    enqueued_at: enqueuedAt,
  };
}

function mergeAccumulators(a: Accumulator, b: Accumulator): Accumulator {
  const merged = emptyAccumulator();
  for (const category of CATEGORIES) {
    merged[category] = [...a[category], ...b[category]];
  }
  return merged;
}

describe('shared cross-language agent fact identity contract (agent-consumer)', () => {
  it('derives ROW_IDENTITY_FIELDS from shared @trace-flow/types identity metadata', () => {
    for (const category of CATEGORIES) {
      expect(ROW_IDENTITY_FIELDS[category]).toEqual([
        'OrgId',
        'session_pk',
        AGENT_FACT_IDENTITY_METADATA[category].identityField,
      ]);
    }
  });

  for (const vector of fixture.vectors) {
    it(`verifies row identity grouping, versioning, and attribution rows for ${vector.name}`, async () => {
      const { expected } = vector;
      const { kv } = makeKv({});

      const firstQueueFacts = toQueueFacts(
        vector.first,
        expected.collector.first_identities,
        expected.session_pk,
        expected.repo_fingerprint,
        expected.repo_source,
        expected.ingest.first_review_unit_attributions,
      );
      const secondQueueFacts = toQueueFacts(
        vector.second,
        expected.collector.second_identities,
        expected.session_pk,
        expected.repo_fingerprint,
        expected.repo_source,
        expected.ingest.second_review_unit_attributions,
      );

      // 1. Price and version revision 1 and revision 2 independently.
      const rev1 = await priceDelivery(
        buildQueueMessage(vector.source, firstQueueFacts, ENQUEUED_AT_MS),
        1,
        EXPIRES_AT_MS,
        kv,
      );
      const rev2 = await priceDelivery(
        buildQueueMessage(vector.source, secondQueueFacts, ENQUEUED_AT_MS),
        2,
        EXPIRES_AT_MS,
        kv,
      );

      // Every collector row in both revisions carries the exact OrgId + session_pk + *_pk identity.
      for (const [delivery, expectedIds] of [
        [rev1, expected.collector.first_identities],
        [rev2, expected.collector.second_identities],
      ] as const) {
        for (const category of COLLECTOR_CATEGORIES) {
          const rows = delivery.rows[category];
          expect(rows.map((row) => rowIdentity(row, ROW_IDENTITY_FIELDS[category]))).toEqual(
            expectedIds[category].map(
              (pair) => `${ORG_ID}\x1f${expected.session_pk}\x1f${pair.pk}`,
            ),
          );
        }
      }

      // 2. Compare target category row identity and cross-revision ContentHash grouping.
      const firstTarget = rev1.rows[vector.category][0] as Record<string, unknown>;
      const secondTarget = rev2.rows[vector.category][0] as Record<string, unknown>;
      expect(firstTarget).toBeDefined();
      expect(secondTarget).toBeDefined();

      const firstRowId = rowIdentity(firstTarget, ROW_IDENTITY_FIELDS[vector.category]);
      const secondRowId = rowIdentity(secondTarget, ROW_IDENTITY_FIELDS[vector.category]);
      expect(firstRowId === secondRowId).toBe(expected.consumer.same_target_row_identity);

      // Compare ContentHash with DeliverySequence equalized (revisions 1 and 2 have distinct sequence numbers).
      const rev1AtSeq10 = await versionDeliveryRows(rev1.rows, {
        orgId: ORG_ID,
        revision: 10,
        expiresAt: EXPIRES_AT_MS,
      });
      const rev2AtSeq10 = await versionDeliveryRows(rev2.rows, {
        orgId: ORG_ID,
        revision: 10,
        expiresAt: EXPIRES_AT_MS,
      });
      const hash1 = (rev1AtSeq10.rows[vector.category][0] as Record<string, unknown>).ContentHash;
      const hash2 = (rev2AtSeq10.rows[vector.category][0] as Record<string, unknown>).ContentHash;
      expect(hash1 !== hash2).toBe(expected.consumer.distinct_content_hash);

      // 3. Same-revision un-normalized merge check: duplicates collapse, conflicting payloads reject.
      const rawRev1 = emptyAccumulator();
      const rawRev2 = emptyAccumulator();
      await accumulateMessage(
        buildQueueMessage(vector.source, firstQueueFacts, ENQUEUED_AT_MS),
        rawRev1,
        new PriceCache(kv),
      );
      await accumulateMessage(
        buildQueueMessage(vector.source, secondQueueFacts, ENQUEUED_AT_MS),
        rawRev2,
        new PriceCache(kv),
      );
      const mergedSameRevision = mergeAccumulators(rawRev1, rawRev2);

      if (expected.consumer.same_revision_outcome === 'conflict') {
        await expect(
          versionDeliveryRows(mergedSameRevision, {
            orgId: ORG_ID,
            revision: 3,
            expiresAt: EXPIRES_AT_MS,
          }),
        ).rejects.toThrow(/Conflicting .* identities in one delivery/);
      } else {
        const versioned = await versionDeliveryRows(mergedSameRevision, {
          orgId: ORG_ID,
          revision: 3,
          expiresAt: EXPIRES_AT_MS,
        });
        const targetRowIds = versioned.rows[vector.category].map((row) =>
          rowIdentity(row, ROW_IDENTITY_FIELDS[vector.category]),
        );
        expect(targetRowIds).toEqual(
          expected.consumer.same_target_row_identity ? [firstRowId] : [firstRowId, secondRowId],
        );
        for (const category of CATEGORIES) {
          const actualIds = versioned.rows[category].map((row) =>
            rowIdentity(row, ROW_IDENTITY_FIELDS[category]),
          );
          const expectedIds = [
            ...new Set(
              mergedSameRevision[category].map((row) =>
                rowIdentity(row, ROW_IDENTITY_FIELDS[category]),
              ),
            ),
          ];
          expect(actualIds).toEqual(expectedIds);
        }
      }

      // 4. Server-derived review-unit attribution rows: identity grouping and DecidedAt partitioning.
      const rev1Ruas = rev1.rows.review_unit_attributions as Record<string, unknown>[];
      expect(rev1Ruas).toHaveLength(expected.ingest.first_review_unit_attributions.length);
      expect(
        rev1Ruas.map((row) => rowIdentity(row, ROW_IDENTITY_FIELDS.review_unit_attributions)),
      ).toEqual(
        expected.ingest.first_review_unit_attributions.map(
          (edge) => `${ORG_ID}\x1f${expected.session_pk}\x1f${edge.review_unit_attribution_pk}`,
        ),
      );
      expect(rev1Ruas.map((row) => factPartitionKey('review_unit_attributions', row))).toEqual(
        expected.consumer.review_unit_partition_days,
      );

      if (expected.ingest.combined_review_unit_attributions.length > 0) {
        const combinedRuaMessage = buildQueueMessage(vector.source, {
          messages: [],
          tool_events: [],
          file_events: [],
          capability_snapshots: [],
          pull_request_links: [],
          review_unit_attributions: expected.ingest.combined_review_unit_attributions,
        });
        const combinedDelivery = await priceDelivery(combinedRuaMessage, 4, EXPIRES_AT_MS, kv);
        const combinedRows = combinedDelivery.rows.review_unit_attributions as Record<
          string,
          unknown
        >[];
        expect(combinedRows).toHaveLength(expected.ingest.combined_review_unit_attributions.length);
        for (let i = 0; i < combinedRows.length; i++) {
          const expectedEdge = expected.ingest.combined_review_unit_attributions[i]!;
          expect(combinedRows[i]).toMatchObject({
            OrgId: ORG_ID,
            session_pk: expectedEdge.session_pk,
            review_unit_attribution_pk: expectedEdge.review_unit_attribution_pk,
            status: expectedEdge.status,
            ambiguity_reason: expectedEdge.ambiguity_reason,
            review_unit_key: expectedEdge.review_unit_key,
            evidence_pull_request_link_pk: expectedEdge.evidence_pull_request_link_pk,
          });
          expect(rowIdentity(combinedRows[i], ROW_IDENTITY_FIELDS.review_unit_attributions)).toBe(
            `${ORG_ID}\x1f${expectedEdge.session_pk}\x1f${expectedEdge.review_unit_attribution_pk}`,
          );
        }
      }
    });
  }
});
