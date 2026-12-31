// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. Muse Code session metadata resolution from `session.jsonl` records.

//! Muse Code session-field extraction.
//!
//! Muse writes one append-only `session.jsonl` per session under
//! `<muse_home>/sessions/YYYY/MM/DD/<session-id>/session.jsonl`.
//! - `vendor_session_id`: `stream.id` (falling back to the `<session-id>` directory name).
//! - `cwd`: `runtime.session.metadata` -> `payload.record.workspace_root`.
//! - `vendor_started_at`: earliest `recorded_at` converted from microseconds to epoch ms.
//! - `parent_session_id` / `agent_depth`: extracted from metadata when a child session records its
//!   parent (`parent != self`, `agent_depth >= 1`).

use std::path::Path;

use collector_parser::muse_records::{muse_timestamp_ms, payload_type};
use collector_parser::stream_muse::MuseStreamMeta;
use serde_json::Value;

use crate::claude_session::ClaudeSessionFields;

/// Session-identity fields extracted for one Muse Code session.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MuseSessionFields {
    pub fields: ClaudeSessionFields,
    pub parent_session_id: Option<String>,
    pub agent_depth: i64,
}

fn non_empty_str(obj: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(val) = obj
            .get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(val.to_string());
        }
    }
    None
}

/// Convert streamed Muse session metadata and transcript path into [`MuseSessionFields`].
pub fn muse_session_fields_from_meta(
    transcript_path: &str,
    meta: &MuseStreamMeta,
) -> MuseSessionFields {
    let dir_id = Path::new(transcript_path)
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty() && *n != "sessions")
        .map(str::to_string);
    let vendor_session_id = meta.stream_id.clone().or(dir_id).unwrap_or_default();
    let parent_session_id = meta
        .parent_session_id
        .clone()
        .filter(|parent| !parent.is_empty() && parent != &vendor_session_id);
    let agent_depth = if parent_session_id.is_some() {
        meta.raw_depth.max(1)
    } else {
        meta.raw_depth.max(0)
    };

    MuseSessionFields {
        fields: ClaudeSessionFields {
            vendor_session_id,
            agent_id: String::new(),
            vendor_started_at: meta.vendor_started_at,
            cwd: meta.cwd.clone(),
            git_branch: meta.git_branch.clone(),
        },
        parent_session_id,
        agent_depth,
    }
}

/// Extract per-session identity fields from a Muse `session.jsonl`.
pub fn muse_session_fields(transcript_path: &str, records: &[Value]) -> MuseSessionFields {
    let stream_id = records.iter().find_map(|r| {
        r.get("stream")
            .and_then(|s| s.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    });
    let dir_id = Path::new(transcript_path)
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty() && *n != "sessions")
        .map(str::to_string);
    let vendor_session_id = stream_id.or(dir_id).unwrap_or_default();

    let mut cwd = None;
    let mut git_branch = None;
    let mut parent_session_id = None;
    let mut raw_depth = 0i64;

    for record in records {
        if payload_type(record) == Some("runtime.session.metadata") {
            if let Some(rec) = record.get("payload").and_then(|p| p.get("record")) {
                if cwd.is_none() {
                    cwd = non_empty_str(rec, &["workspace_root", "workspaceRoot", "cwd"]);
                }
                if git_branch.is_none() {
                    git_branch = non_empty_str(rec, &["git_branch", "gitBranch", "branch"]);
                }
                if parent_session_id.is_none() {
                    parent_session_id = non_empty_str(
                        rec,
                        &[
                            "parent_session_id",
                            "parentSessionId",
                            "parent_thread_id",
                            "parentThreadId",
                        ],
                    );
                }
                if raw_depth == 0 {
                    raw_depth = rec
                        .get("nesting_depth")
                        .or_else(|| rec.get("agent_depth"))
                        .or_else(|| rec.get("depth"))
                        .and_then(Value::as_i64)
                        .unwrap_or(0);
                }
            }
        }
    }

    let parent_session_id =
        parent_session_id.filter(|parent| !parent.is_empty() && parent != &vendor_session_id);
    let agent_depth = if parent_session_id.is_some() {
        raw_depth.max(1)
    } else {
        raw_depth.max(0)
    };

    let vendor_started_at = records
        .iter()
        .filter_map(|r| {
            r.get("recorded_at")
                .or_else(|| r.get("timestamp"))
                .and_then(muse_timestamp_ms)
        })
        .min();

    MuseSessionFields {
        fields: ClaudeSessionFields {
            vendor_session_id,
            agent_id: String::new(),
            vendor_started_at,
            cwd,
            git_branch,
        },
        parent_session_id,
        agent_depth,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extracts_session_id_workspace_root_microsecond_start_and_parent() {
        let records = [
            json!({
                "schema_version": 1,
                "seq": 1,
                "recorded_at": 1_796_863_843_358_805i64,
                "stream": { "kind": "session", "id": "child-uuid" },
                "payload_type": "runtime.session.metadata",
                "payload": {
                    "record": {
                        "workspace_root": "/work/trace-flow",
                        "parent_session_id": "parent-uuid",
                        "git_branch": "feat/muse"
                    }
                }
            }),
            json!({
                "schema_version": 1,
                "seq": 2,
                "recorded_at": 1_796_863_845_000_000i64,
                "payload_type": "runtime.user_intent.accepted",
                "payload": { "intent_id": "i1" }
            }),
        ];

        let meta = muse_session_fields(
            "/home/u/.muse/share/muse/sessions/2026/12/10/child-uuid/session.jsonl",
            &records,
        );
        assert_eq!(meta.fields.vendor_session_id, "child-uuid");
        assert_eq!(meta.fields.cwd.as_deref(), Some("/work/trace-flow"));
        assert_eq!(meta.fields.git_branch.as_deref(), Some("feat/muse"));
        assert_eq!(meta.fields.vendor_started_at, Some(1_796_863_843_358));
        assert_eq!(meta.parent_session_id.as_deref(), Some("parent-uuid"));
        assert_eq!(meta.agent_depth, 1);
    }

    #[test]
    fn ignores_self_parent_and_falls_back_to_directory_session_id() {
        let records = [json!({
            "seq": 1,
            "recorded_at": 1_796_863_843_358_805i64,
            "payload_type": "runtime.session.metadata",
            "payload": { "record": { "parent_session_id": "sess-dir-1" } }
        })];
        let meta = muse_session_fields(
            "/home/u/.muse/share/muse/sessions/2026/12/10/sess-dir-1/session.jsonl",
            &records,
        );
        assert_eq!(meta.fields.vendor_session_id, "sess-dir-1");
        assert_eq!(meta.parent_session_id, None);
        assert_eq!(meta.agent_depth, 0);
    }
}
