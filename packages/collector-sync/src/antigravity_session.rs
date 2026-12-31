// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. Antigravity session metadata resolution from `transcript.jsonl` path,
// records, and optional read-only lookup of the sibling `conversation_summaries.db`.

//! Antigravity session-field extraction.
//!
//! Antigravity stores each conversation under
//! `<app_data_dir>/brain/<conversation_id>/.system_generated/logs/transcript.jsonl` and maintains a
//! sibling SQLite database at `<app_data_dir>/conversation_summaries.db` with `workspace_uris`,
//! `parent_conversation_id`, and `nesting_depth`.
//!
//! Lookup against `conversation_summaries.db` is strictly read-only (`SQLITE_OPEN_READ_ONLY`,
//! short busy timeout) and best-effort: a missing, locked, or schema-drifted DB never fails
//! assembly — it falls back cleanly to path-derived `vendor_session_id` and record-derived `cwd`.

use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use collector_parser::antigravity_records::{arg_string, record_type};
use collector_parser::stream_antigravity::AntigravityStreamMeta;
use collector_parser::timestamp::rfc3339_to_epoch_ms;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::Value;

use crate::claude_session::ClaudeSessionFields;

/// Session-identity fields extracted for one Antigravity conversation.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AntigravitySessionFields {
    pub fields: ClaudeSessionFields,
    pub parent_conversation_id: Option<String>,
    pub agent_depth: i64,
}

/// Extract per-session metadata from streamed Antigravity metadata plus the sibling
/// `conversation_summaries.db` (if present).
pub fn antigravity_session_fields_from_meta(
    transcript_path: &str,
    meta: &AntigravityStreamMeta,
) -> AntigravitySessionFields {
    let (app_data_dir, path_conv_id) = locate_antigravity_conversation(Path::new(transcript_path));
    let vendor_session_id = path_conv_id
        .or_else(|| meta.conversation_id.clone())
        .unwrap_or_default();

    let summary = app_data_dir
        .as_deref()
        .filter(|_| !vendor_session_id.is_empty())
        .and_then(|dir| read_conversation_summary(dir, &vendor_session_id));

    let cwd = summary
        .as_ref()
        .and_then(|s| s.cwd.clone())
        .or_else(|| meta.cwd.clone())
        .or_else(|| meta.inferred_cwd.clone());

    let parent_conversation_id = summary
        .as_ref()
        .and_then(|s| s.parent_conversation_id.clone())
        .filter(|parent| !parent.is_empty() && parent != &vendor_session_id);

    let raw_depth = summary.as_ref().map(|s| s.nesting_depth).unwrap_or(0);
    let agent_depth = if parent_conversation_id.is_some() {
        raw_depth.max(1)
    } else {
        raw_depth.max(0)
    };

    AntigravitySessionFields {
        fields: ClaudeSessionFields {
            vendor_session_id,
            agent_id: String::new(),
            vendor_started_at: meta.vendor_started_at,
            cwd,
            git_branch: None,
        },
        parent_conversation_id,
        agent_depth,
    }
}

/// Extract per-session metadata for an Antigravity `transcript.jsonl`.
pub fn antigravity_session_fields(
    transcript_path: &str,
    records: &[Value],
) -> AntigravitySessionFields {
    let (app_data_dir, path_conv_id) = locate_antigravity_conversation(Path::new(transcript_path));
    let vendor_session_id = path_conv_id
        .or_else(|| first_nonempty_str(records, "conversation_id"))
        .unwrap_or_default();

    let summary = app_data_dir
        .as_deref()
        .filter(|_| !vendor_session_id.is_empty())
        .and_then(|dir| read_conversation_summary(dir, &vendor_session_id));

    let cwd = summary
        .as_ref()
        .and_then(|s| s.cwd.clone())
        .or_else(|| first_nonempty_str(records, "cwd"))
        .or_else(|| infer_cwd_from_tool_paths(records));

    let parent_conversation_id = summary
        .as_ref()
        .and_then(|s| s.parent_conversation_id.clone())
        .filter(|parent| !parent.is_empty() && parent != &vendor_session_id);

    let raw_depth = summary.as_ref().map(|s| s.nesting_depth).unwrap_or(0);
    let agent_depth = if parent_conversation_id.is_some() {
        raw_depth.max(1)
    } else {
        raw_depth.max(0)
    };

    AntigravitySessionFields {
        fields: ClaudeSessionFields {
            vendor_session_id,
            agent_id: String::new(),
            vendor_started_at: earliest_created_at(records),
            cwd,
            git_branch: None,
        },
        parent_conversation_id,
        agent_depth,
    }
}

/// Locates `(<app_data_dir>, <conversation_id>)` from a path of the form
/// `<app_data_dir>/brain/<conversation_id>/.system_generated/logs/transcript.jsonl`.
///
/// Matches from the right (anchored to the canonical `.system_generated/logs/<file>` suffix first)
/// so an ancestor directory named `brain` (for example `/home/brain/.gemini/antigravity/brain/...`)
/// never steals the conversation ID.
fn locate_antigravity_conversation(path: &Path) -> (Option<PathBuf>, Option<String>) {
    let components: Vec<Component<'_>> = path.components().collect();
    let component_is = |comp: &Component<'_>, expected: &str| matches!(comp, Component::Normal(name) if name.to_str() == Some(expected));
    let prefix_before = |idx: usize| -> Option<PathBuf> {
        let mut prefix = PathBuf::new();
        for comp in &components[..idx] {
            prefix.push(comp);
        }
        (!prefix.as_os_str().is_empty()).then_some(prefix)
    };

    // Prefer the canonical Antigravity layout `.../brain/<conv_id>/.system_generated/logs/<file>`.
    if components.len() >= 5 {
        let brain_idx = components.len() - 5;
        if component_is(&components[brain_idx], "brain")
            && component_is(&components[brain_idx + 2], ".system_generated")
            && component_is(&components[brain_idx + 3], "logs")
        {
            if let Component::Normal(id) = components[brain_idx + 1] {
                if let Some(conv_id) = id.to_str().filter(|s| !s.is_empty()) {
                    return (prefix_before(brain_idx), Some(conv_id.to_string()));
                }
            }
        }
    }

    // Otherwise scan from the right for `.../brain/<conv_id>/<anything>` so the innermost
    // Antigravity `brain/` directory wins over an ancestor directory named `brain`.
    for idx in (0..components.len()).rev() {
        if !component_is(&components[idx], "brain") {
            continue;
        }
        if idx + 2 >= components.len() {
            continue;
        }
        if let Component::Normal(id) = components[idx + 1] {
            if let Some(conv_id) = id
                .to_str()
                .filter(|s| !s.is_empty() && !matches!(*s, ".system_generated" | "logs"))
            {
                return (prefix_before(idx), Some(conv_id.to_string()));
            }
        }
    }

    // Fallback for non-standard test fixtures: parent directory name if not `.system_generated`/`logs`.
    let fallback_id = path
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .filter(|n| !matches!(*n, "logs" | ".system_generated" | "brain"))
        .map(str::to_string);
    (None, fallback_id)
}

#[derive(Debug, Default)]
struct SummaryRow {
    cwd: Option<String>,
    parent_conversation_id: Option<String>,
    nesting_depth: i64,
}

fn read_conversation_summary(app_data_dir: &Path, conversation_id: &str) -> Option<SummaryRow> {
    let db_path = app_data_dir.join("conversation_summaries.db");
    if !db_path.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let conn = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = conn.busy_timeout(Duration::from_millis(50));

    let row: Option<(String, String, i64)> = conn
        .query_row(
            "SELECT workspace_uris, parent_conversation_id, nesting_depth \
             FROM conversation_summaries WHERE conversation_id = ?1",
            [conversation_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .ok()
        .flatten();

    let (workspace_uris, parent, depth) = row?;
    let cwd = parse_first_workspace_uri(&workspace_uris);
    let parent_conversation_id = Some(parent.trim().to_string()).filter(|s| !s.is_empty());
    Some(SummaryRow {
        cwd,
        parent_conversation_id,
        nesting_depth: depth.max(0),
    })
}

/// Decodes the first local filesystem path from `workspace_uris` (a JSON array of `file://` URIs).
pub(crate) fn parse_first_workspace_uri(raw: &str) -> Option<String> {
    let uris: Vec<String> = serde_json::from_str(raw).ok()?;
    for uri in uris {
        if let Some(path) = file_uri_to_path(&uri) {
            return Some(path);
        }
    }
    None
}

fn file_uri_to_path(uri: &str) -> Option<String> {
    let trimmed = uri.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = if let Some(rest) = trimmed.strip_prefix("file://") {
        // RFC 8089 `file://` URIs:
        // - `file:///path` or `file:///C:/path`: empty authority (local path).
        // - `file://localhost/path` or `file://localhost/C:/path`: localhost authority (local path).
        // - `file://server/share/path`: remote authority -> Windows UNC `\\server\share\path`.
        let local_rest = if rest.starts_with('/') {
            Some(rest)
        } else if let Some((authority, _)) = rest.split_once('/') {
            authority
                .eq_ignore_ascii_case("localhost")
                .then(|| &rest[authority.len()..])
        } else {
            None
        };

        if let Some(local) = local_rest {
            let decoded = percent_decode(local);
            // Windows file URIs look like `/C:/path`; strip the leading slash before a drive letter.
            let bytes = decoded.as_bytes();
            if bytes.len() >= 3
                && bytes[0] == b'/'
                && bytes[1].is_ascii_alphabetic()
                && bytes[2] == b':'
            {
                decoded[1..].to_string()
            } else {
                decoded
            }
        } else {
            let decoded = percent_decode(rest);
            let unc_body = decoded.trim_start_matches(['/', '\\']);
            if unc_body.is_empty() {
                String::new()
            } else {
                format!(r"\\{}", unc_body.replace('/', r"\"))
            }
        }
    } else {
        trimmed.to_string()
    };
    let normalized = normalized.trim();
    (!normalized.is_empty()).then(|| normalized.to_string())
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn first_nonempty_str(records: &[Value], key: &str) -> Option<String> {
    records
        .iter()
        .filter_map(|r| r.get(key).and_then(Value::as_str))
        .map(str::trim)
        .find(|s| !s.is_empty())
        .map(str::to_string)
}

fn earliest_created_at(records: &[Value]) -> Option<i64> {
    records
        .iter()
        .filter_map(|r| {
            r.get("created_at")
                .or_else(|| r.get("timestamp"))
                .and_then(Value::as_str)
        })
        .filter_map(rfc3339_to_epoch_ms)
        .min()
}

/// Fallback working-directory hint when `conversation_summaries.db` is unavailable: picks the parent
/// directory of the first absolute file path touched by a file tool call.
fn infer_cwd_from_tool_paths(records: &[Value]) -> Option<String> {
    for record in records {
        if record_type(record) != Some("PLANNER_RESPONSE") {
            continue;
        }
        let Some(calls) = record.get("tool_calls").and_then(Value::as_array) else {
            continue;
        };
        for call in calls {
            let Some(raw) = arg_string(
                call.get("args"),
                &["Path", "AbsolutePath", "TargetFile", "File"],
            ) else {
                continue;
            };
            let path = Path::new(&raw);
            if path.is_absolute() {
                if let Some(parent) = path.parent().and_then(Path::to_str) {
                    if !parent.is_empty() && parent != "/" {
                        return Some(parent.to_string());
                    }
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_workspace_uri_and_parent_lineage_from_conversation_summaries_db() {
        let dir = tempfile::TempDir::new().unwrap();
        let db_path = dir.path().join("conversation_summaries.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                workspace_uris TEXT NOT NULL,
                parent_conversation_id TEXT NOT NULL DEFAULT '',
                nesting_depth INTEGER NOT NULL DEFAULT 0
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![
                "conv-child",
                r#"["file:///work/my%20repo"]"#,
                "conv-parent",
                1i64
            ],
        )
        .unwrap();
        drop(conn);

        let transcript = dir
            .path()
            .join("brain")
            .join("conv-child")
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");

        let records = [json!({
            "type": "USER_INPUT",
            "step_index": 0,
            "created_at": "2026-12-10T01:00:00.000Z"
        })];

        let meta = antigravity_session_fields(transcript.to_str().unwrap(), &records);
        assert_eq!(meta.fields.vendor_session_id, "conv-child");
        assert_eq!(meta.fields.cwd.as_deref(), Some("/work/my repo"));
        assert_eq!(meta.parent_conversation_id.as_deref(), Some("conv-parent"));
        assert_eq!(meta.agent_depth, 1);
        assert_eq!(meta.fields.vendor_started_at, Some(1_796_864_400_000));

        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            let moved = outside.path().join("other.db");
            std::fs::rename(&db_path, &moved).unwrap();
            std::os::unix::fs::symlink(moved, &db_path).unwrap();
            assert!(read_conversation_summary(dir.path(), "conv-child").is_none());
        }
    }

    #[test]
    fn falls_back_cleanly_when_summaries_db_is_missing() {
        let dir = tempfile::TempDir::new().unwrap();
        let src_dir = dir.path().join("src");
        let file_path = src_dir.join("lib.rs");
        let encoded_path = serde_json::to_string(file_path.to_str().unwrap()).unwrap();
        let records = [json!({
            "type": "PLANNER_RESPONSE",
            "step_index": 0,
            "created_at": "2026-12-10T01:00:00.000Z",
            "tool_calls": [
                { "name": "read_file", "args": { "Path": encoded_path } }
            ]
        })];

        let transcript = dir
            .path()
            .join("no-db")
            .join("brain")
            .join("conv-1")
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        let meta = antigravity_session_fields(transcript.to_str().unwrap(), &records);
        assert_eq!(meta.fields.vendor_session_id, "conv-1");
        assert_eq!(meta.fields.cwd.as_deref(), src_dir.to_str());
        assert_eq!(meta.parent_conversation_id, None);
        assert_eq!(meta.agent_depth, 0);
    }

    #[test]
    fn ancestor_directory_named_brain_does_not_collide_conversations() {
        let dir = tempfile::TempDir::new().unwrap();
        let app_data = dir
            .path()
            .join("home")
            .join("brain")
            .join(".gemini")
            .join("antigravity");
        std::fs::create_dir_all(&app_data).unwrap();
        let db_path = app_data.join("conversation_summaries.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                workspace_uris TEXT NOT NULL,
                parent_conversation_id TEXT NOT NULL DEFAULT '',
                nesting_depth INTEGER NOT NULL DEFAULT 0
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, '', 0)",
            rusqlite::params!["conv-a", r#"["file:///work/repo-a"]"#],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, '', 0)",
            rusqlite::params!["conv-b", r#"["file:///work/repo-b"]"#],
        )
        .unwrap();
        drop(conn);

        let transcript_a = app_data
            .join("brain")
            .join("conv-a")
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        let transcript_b = app_data
            .join("brain")
            .join("conv-b")
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");

        let meta_a = antigravity_session_fields(transcript_a.to_str().unwrap(), &[]);
        let meta_b = antigravity_session_fields(transcript_b.to_str().unwrap(), &[]);
        assert_eq!(meta_a.fields.vendor_session_id, "conv-a");
        assert_eq!(meta_a.fields.cwd.as_deref(), Some("/work/repo-a"));
        assert_eq!(meta_b.fields.vendor_session_id, "conv-b");
        assert_eq!(meta_b.fields.cwd.as_deref(), Some("/work/repo-b"));
    }

    #[test]
    fn decodes_windows_unc_and_posix_file_uris() {
        assert_eq!(
            file_uri_to_path("file:///C:/Users/dev/repo"),
            Some("C:/Users/dev/repo".to_string())
        );
        assert_eq!(
            file_uri_to_path("file://localhost/work/trace-flow"),
            Some("/work/trace-flow".to_string())
        );
        assert_eq!(
            file_uri_to_path("file://fileserver/share/my%20repo"),
            Some(r"\\fileserver\share\my repo".to_string())
        );
        assert_eq!(
            file_uri_to_path("file://localhostname/share/repo"),
            Some(r"\\localhostname\share\repo".to_string())
        );
        assert_eq!(
            file_uri_to_path("file://nas/設計/repo"),
            Some(r"\\nas\設計\repo".to_string())
        );
    }
}
