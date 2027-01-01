// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. One unpriced `AgentFileEventFact` per Muse file-touching tool call
// (including apply_patch headers), with paths relativized against the session's repo root.

//! Muse Code `AgentFileEventFact` emission.

use std::path::Path;

use collector_contracts::enums::AgentFileOperation;
use collector_contracts::facts::AgentFileEventFact;
use serde_json::Value;

use crate::muse_records::{arg_string, collect_tool_calls};
use crate::paths::relativize_repo_path;
use crate::redaction::redact_field;
use crate::session_context::SessionContext;

/// Stride separating patch headers across multiple `apply_patch` calls emitted in one batch record.
const PATCH_BLOCK_STRIDE: i64 = 10_000;
/// Matches `AGENT_INGEST_LIMITS.maxPathBytes` so an overlong path never fails an envelope upload.
const MAX_PATH_BYTES: usize = 1_024;

fn file_operation(tool_name: &str) -> Option<AgentFileOperation> {
    match tool_name.to_ascii_lowercase().as_str() {
        "read" | "read_file" | "view_file" => Some(AgentFileOperation::Read),
        "edit" | "edit_file" | "replace" | "search_replace" => Some(AgentFileOperation::Edit),
        "write" | "write_file" => Some(AgentFileOperation::Write),
        "create_file" => Some(AgentFileOperation::Create),
        "delete_file" | "remove_file" => Some(AgentFileOperation::Delete),
        _ => None,
    }
}

fn patch_operations(patch: &str) -> Vec<(AgentFileOperation, String)> {
    let mut ops = Vec::new();
    for line in patch.lines() {
        if let Some(path) = line.strip_prefix("*** Add File:") {
            ops.push((AgentFileOperation::Create, path.trim().to_string()));
        } else if let Some(path) = line.strip_prefix("*** Update File:") {
            ops.push((AgentFileOperation::Edit, path.trim().to_string()));
        } else if let Some(path) = line.strip_prefix("*** Delete File:") {
            ops.push((AgentFileOperation::Delete, path.trim().to_string()));
        }
    }
    ops
}

/// Emits one [`AgentFileEventFact`] per file-touching tool invocation in a Muse session.
///
/// `source_block_index` is derived strictly from the call's own record-local `block_index` (and
/// call-local patch ordinal for multi-file `apply_patch` headers) so later completion of an earlier
/// call never rekeys already-emitted file facts.
pub fn muse_file_facts(records: &[Value], ctx: &SessionContext) -> Vec<AgentFileEventFact> {
    let repo_root = Path::new(&ctx.repo_root);
    let mut facts = Vec::new();

    for call in collect_tool_calls(records, ctx) {
        let lower_name = call.tool_name.to_ascii_lowercase();
        if lower_name == "apply_patch" || lower_name == "patch" {
            if let Some(patch_text) = arg_string(call.args.as_ref(), &["patch", "input", "diff"]) {
                for (patch_idx, (operation, raw_path)) in
                    patch_operations(&patch_text).into_iter().enumerate()
                {
                    let normalized = relativize_repo_path(repo_root, &raw_path);
                    let redacted = redact_field(&normalized);
                    if redacted.value.len() > MAX_PATH_BYTES {
                        continue;
                    }
                    let source_block_index = call
                        .block_index
                        .saturating_mul(PATCH_BLOCK_STRIDE)
                        .saturating_add(patch_idx as i64);
                    facts.push(AgentFileEventFact {
                        vendor_session_id: ctx.vendor_session_id.clone(),
                        vendor_message_id: Some(call.event_id.clone()),
                        source_block_index,
                        normalized_repo_path: redacted.value,
                        operation,
                        event_at: call.event_at,
                        dropped_sensitive: i64::from(redacted.dropped),
                    });
                }
            }
            continue;
        }

        let Some(operation) = file_operation(&call.tool_name) else {
            continue;
        };
        let Some(raw_path) = arg_string(
            call.args.as_ref(),
            &["file_path", "filePath", "path", "target_file", "targetFile"],
        ) else {
            continue;
        };
        let normalized = relativize_repo_path(repo_root, &raw_path);
        let redacted = redact_field(&normalized);
        if redacted.value.len() > MAX_PATH_BYTES {
            continue;
        }
        facts.push(AgentFileEventFact {
            vendor_session_id: ctx.vendor_session_id.clone(),
            vendor_message_id: Some(call.event_id),
            source_block_index: call.block_index.saturating_mul(PATCH_BLOCK_STRIDE),
            normalized_repo_path: redacted.value,
            operation,
            event_at: call.event_at,
            dropped_sensitive: i64::from(redacted.dropped),
        });
    }

    facts
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::OUTSIDE_REPO;
    use serde_json::json;

    fn ctx(repo_root: &str) -> SessionContext {
        SessionContext {
            vendor_session_id: "muse-sess-1".to_string(),
            vendor_started_at: Some(1_796_863_843_358),
            repo_root: repo_root.to_string(),
            ..SessionContext::default()
        }
    }

    #[test]
    fn maps_file_tools_and_apply_patch_with_repo_relative_paths() {
        let records = [
            json!({
                "seq": 2,
                "recorded_at": 1_796_863_844_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "tool_completed",
                        "call_id": "c1",
                        "tool_name": "read_file",
                        "args": { "file_path": "/work/trace-flow/src/main.rs" }
                    }
                }
            }),
            json!({
                "seq": 3,
                "recorded_at": 1_796_863_845_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "tool_completed",
                        "call_id": "c2",
                        "tool_name": "apply_patch",
                        "args": { "patch": "*** Begin Patch\n*** Update File: src/lib.rs\n*** Add File: /Users/janedoe/secret.txt\n*** End Patch" }
                    }
                }
            }),
        ];

        let facts = muse_file_facts(&records, &ctx("/work/trace-flow"));
        assert_eq!(facts.len(), 3);
        assert_eq!(facts[0].operation, AgentFileOperation::Read);
        assert_eq!(facts[0].normalized_repo_path, "src/main.rs");
        assert_eq!(facts[1].operation, AgentFileOperation::Edit);
        assert_eq!(facts[1].normalized_repo_path, "src/lib.rs");
        assert_eq!(facts[2].operation, AgentFileOperation::Create);
        assert_eq!(facts[2].normalized_repo_path, OUTSIDE_REPO);
        assert!(!facts[2].normalized_repo_path.contains("janedoe"));
    }

    #[test]
    fn keeps_file_fact_identities_stable_backfills_empty_start_args_and_redacts_paths() {
        let token = format!("ghp_{}", "0".repeat(36));
        let start_a = json!({
            "seq": 10,
            "recorded_at": 1_796_863_844_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "tool_started",
                    "call_id": "call_a",
                    "tool_name": "read_file",
                    "args": {}
                }
            }
        });
        let done_b = json!({
            "seq": 11,
            "recorded_at": 1_796_863_845_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "tool_completed",
                    "call_id": "call_b",
                    "tool_name": "read_file",
                    "args": { "file_path": "/work/trace-flow/src/b.rs" }
                }
            }
        });
        let done_a = json!({
            "seq": 12,
            "recorded_at": 1_796_863_846_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "tool_completed",
                    "call_id": "call_a",
                    "args": { "file_path": "/work/trace-flow/src/a.rs" }
                }
            }
        });
        let leaky_patch = json!({
            "seq": 13,
            "recorded_at": 1_796_863_847_000_000i64,
            "payload_type": "runtime.model.completed",
            "payload": {
                "tool_calls": [
                    {
                        "id": "call_patch_1",
                        "name": "apply_patch",
                        "args": { "patch": format!("*** Update File: tmp/{token}.txt\n*** Add File: src/clean.rs") }
                    },
                    {
                        "id": "call_read_2",
                        "name": "read_file",
                        "args": { "file_path": "/work/trace-flow/src/clean.rs" }
                    }
                ]
            }
        });

        let before = muse_file_facts(&[start_a.clone(), done_b.clone()], &ctx("/work/trace-flow"));
        assert_eq!(before.len(), 1);
        let b_before = (&before[0].vendor_message_id, before[0].source_block_index);

        let after = muse_file_facts(
            &[start_a, done_b, done_a, leaky_patch],
            &ctx("/work/trace-flow"),
        );
        assert_eq!(after.len(), 5);
        // Call A's empty `{}` start args were backfilled from completion.
        assert_eq!(after[0].normalized_repo_path, "src/a.rs");
        assert_eq!(after[0].vendor_message_id.as_deref(), Some("seq:10"));
        assert_eq!(after[0].source_block_index, 0);
        // Call B kept the exact same identity tuple after Call A completed.
        assert_eq!(after[1].normalized_repo_path, "src/b.rs");
        assert_eq!(
            (&after[1].vendor_message_id, after[1].source_block_index),
            b_before
        );
        // Patch headers in direct `runtime.model.completed` are distinct and credentials redacted.
        assert_eq!(after[2].normalized_repo_path, "");
        assert!(after[2].dropped_sensitive >= 1);
        assert!(!serde_json::to_string(&after[2]).unwrap().contains(&token));
        assert_eq!(after[3].normalized_repo_path, "src/clean.rs");
        assert_ne!(after[2].source_block_index, after[3].source_block_index);
        assert_eq!(after[4].normalized_repo_path, "src/clean.rs");
        assert_ne!(after[3].source_block_index, after[4].source_block_index);
    }

    #[test]
    fn emits_file_events_from_live_assistant_tool_calls_committed() {
        let records = [json!({
            "sequence": 14,
            "recorded_at": 1_796_863_848_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "assistant_tool_calls_committed",
                    "tool_calls": [
                        {
                            "id": "fc_1",
                            "call_id": "call_1",
                            "name": "read_file",
                            "args": "{\"path\":\"/work/trace-flow/src/main.rs\"}"
                        },
                        {
                            "id": "fc_2",
                            "call_id": "call_2",
                            "name": "edit_file",
                            "args": "{\"path\":\"src/lib.rs\",\"find\":\"a\",\"replace\":\"b\"}"
                        },
                        {
                            "id": "fc_3",
                            "call_id": "call_3",
                            "name": "write_file",
                            "args": "{\"path\":\"src/new.rs\",\"content\":\"fn main() {}\"}"
                        }
                    ]
                }
            }
        })];

        let facts = muse_file_facts(&records, &ctx("/work/trace-flow"));
        assert_eq!(facts.len(), 3);
        assert_eq!(facts[0].operation, AgentFileOperation::Read);
        assert_eq!(facts[0].normalized_repo_path, "src/main.rs");
        assert_eq!(facts[1].operation, AgentFileOperation::Edit);
        assert_eq!(facts[1].normalized_repo_path, "src/lib.rs");
        assert_eq!(facts[2].operation, AgentFileOperation::Write);
        assert_eq!(facts[2].normalized_repo_path, "src/new.rs");
    }

    #[test]
    fn skips_file_events_whose_repo_relative_path_exceeds_ingest_limit() {
        let overlong = format!("src/{}/leaf.rs", "a".repeat(MAX_PATH_BYTES));
        let records = [json!({
            "sequence": 15,
            "recorded_at": 1_796_863_849_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "assistant_tool_calls_committed",
                    "tool_calls": [
                        {
                            "id": "fc_1",
                            "call_id": "call_long",
                            "name": "read_file",
                            "args": serde_json::to_string(&json!({ "path": overlong })).unwrap()
                        },
                        {
                            "id": "fc_2",
                            "call_id": "call_ok",
                            "name": "read_file",
                            "args": "{\"path\":\"src/ok.rs\"}"
                        }
                    ]
                }
            }
        })];

        let facts = muse_file_facts(&records, &ctx("/work/trace-flow"));
        assert_eq!(facts.len(), 1);
        assert_eq!(facts[0].normalized_repo_path, "src/ok.rs");
    }
}
