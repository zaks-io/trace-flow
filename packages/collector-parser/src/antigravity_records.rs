// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. Shared record decoding and PLANNER_RESPONSE -> GENERIC tool pairing
// for Antigravity (`agy` / ACP / IDE / App 2.0) `transcript.jsonl` files.

//! Shared helpers for parsing Antigravity `transcript.jsonl` records.
//!
//! Antigravity writes one JSONL record per conversation step under
//! `<app_data_dir>/brain/<conversation_id>/.system_generated/logs/transcript.jsonl`:
//! - `USER_INPUT`: explicit user prompt.
//! - `PLANNER_RESPONSE`: model response carrying `model`, `input_tokens` (uncached),
//!   `cache_read_tokens`, `output_tokens` (includes reasoning), optional `thinking`/`content`,
//!   and optional `tool_calls` array.
//! - `GENERIC`: tool-execution result steps emitted immediately after a `PLANNER_RESPONSE` in
//!   the same order as its `tool_calls`. Carries `status` (`DONE` / `ERROR` / `RUNNING`), optional
//!   `error`, and `content` (which begins with `Created At:` / `Completed At:` headers and for
//!   `run_command` includes `Command exited with code <N>.`).
//! - `CHECKPOINT` / `SYSTEM_MESSAGE`: compaction checkpoints and async notifications.

use collector_contracts::enums::AgentEventStatus;
use serde_json::Value;

use crate::session_context::SessionContext;
use crate::timestamp::rfc3339_to_epoch_ms;

/// Record `type` discriminator (`USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC`, ...).
pub fn record_type(record: &Value) -> Option<&str> {
    record.get("type").and_then(Value::as_str)
}

/// Stable step index recorded on each Antigravity transcript step.
pub fn step_index(record: &Value) -> Option<i64> {
    record.get("step_index").and_then(Value::as_i64)
}

/// Deterministic event identifier for an Antigravity record, keyed on `step_index` when present
/// and falling back to the record's slice position.
pub fn step_event_id(record: &Value, record_pos: usize) -> String {
    match step_index(record) {
        Some(idx) => format!("step:{idx}"),
        None => format!("pos:{record_pos}"),
    }
}

/// Record timestamp in epoch ms from `created_at`, falling back to `ctx.vendor_started_at` or `0`.
pub fn record_event_at(record: &Value, ctx: &SessionContext) -> i64 {
    record
        .get("created_at")
        .and_then(Value::as_str)
        .and_then(rfc3339_to_epoch_ms)
        .or(ctx.vendor_started_at)
        .unwrap_or(0)
}

/// Antigravity frequently serializes scalar entries inside `tool_calls[].args` as JSON-encoded
/// string values (for example `{"Path": "\"/repo/src/lib.rs\""}`). Unwrap one layer of JSON string
/// quoting when present while leaving normal strings untouched.
pub fn unwrap_arg_string(value: &Value) -> Option<String> {
    let raw = value.as_str()?;
    if raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"') {
        if let Ok(unwrapped) = serde_json::from_str::<String>(raw) {
            return Some(unwrapped);
        }
    }
    Some(raw.to_string())
}

/// Reads the first present string argument from `args` matching any candidate key.
pub fn arg_string(args: Option<&Value>, keys: &[&str]) -> Option<String> {
    let obj = args?.as_object()?;
    for key in keys {
        if let Some(val) = obj.get(*key).and_then(unwrap_arg_string) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// One tool call from a `PLANNER_RESPONSE` paired with its corresponding `GENERIC` result step
/// when present.
#[derive(Debug, Clone)]
pub struct PairedAntigravityTool<'a> {
    pub message_id: String,
    pub call_index: i64,
    pub event_at: i64,
    pub tool_name: &'a str,
    pub args: Option<&'a Value>,
    pub status: AgentEventStatus,
    pub exit_code: Option<i64>,
    pub duration_ms: Option<i64>,
    pub error_text: Option<&'a str>,
    pub result_content: Option<&'a str>,
}

/// Pairs every tool call on every `PLANNER_RESPONSE` with the immediately following `GENERIC`
/// result steps emitted in tool-call order.
pub fn paired_tool_calls<'a>(
    records: &'a [Value],
    ctx: &SessionContext,
) -> Vec<PairedAntigravityTool<'a>> {
    let mut paired = Vec::new();
    let mut i = 0usize;

    while i < records.len() {
        let record = &records[i];
        if record_type(record) != Some("PLANNER_RESPONSE") {
            i += 1;
            continue;
        }
        let Some(calls) = record.get("tool_calls").and_then(Value::as_array) else {
            i += 1;
            continue;
        };
        if calls.is_empty() {
            i += 1;
            continue;
        }

        let message_id = step_event_id(record, i);
        let planner_at = record_event_at(record, ctx);

        // Collect contiguous GENERIC result steps immediately following this PLANNER_RESPONSE.
        let mut results: Vec<&'a Value> = Vec::new();
        let mut j = i + 1;
        while j < records.len() && results.len() < calls.len() {
            match record_type(&records[j]) {
                Some("GENERIC") => {
                    results.push(&records[j]);
                    j += 1;
                }
                // Async system notifications can interleave without ending this planner batch.
                Some("SYSTEM_MESSAGE") => {
                    j += 1;
                }
                _ => break,
            }
        }

        for (call_idx, call) in calls.iter().enumerate() {
            let Some(tool_name) = call
                .get("name")
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
            else {
                continue;
            };
            let args = call.get("args");
            let result = results.get(call_idx).copied();
            let result_content = result
                .and_then(|r| r.get("content"))
                .and_then(Value::as_str);
            let result_error = result
                .and_then(|r| r.get("error"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let exit_code = result_content.and_then(parse_exit_code);
            let duration_ms = result_content.and_then(parse_header_duration_ms);
            let status = classify_result_status(result, result_error, exit_code);
            let error_text = if status == AgentEventStatus::Failure {
                result_error.or(result_content)
            } else {
                None
            };
            let event_at = result
                .map(|r| record_event_at(r, ctx))
                .filter(|&ts| ts > 0)
                .unwrap_or(planner_at);

            paired.push(PairedAntigravityTool {
                message_id: message_id.clone(),
                call_index: call_idx as i64,
                event_at,
                tool_name,
                args,
                status,
                exit_code,
                duration_ms,
                error_text,
                result_content,
            });
        }

        i += 1;
    }

    paired
}

/// True when a `PLANNER_RESPONSE` invokes a subagent / delegated worker tool.
pub fn is_subagent_spawn_call(call: &Value) -> bool {
    let Some(name) = call.get("name").and_then(Value::as_str) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "invoke_subagent" | "delegate_task" | "spawn_agent" | "run_workflow"
    ) {
        return true;
    }
    if lower == "swarm" {
        return arg_string(call.get("args"), &["action"])
            .is_some_and(|action| action.eq_ignore_ascii_case("add"));
    }
    false
}

fn classify_result_status(
    result: Option<&Value>,
    result_error: Option<&str>,
    exit_code: Option<i64>,
) -> AgentEventStatus {
    let Some(result) = result else {
        return AgentEventStatus::Unknown;
    };
    if result_error.is_some() {
        return AgentEventStatus::Failure;
    }
    let raw_status = result
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_uppercase();
    match raw_status.as_str() {
        "ERROR" | "FAILED" => AgentEventStatus::Failure,
        "DONE" | "COMPLETED" | "SUCCESS" => match exit_code {
            Some(code) if code != 0 => AgentEventStatus::Failure,
            _ => AgentEventStatus::Success,
        },
        _ => AgentEventStatus::Unknown,
    }
}

/// Parses `Command exited with code <N>.` from Antigravity `GENERIC` command result content.
pub fn parse_exit_code(content: &str) -> Option<i64> {
    for line in content.lines() {
        let trimmed = line.trim();
        for prefix in [
            "Command exited with code ",
            "Exited with code ",
            "Exit code: ",
        ] {
            if let Some(rest) = trimmed.strip_prefix(prefix) {
                let digits: String = rest
                    .chars()
                    .take_while(|c| c.is_ascii_digit() || *c == '-')
                    .collect();
                if let Ok(code) = digits.parse::<i64>() {
                    return Some(code);
                }
            }
        }
    }
    None
}

/// Parses `Created At: <RFC3339>` and `Completed At: <RFC3339>` headers emitted at the top of
/// Antigravity `GENERIC` tool result content, returning elapsed milliseconds.
pub fn parse_header_duration_ms(content: &str) -> Option<i64> {
    let mut created_ms = None;
    let mut completed_ms = None;
    for line in content.lines().take(12) {
        if let Some(rest) = line.strip_prefix("Created At:") {
            created_ms = rfc3339_to_epoch_ms(rest.trim());
        } else if let Some(rest) = line.strip_prefix("Completed At:") {
            completed_ms = rfc3339_to_epoch_ms(rest.trim());
        }
        if created_ms.is_some() && completed_ms.is_some() {
            break;
        }
    }
    let (start, end) = (created_ms?, completed_ms?);
    Some((end - start).max(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn unwraps_json_quoted_arg_strings_and_keeps_plain_strings() {
        assert_eq!(
            unwrap_arg_string(&json!("\"/work/repo/src/lib.rs\"")),
            Some("/work/repo/src/lib.rs".to_string())
        );
        assert_eq!(
            unwrap_arg_string(&json!("git status --short")),
            Some("git status --short".to_string())
        );
    }

    #[test]
    fn parses_exit_code_and_header_duration() {
        let content = "Created At: 2026-12-10T01:00:00.000Z\nCompleted At: 2026-12-10T01:00:02.350Z\n\nCommand exited with code 2.\n";
        assert_eq!(parse_exit_code(content), Some(2));
        assert_eq!(parse_header_duration_ms(content), Some(2350));
    }
}
