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
use crate::session_context::SessionContext;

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
pub fn muse_file_facts(records: &[Value], ctx: &SessionContext) -> Vec<AgentFileEventFact> {
    let repo_root = Path::new(&ctx.repo_root);
    let mut facts = Vec::new();
    let mut block_index = 0i64;

    for call in collect_tool_calls(records, ctx) {
        let lower_name = call.tool_name.to_ascii_lowercase();
        if lower_name == "apply_patch" || lower_name == "patch" {
            if let Some(patch_text) = arg_string(call.args.as_ref(), &["patch", "input", "diff"]) {
                for (operation, raw_path) in patch_operations(&patch_text) {
                    facts.push(AgentFileEventFact {
                        vendor_session_id: ctx.vendor_session_id.clone(),
                        vendor_message_id: Some(call.event_id.clone()),
                        source_block_index: block_index,
                        normalized_repo_path: relativize_repo_path(repo_root, &raw_path),
                        operation,
                        event_at: call.event_at,
                        dropped_sensitive: 0,
                    });
                    block_index += 1;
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
        facts.push(AgentFileEventFact {
            vendor_session_id: ctx.vendor_session_id.clone(),
            vendor_message_id: Some(call.event_id),
            source_block_index: block_index,
            normalized_repo_path: relativize_repo_path(repo_root, &raw_path),
            operation,
            event_at: call.event_at,
            dropped_sensitive: 0,
        });
        block_index += 1;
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
}
