// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. One unpriced `AgentFileEventFact` per Antigravity file-touching tool
// call, with the touched path relativized against the session's repo root.

//! Antigravity `AgentFileEventFact` emission.

use std::path::Path;

use collector_contracts::enums::AgentFileOperation;
use collector_contracts::facts::AgentFileEventFact;
use serde_json::Value;

use crate::antigravity_records::{arg_string, paired_tool_calls};
use crate::paths::relativize_repo_path;
use crate::redaction::redact_field;
use crate::session_context::SessionContext;

fn file_operation(tool_name: &str) -> Option<AgentFileOperation> {
    match tool_name.to_ascii_lowercase().as_str() {
        "read_file" | "view_file" | "view_file_outline" | "view_code_item" => {
            Some(AgentFileOperation::Read)
        }
        "edit_file" | "replace_file_content" | "multi_replace_file_content" => {
            Some(AgentFileOperation::Edit)
        }
        "write_file" | "write_to_file" => Some(AgentFileOperation::Write),
        "create_file" => Some(AgentFileOperation::Create),
        "delete_file" | "remove_file" => Some(AgentFileOperation::Delete),
        _ => None,
    }
}

/// Emits one [`AgentFileEventFact`] per file-touching tool call in an Antigravity transcript.
pub fn antigravity_file_facts(records: &[Value], ctx: &SessionContext) -> Vec<AgentFileEventFact> {
    let repo_root = Path::new(&ctx.repo_root);
    let mut facts = Vec::new();

    for tool in paired_tool_calls(records, ctx) {
        let Some(operation) = file_operation(tool.tool_name) else {
            continue;
        };
        let Some(raw_path) = arg_string(
            tool.args,
            &[
                "Path",
                "AbsolutePath",
                "TargetFile",
                "File",
                "file_path",
                "path",
            ],
        ) else {
            continue;
        };
        let normalized = relativize_repo_path(repo_root, &raw_path);
        let redacted = redact_field(&normalized);
        facts.push(AgentFileEventFact {
            vendor_session_id: ctx.vendor_session_id.clone(),
            vendor_message_id: Some(tool.message_id),
            source_block_index: tool.call_index,
            normalized_repo_path: redacted.value,
            operation,
            event_at: tool.event_at,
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
            vendor_session_id: "agy-conv-1".to_string(),
            vendor_started_at: Some(1_796_860_000_000),
            repo_root: repo_root.to_string(),
            ..SessionContext::default()
        }
    }

    #[test]
    fn maps_file_tools_and_relativizes_paths() {
        let records = [json!({
            "type": "PLANNER_RESPONSE",
            "step_index": 2,
            "created_at": "2026-12-10T01:00:00.000Z",
            "tool_calls": [
                { "name": "read_file", "args": { "Path": "\"/work/trace-flow/src/a.rs\"" } },
                { "name": "edit_file", "args": { "Path": "\"/work/trace-flow/src/b.rs\"" } },
                { "name": "write_file", "args": { "Path": "\"/Users/janedoe/.env\"" } },
                { "name": "run_command", "args": { "CommandLine": "\"ls\"" } }
            ]
        })];

        let facts = antigravity_file_facts(&records, &ctx("/work/trace-flow"));
        assert_eq!(facts.len(), 3);
        assert_eq!(facts[0].operation, AgentFileOperation::Read);
        assert_eq!(facts[0].normalized_repo_path, "src/a.rs");
        assert_eq!(facts[0].source_block_index, 0);

        assert_eq!(facts[1].operation, AgentFileOperation::Edit);
        assert_eq!(facts[1].normalized_repo_path, "src/b.rs");
        assert_eq!(facts[1].source_block_index, 1);

        assert_eq!(facts[2].operation, AgentFileOperation::Write);
        assert_eq!(facts[2].normalized_repo_path, OUTSIDE_REPO);
        assert!(!facts[2].normalized_repo_path.contains("janedoe"));
    }

    #[test]
    fn redacts_repo_relative_filenames_carrying_credentials_before_upload() {
        let token = format!("ghp_{}", "0".repeat(36));
        let records = [json!({
            "type": "PLANNER_RESPONSE",
            "step_index": 3,
            "created_at": "2026-12-10T01:00:00.000Z",
            "tool_calls": [
                { "name": "read_file", "args": { "Path": format!("\"/work/trace-flow/tmp/{token}.txt\"") } }
            ]
        })];
        let facts = antigravity_file_facts(&records, &ctx("/work/trace-flow"));
        assert_eq!(facts.len(), 1);
        assert_eq!(facts[0].normalized_repo_path, "");
        assert!(facts[0].dropped_sensitive >= 1);
        assert!(!serde_json::to_string(&facts[0]).unwrap().contains(&token));
    }
}
