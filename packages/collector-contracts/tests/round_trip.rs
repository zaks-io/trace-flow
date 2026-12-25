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
