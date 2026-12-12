// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. Trace Flow owns the contract, IDs, pricing, redaction, and storage around
// this code.

//! Cross-language semantic contract tests running `fixtures/agent-fact-identity-vectors.json`
//! through Rust Collector identity derivation, pre-send dedupe, cross-unit conflict detection, and
//! SQLite checkpoint filtering.

use std::fs;
use std::path::PathBuf;

use collector_contracts::{AgentIngestFacts, AgentSource};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::cursor::{
    capability_snapshot_cursor, file_event_cursor, message_cursor, pull_request_link_cursor,
    tool_event_cursor, CursorStore, FactCursor,
};
use crate::fact_dedupe::EnvelopeIdentities;

#[derive(Deserialize)]
struct IdentityFixture {
    version: u64,
    vectors: Vec<IdentityVector>,
}

#[derive(Deserialize)]
struct IdentityVector {
    name: String,
    category: String,
    source: AgentSource,
    first: AgentIngestFacts,
    second: AgentIngestFacts,
    expected: ExpectedOutcome,
}

#[derive(Deserialize)]
struct ExpectedOutcome {
    collector: ExpectedCollector,
}

#[derive(Deserialize)]
struct ExpectedCollector {
    first_identities: ExpectedCategoryIdentities,
    second_identities: ExpectedCategoryIdentities,
    same_target_identity: Option<bool>,
    same_envelope_dedupe: ExpectedDedupe,
    cross_unit_conflict: bool,
    after_checkpoint_unsent_counts: CategoryCounts,
}

#[derive(Deserialize)]
struct ExpectedCategoryIdentities {
    messages: Vec<ExpectedIdentityPair>,
    tool_events: Vec<ExpectedIdentityPair>,
    file_events: Vec<ExpectedIdentityPair>,
    capability_snapshots: Vec<ExpectedIdentityPair>,
    pull_request_links: Vec<ExpectedIdentityPair>,
}

#[derive(Deserialize)]
struct ExpectedIdentityPair {
    fact_identity: String,
    pk: String,
}

#[derive(Deserialize)]
struct ExpectedDedupe {
    kept_counts: CategoryCounts,
    committed_cursors: usize,
}

#[derive(Debug, PartialEq, Eq, Deserialize)]
struct CategoryCounts {
    messages: usize,
    tool_events: usize,
    file_events: usize,
    capability_snapshots: usize,
    pull_request_links: usize,
}

fn load_fixture() -> IdentityFixture {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("fixtures/agent-fact-identity-vectors.json");
    let raw = fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()));
    serde_json::from_str(&raw).unwrap_or_else(|e| panic!("parse {}: {e}", path.display()))
}

/// Reads the cursor's UTF-8 byte lengths, then prefixes each part with the UTF-16 code
/// unit count used by `apps/agent-ingest/src/ids.ts`. The separator can appear inside a part.
fn server_pk_from_cursor(mut remaining: &str) -> String {
    let mut server_parts = Vec::new();
    loop {
        let (byte_len, value_and_rest) = remaining.split_once(':').expect("cursor length prefix");
        let byte_len = byte_len.parse().expect("cursor byte length");
        let (value, rest) = value_and_rest
            .split_at_checked(byte_len)
            .expect("cursor part must end at a UTF-8 boundary");
        server_parts.push(format!("{}:{value}", value.encode_utf16().count()));
        if rest.is_empty() {
            break;
        }
        remaining = rest.strip_prefix('|').expect("cursor part separator");
    }
    let digest = Sha256::digest(server_parts.join("|").as_bytes());
    let mut hex = String::with_capacity(32);
    for byte in &digest[..16] {
        hex.push_str(&format!("{byte:02x}"));
    }
    let variant = (u8::from_str_radix(&hex[16..17], 16).unwrap() & 0x3) | 0x8;
    let u = format!(
        "{}8{}{:x}{}",
        &hex[0..12],
        &hex[13..16],
        variant,
        &hex[17..32]
    );
    format!(
        "{}-{}-{}-{}-{}",
        &u[0..8],
        &u[8..12],
        &u[12..16],
        &u[16..20],
        &u[20..32]
    )
}

fn all_cursors(source: AgentSource, facts: &AgentIngestFacts) -> Vec<FactCursor> {
    let mut out = Vec::new();
    for m in &facts.messages {
        out.push(message_cursor(source, m).expect("message cursor"));
    }
    for t in &facts.tool_events {
        out.push(tool_event_cursor(source, t).expect("tool cursor"));
    }
    for f in &facts.file_events {
        out.push(file_event_cursor(source, f).expect("file cursor"));
    }
    for c in &facts.capability_snapshots {
        out.push(capability_snapshot_cursor(source, c).expect("capability cursor"));
    }
    for p in &facts.pull_request_links {
        out.push(pull_request_link_cursor(source, p).expect("pr link cursor"));
    }
    out
}

fn counts_of(facts: &AgentIngestFacts) -> CategoryCounts {
    CategoryCounts {
        messages: facts.messages.len(),
        tool_events: facts.tool_events.len(),
        file_events: facts.file_events.len(),
        capability_snapshots: facts.capability_snapshots.len(),
        pull_request_links: facts.pull_request_links.len(),
    }
}

fn combine_facts(a: &AgentIngestFacts, b: &AgentIngestFacts) -> AgentIngestFacts {
    let mut combined = a.clone();
    combined.messages.extend(b.messages.iter().cloned());
    combined.tool_events.extend(b.tool_events.iter().cloned());
    combined.file_events.extend(b.file_events.iter().cloned());
    combined
        .capability_snapshots
        .extend(b.capability_snapshots.iter().cloned());
    combined
        .pull_request_links
        .extend(b.pull_request_links.iter().cloned());
    combined
}

fn assert_category_identities(
    vector: &str,
    slot: &str,
    category: &str,
    actual: Vec<FactCursor>,
    expected: &[ExpectedIdentityPair],
) {
    assert_eq!(
        actual.len(),
        expected.len(),
        "{vector}.{slot}.{category}: cursor count mismatch"
    );
    for (i, (cursor, pair)) in actual.iter().zip(expected.iter()).enumerate() {
        assert_eq!(
            cursor.category, category,
            "{vector}.{slot}.{category}[{i}]: category mismatch"
        );
        assert_eq!(
            cursor.fact_identity, pair.fact_identity,
            "{vector}.{slot}.{category}[{i}]: fact_identity drifted from shared vector"
        );
        assert_eq!(
            server_pk_from_cursor(&cursor.fact_identity),
            pair.pk,
            "{vector}.{slot}.{category}[{i}]: SHA-256 UUIDv8 projection drifted from server *_pk"
        );
    }
}

fn assert_slot_identities(
    vector: &str,
    slot: &str,
    source: AgentSource,
    facts: &AgentIngestFacts,
    expected: &ExpectedCategoryIdentities,
) {
    assert_category_identities(
        vector,
        slot,
        "messages",
        facts
            .messages
            .iter()
            .map(|f| message_cursor(source, f).unwrap())
            .collect(),
        &expected.messages,
    );
    assert_category_identities(
        vector,
        slot,
        "tool_events",
        facts
            .tool_events
            .iter()
            .map(|f| tool_event_cursor(source, f).unwrap())
            .collect(),
        &expected.tool_events,
    );
    assert_category_identities(
        vector,
        slot,
        "file_events",
        facts
            .file_events
            .iter()
            .map(|f| file_event_cursor(source, f).unwrap())
            .collect(),
        &expected.file_events,
    );
    assert_category_identities(
        vector,
        slot,
        "capability_snapshots",
        facts
            .capability_snapshots
            .iter()
            .map(|f| capability_snapshot_cursor(source, f).unwrap())
            .collect(),
        &expected.capability_snapshots,
    );
    assert_category_identities(
        vector,
        slot,
        "pull_request_links",
        facts
            .pull_request_links
            .iter()
            .map(|f| pull_request_link_cursor(source, f).unwrap())
            .collect(),
        &expected.pull_request_links,
    );
}

fn first_identity_for_category(
    source: AgentSource,
    category: &str,
    facts: &AgentIngestFacts,
) -> Option<String> {
    match category {
        "messages" => facts
            .messages
            .first()
            .map(|f| message_cursor(source, f).unwrap().fact_identity),
        "tool_events" => facts
            .tool_events
            .first()
            .map(|f| tool_event_cursor(source, f).unwrap().fact_identity),
        "file_events" => facts
            .file_events
            .first()
            .map(|f| file_event_cursor(source, f).unwrap().fact_identity),
        "capability_snapshots" => facts
            .capability_snapshots
            .first()
            .map(|f| capability_snapshot_cursor(source, f).unwrap().fact_identity),
        "pull_request_links" => facts
            .pull_request_links
            .first()
            .map(|f| pull_request_link_cursor(source, f).unwrap().fact_identity),
        _ => None,
    }
}

#[test]
fn shared_vectors_match_collector_identities_dedupe_conflicts_and_checkpoints() {
    let fixture = load_fixture();
    assert_eq!(fixture.version, 1);
    assert!(!fixture.vectors.is_empty());

    for vector in &fixture.vectors {
        let name = &vector.name;
        let expected = &vector.expected.collector;

        // 1. Exact per-row fact_identity and server *_pk projection for both units.
        assert_slot_identities(
            name,
            "first",
            vector.source,
            &vector.first,
            &expected.first_identities,
        );
        assert_slot_identities(
            name,
            "second",
            vector.source,
            &vector.second,
            &expected.second_identities,
        );

        if let Some(expected_same) = expected.same_target_identity {
            let first_id =
                first_identity_for_category(vector.source, &vector.category, &vector.first)
                    .unwrap_or_else(|| {
                        panic!("{name}: missing first target row for {}", vector.category)
                    });
            let second_id =
                first_identity_for_category(vector.source, &vector.category, &vector.second)
                    .unwrap_or_else(|| {
                        panic!("{name}: missing second target row for {}", vector.category)
                    });
            assert_eq!(
                first_id == second_id,
                expected_same,
                "{name}: target identity equality mismatch"
            );
        }

        // 2. Single-envelope pre-send dedupe: first occurrence wins and commits only matching cursors.
        let mut combined = combine_facts(&vector.first, &vector.second);
        let mut combined_cursors = all_cursors(vector.source, &combined);
        let mut single_envelope = EnvelopeIdentities::default();
        single_envelope
            .dedupe(vector.source, &mut combined, &mut combined_cursors)
            .expect("single-envelope dedupe");
        assert_eq!(
            counts_of(&combined),
            expected.same_envelope_dedupe.kept_counts,
            "{name}: single-envelope dedupe kept counts mismatch"
        );
        assert_eq!(
            combined_cursors.len(),
            expected.same_envelope_dedupe.committed_cursors,
            "{name}: single-envelope committed cursor count mismatch"
        );
        // Verify first-wins preservation: every fact from `first` survives intact at index 0.
        if !vector.first.messages.is_empty() {
            assert_eq!(
                combined.messages[0], vector.first.messages[0],
                "{name}: first message lost"
            );
        }
        if !vector.first.tool_events.is_empty() {
            assert_eq!(
                combined.tool_events[0], vector.first.tool_events[0],
                "{name}: first tool_event lost"
            );
        }
        if !vector.first.file_events.is_empty() {
            assert_eq!(
                combined.file_events[0], vector.first.file_events[0],
                "{name}: first file_event lost"
            );
        }
        if !vector.first.capability_snapshots.is_empty() {
            assert_eq!(
                combined.capability_snapshots[0], vector.first.capability_snapshots[0],
                "{name}: first capability_snapshot lost"
            );
        }
        if !vector.first.pull_request_links.is_empty() {
            assert_eq!(
                combined.pull_request_links[0], vector.first.pull_request_links[0],
                "{name}: first pull_request_link lost"
            );
        }

        // 3. Cross-unit conflict detection and dropped-copy cursor safety.
        let mut open_batch = EnvelopeIdentities::default();
        let mut unit1_facts = vector.first.clone();
        let mut unit1_cursors = all_cursors(vector.source, &unit1_facts);
        open_batch
            .dedupe(vector.source, &mut unit1_facts, &mut unit1_cursors)
            .expect("unit 1 dedupe");
        let unit2_cursors = all_cursors(vector.source, &vector.second);
        assert_eq!(
            open_batch.conflicts(&unit2_cursors),
            expected.cross_unit_conflict,
            "{name}: cross-unit conflict decision mismatch"
        );
        // Even if unit 2 is merged anyway, any cursor whose content differs from the placed copy
        // must never be committed.
        let mut unit2_facts = vector.second.clone();
        let mut unit2_committed = unit2_cursors.clone();
        open_batch
            .dedupe(vector.source, &mut unit2_facts, &mut unit2_committed)
            .expect("unit 2 dedupe");
        assert_eq!(
            unit1_cursors.len() + unit2_committed.len(),
            expected.same_envelope_dedupe.committed_cursors,
            "{name}: total committed cursors across units mismatch"
        );
        if expected.cross_unit_conflict {
            assert!(
                unit2_committed.iter().all(|c| !unit1_cursors
                    .iter()
                    .any(|placed| placed.category == c.category
                        && placed.fact_identity == c.fact_identity
                        && placed.content_hash != c.content_hash)),
                "{name}: a dropped conflicting copy committed its cursor"
            );
        }

        // 4. SQLite CursorStore checkpoint decisions across revisions.
        let store = CursorStore::open_in_memory("org-vec").expect("open in-memory cursor store");
        let (unsent_first, first_cursors) = store
            .filter_unsent_facts(vector.source, vector.first.clone())
            .expect("filter first");
        assert_eq!(
            counts_of(&unsent_first),
            counts_of(&vector.first),
            "{name}: fresh store must send all first-unit facts"
        );
        store
            .advance_facts(vector.source, &first_cursors)
            .expect("commit first cursors");

        // Re-reading identical first-unit facts skips everything.
        let (repeat_first, repeat_cursors) = store
            .filter_unsent_facts(vector.source, vector.first.clone())
            .expect("filter repeat first");
        assert_eq!(
            counts_of(&repeat_first),
            CategoryCounts {
                messages: 0,
                tool_events: 0,
                file_events: 0,
                capability_snapshots: 0,
                pull_request_links: 0,
            },
            "{name}: committed first unit must be skipped on re-read"
        );
        assert!(repeat_cursors.is_empty());

        // Reading second-unit facts sends only new identities or changed-content corrections.
        let (unsent_second, second_cursors) = store
            .filter_unsent_facts(vector.source, vector.second.clone())
            .expect("filter second");
        assert_eq!(
            counts_of(&unsent_second),
            expected.after_checkpoint_unsent_counts,
            "{name}: post-checkpoint unsent counts mismatch"
        );
        store
            .advance_facts(vector.source, &second_cursors)
            .expect("commit second cursors");

        // After committing revision 2, re-reading second-unit facts skips everything.
        let (repeat_second, repeat_second_cursors) = store
            .filter_unsent_facts(vector.source, vector.second.clone())
            .expect("filter repeat second");
        assert_eq!(
            counts_of(&repeat_second),
            CategoryCounts {
                messages: 0,
                tool_events: 0,
                file_events: 0,
                capability_snapshots: 0,
                pull_request_links: 0,
            },
            "{name}: committed second unit must be skipped on re-read"
        );
        assert!(repeat_second_cursors.is_empty());
    }
}
