//! Contract round-trip tests. These bind the Rust mirror to the shared JSON fixtures, so a serde
//! rename here (or a TS rename, caught by the matching test in `packages/types`) fails loudly.

use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;

use collector_contracts::{sample_envelope, AgentIngestEnvelope, AgentIngestFacts, AgentSource};
use serde_json::Value;

fn repo_path(rel: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(rel)
}

fn read_json(rel: &str) -> Value {
    let raw = fs::read_to_string(repo_path(rel)).unwrap_or_else(|e| panic!("read {rel}: {e}"));
    serde_json::from_str(&raw).unwrap_or_else(|e| panic!("parse {rel}: {e}"))
}

#[test]
fn fixture_is_field_equal_to_sample() {
    let fixture = read_json("fixtures/agent-envelope.sample.json");
    let serialized: Value = serde_json::to_value(sample_envelope()).expect("serialize sample");
    assert_eq!(
        fixture, serialized,
        "fixtures/agent-envelope.sample.json drifted from sample_envelope(); \
         regenerate with `cargo run -p collector-contracts --example dump_sample`"
    );
}

#[test]
fn fixture_deserializes_and_round_trips_without_field_loss() {
    let fixture = read_json("fixtures/agent-envelope.sample.json");
    let envelope: AgentIngestEnvelope =
        serde_json::from_value(fixture.clone()).expect("fixture deserializes into the contract");
    let reserialized: Value = serde_json::to_value(&envelope).expect("re-serialize");
    assert_eq!(
        fixture, reserialized,
        "a field was lost or renamed on the Rust round-trip"
    );
    assert_eq!(envelope, sample_envelope());
    assert!(envelope.facts.messages[0]
        .parent_vendor_session_id
        .is_empty());
    assert!(!serde_json::to_string(&envelope.facts.messages[0])
        .unwrap()
        .contains("parent_vendor_session_id"));
}

#[test]
fn serialized_envelopes_cannot_carry_legacy_raw_slots() {
    let json = serde_json::to_string(&sample_envelope()).expect("serialize sample");
    assert!(
        !json.contains("raw_upload_requested"),
        "fact envelopes must not request raw upload"
    );
    assert!(
        !json.contains("raw_session_bundles"),
        "fact envelopes must not carry raw transcript slots"
    );
}

#[test]
fn legacy_raw_fields_are_dropped_without_being_copied() {
    let mut legacy = serde_json::to_value(sample_envelope()).expect("serialize sample");
    legacy["batch"]["raw_upload_requested"] = serde_json::json!(true);
    legacy["raw_session_bundles"] = serde_json::json!([{
        "manifest": {
            "source": "claude",
            "vendor_session_id": "legacy-raw",
            "parser_version": "0.1.0",
            "part_ids": ["main"],
            "content_hash": "sha256:deadbeef",
            "byte_count": 12
        },
        "gzip_base64": "legacy-raw-transcript-bytes"
    }]);

    let envelope: AgentIngestEnvelope =
        serde_json::from_value(legacy).expect("legacy extra fields deserialize by ignoring them");
    let reserialized = serde_json::to_string(&envelope).expect("re-serialize");
    assert!(!reserialized.contains("raw_upload_requested"));
    assert!(!reserialized.contains("raw_session_bundles"));
    assert!(!reserialized.contains("legacy-raw-transcript-bytes"));
}

#[test]
fn redaction_canary_corpus_parses() {
    // The shared corpus 3a (this crate's parser) and 2b (the TS server re-redact) both assert
    // against. Here we only prove it is present and well-formed with planted secrets to drop.
    let corpus = read_json("fixtures/redaction-canary.json");
    let cases = corpus
        .get("cases")
        .and_then(Value::as_array)
        .expect("redaction-canary.json has a `cases` array");
    assert!(
        !cases.is_empty(),
        "redaction canary corpus must carry cases"
    );
    for case in cases {
        assert!(case.get("name").and_then(Value::as_str).is_some());
        assert!(case.get("category").and_then(Value::as_str).is_some());
        assert!(case.get("input").and_then(Value::as_str).is_some());
        assert!(case.get("expect").and_then(Value::as_str).is_some());
    }
}

#[test]
fn identity_contract_vectors_deserialize_and_round_trip_without_field_loss() {
    let fixture = read_json("fixtures/agent-fact-identity-vectors.json");
    assert_eq!(fixture.get("version").and_then(Value::as_u64), Some(1));

    let vectors = fixture
        .get("vectors")
        .and_then(Value::as_array)
        .expect("agent-fact-identity-vectors.json has a `vectors` array");
    assert!(!vectors.is_empty(), "identity vectors must not be empty");

    let mut categories = HashSet::new();
    let mut scenarios = HashSet::new();

    for vector in vectors {
        let name = vector
            .get("name")
            .and_then(Value::as_str)
            .expect("vector has string `name`");
        let category = vector
            .get("category")
            .and_then(Value::as_str)
            .expect("vector has string `category`");
        let scenario = vector
            .get("scenario")
            .and_then(Value::as_str)
            .expect("vector has string `scenario`");
        categories.insert(category);
        scenarios.insert(scenario);

        let source: AgentSource =
            serde_json::from_value(vector.get("source").cloned().expect("vector has `source`"))
                .unwrap_or_else(|e| panic!("vector {name}: invalid source: {e}"));
        assert_eq!(
            serde_json::to_value(source).expect("re-serialize source"),
            vector["source"],
            "vector {name}: source drifted on Rust round-trip"
        );

        for slot in ["first", "second"] {
            let raw_facts = vector
                .get(slot)
                .unwrap_or_else(|| panic!("vector {name}: missing `{slot}`"));
            assert!(
                raw_facts.get("review_unit_attributions").is_none(),
                "vector {name}.{slot}: collector wire facts must not carry server-derived review_unit_attributions"
            );
            let parsed: AgentIngestFacts = serde_json::from_value(raw_facts.clone())
                .unwrap_or_else(|e| panic!("vector {name}.{slot}: deserialize facts: {e}"));
            let round_tripped = serde_json::to_value(&parsed).expect("re-serialize facts");
            assert_eq!(
                *raw_facts, round_tripped,
                "vector {name}.{slot}: a field was lost or renamed on Rust round-trip"
            );
        }
    }

    for required_category in [
        "messages",
        "tool_events",
        "file_events",
        "capability_snapshots",
        "pull_request_links",
        "review_unit_attributions",
    ] {
        assert!(
            categories.contains(required_category),
            "identity vectors must cover category `{required_category}`"
        );
    }
    for required_scenario in [
        "present_vendor_id_position_repeat",
        "absent_vendor_id_position_repeat",
        "correction_changed_content",
        "server_review_unit_attribution",
    ] {
        assert!(
            scenarios.contains(required_scenario),
            "identity vectors must cover scenario `{required_scenario}`"
        );
    }
}

#[test]
fn agent_source_variants_match_ts_wire_names() {
    for (variant, wire) in [
        (AgentSource::Claude, "\"claude\""),
        (AgentSource::Codex, "\"codex\""),
        (AgentSource::Cursor, "\"cursor\""),
        (AgentSource::Antigravity, "\"antigravity\""),
        (AgentSource::Muse, "\"muse\""),
    ] {
        assert_eq!(serde_json::to_string(&variant).unwrap(), wire);
        assert_eq!(serde_json::from_str::<AgentSource>(wire).unwrap(), variant);
    }
}
