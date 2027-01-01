// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. Shared record decoding for Muse Code (`muse`) `session.jsonl` files.

//! Shared helpers for parsing Muse Code `session.jsonl` records.
//!
//! Muse appends versioned JSONL envelopes under `<muse_home>/sessions/YYYY/MM/DD/<session-id>/session.jsonl`:
//! - `seq`: monotonic per-session integer sequence number.
//! - `recorded_at`: Unix epoch timestamp in **microseconds** (e.g. `1796863843358805`).
//! - `stream`: `{ "kind": "session", "id": "<uuid>" }`.
//! - `payload_type`:
//!   - `"runtime.session.metadata"` -> `payload.record` (`workspace_root`, `provider_id`, `model_id`, `parent_session_id`, ...).
//!   - `"runtime.user_intent.accepted"` -> user prompt turn (`intent_id`, `model_messages`, `refill_blocks`).
//!   - `"runtime.session"` with `payload.kind == "run"` -> `payload.event` (`kind == "model_completed"`,
//!     `"goal_usage_attribution"`, `"assistant_message_committed"`, `"assistant_tool_calls_committed"`,
//!     `"tool_result_batch_committed"`, `"task_stream_linked"`, legacy tool events, and model changes).

use std::collections::HashMap;

use collector_contracts::enums::AgentEventStatus;
use serde_json::Value;

use crate::session_context::SessionContext;
use crate::timestamp::rfc3339_to_epoch_ms;

/// Converts a Muse numeric or RFC3339 timestamp to Unix epoch milliseconds.
/// Muse `recorded_at` is stored in microseconds (~1.79e15), while some nested fields may be
/// milliseconds (~1.79e12), nanoseconds (~1.79e18), seconds (~1.79e9), or RFC3339 strings.
pub fn muse_timestamp_ms(value: &Value) -> Option<i64> {
    if let Some(ts) = value.as_i64() {
        if ts <= 0 {
            return None;
        }
        return Some(if ts >= 100_000_000_000_000_000 {
            ts / 1_000_000
        } else if ts >= 100_000_000_000_000 {
            ts / 1_000
        } else if ts >= 100_000_000_000 {
            ts
        } else {
            ts.saturating_mul(1_000)
        });
    }
    value.as_str().and_then(rfc3339_to_epoch_ms)
}

/// Record timestamp in epoch ms from `recorded_at` or `timestamp`, falling back to `ctx.vendor_started_at`.
pub fn record_event_at(record: &Value, ctx: &SessionContext) -> i64 {
    record
        .get("recorded_at")
        .and_then(muse_timestamp_ms)
        .or_else(|| record.get("timestamp").and_then(muse_timestamp_ms))
        .or(ctx.vendor_started_at)
        .unwrap_or(0)
}

/// Record sequence number (`seq`) when present.
pub fn record_seq(record: &Value) -> Option<i64> {
    record.get("seq").and_then(Value::as_i64)
}

/// Deterministic event identifier for a Muse record, keyed on `seq` when present and falling back
/// to slice position.
pub fn record_event_id(record: &Value, pos: usize) -> String {
    match record_seq(record) {
        Some(seq) => format!("seq:{seq}"),
        None => format!("pos:{pos}"),
    }
}

/// Record `payload_type` discriminator.
pub fn payload_type(record: &Value) -> Option<&str> {
    record.get("payload_type").and_then(Value::as_str)
}

/// Returns the inner event object for a `runtime.session` (`payload.kind == "run"`) record, or a
/// direct event payload for `runtime.model.*` / `runtime.tool.*` records.
pub fn run_event(record: &Value) -> Option<&Value> {
    let pt = payload_type(record)?;
    let payload = record.get("payload")?;
    if pt == "runtime.session" {
        if let Some(event) = payload.get("event").filter(|v| v.is_object()) {
            return Some(event);
        }
        if payload.get("kind").and_then(Value::as_str).is_some() {
            return Some(payload);
        }
        return None;
    }
    if pt.starts_with("runtime.model.") || pt.starts_with("runtime.tool.") {
        return Some(payload);
    }
    None
}

/// Session-level `provider_id` recorded on `runtime.session.metadata` (e.g. `"meta"`, `"anthropic"`, `"openai"`).
pub fn session_provider_id(records: &[Value]) -> Option<&str> {
    for record in records {
        if payload_type(record) != Some("runtime.session.metadata") {
            continue;
        }
        if let Some(provider) = record
            .get("payload")
            .and_then(|p| p.get("record"))
            .and_then(|r| r.get("provider_id").or_else(|| r.get("provider")))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(provider);
        }
    }
    None
}

fn non_empty_str<'a>(obj: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(val) = obj
            .get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(val);
        }
    }
    None
}

/// Extracts a model identifier from metadata, model-change, request, or completion records.
pub fn extract_model_update(record: &Value) -> Option<&str> {
    const MODEL_KEYS: &[&str] = &["effective_model", "model_id", "modelId", "model"];
    let payload = record.get("payload")?;
    if let Some(rec) = payload.get("record") {
        if let Some(m) = non_empty_str(rec, MODEL_KEYS) {
            return Some(m);
        }
    }
    if let Some(event) = payload.get("event") {
        if let Some(m) = non_empty_str(event, MODEL_KEYS) {
            return Some(m);
        }
    }
    non_empty_str(payload, MODEL_KEYS)
}

/// Parses a tool's `args` / `arguments` / `raw_args` / `input` field into a non-empty JSON object
/// (decoding JSON strings when the runtime stored verbatim argument JSON text). Empty `{}` objects
/// are treated as missing (`None`) so later completion events can backfill real arguments.
pub fn parse_tool_args(obj: &Value) -> Option<Value> {
    for key in ["args", "arguments", "raw_args", "rawArgs", "input"] {
        let Some(val) = obj.get(key) else {
            continue;
        };
        if let Some(map) = val.as_object() {
            if !map.is_empty() {
                return Some(val.clone());
            }
            continue;
        }
        if let Some(s) = val.as_str() {
            if let Ok(parsed) = serde_json::from_str::<Value>(s) {
                if parsed.as_object().is_some_and(|map| !map.is_empty()) {
                    return Some(parsed);
                }
            }
        }
    }
    None
}

/// Fills missing or empty keys on `target` from `incoming` without overwriting populated values.
fn merge_tool_args(target: &mut Option<Value>, incoming: Option<Value>) {
    let Some(incoming) = incoming else {
        return;
    };
    let Some(existing) = target.as_mut() else {
        *target = Some(incoming);
        return;
    };
    if let (Some(dest), Some(src)) = (existing.as_object_mut(), incoming.as_object()) {
        for (key, value) in src {
            let missing_or_empty = match dest.get(key) {
                None | Some(Value::Null) => true,
                Some(Value::String(s)) => s.trim().is_empty(),
                _ => false,
            };
            if missing_or_empty {
                dest.insert(key.clone(), value.clone());
            }
        }
    }
}

/// True when a Muse record represents a model completion (either a nested `runtime.session` run
/// event with `kind == "model_completed"` or a direct `runtime.model.completed` record).
pub fn is_model_completed(record: &Value, event: &Value) -> bool {
    event
        .get("kind")
        .and_then(Value::as_str)
        .is_some_and(|k| k.eq_ignore_ascii_case("model_completed"))
        || payload_type(record) == Some("runtime.model.completed")
}

/// True when a Muse run event records provider, tool, or reminder usage attribution
/// (`kind == "goal_usage_attribution"`).
pub fn is_goal_usage_attribution(event: &Value) -> bool {
    event
        .get("kind")
        .and_then(Value::as_str)
        .is_some_and(|k| k.eq_ignore_ascii_case("goal_usage_attribution"))
}

/// Reads the first non-empty string value from `args` matching any candidate key.
pub fn arg_string(args: Option<&Value>, keys: &[&str]) -> Option<String> {
    let obj = args?.as_object()?;
    for key in keys {
        if let Some(val) = obj.get(*key).and_then(Value::as_str) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// True when a Muse tool executes or interacts with a shell command whose failed output is mixed
/// shell stdout/stderr rather than structured error metadata.
pub fn is_shell_tool(tool_name: &str) -> bool {
    matches!(
        tool_name.to_ascii_lowercase().as_str(),
        "bash" | "bash_input" | "shell" | "exec" | "exec_command" | "run_command" | "terminal"
    )
}

/// True when `tool_name` is a known built-in Muse runtime tool whose single-line `"tool failed:"`
/// error strings come from Muse itself rather than an arbitrary external MCP payload.
pub(crate) fn is_known_muse_builtin_tool(tool_name: &str) -> bool {
    is_shell_tool(tool_name)
        || matches!(
            tool_name.to_ascii_lowercase().as_str(),
            "read"
                | "read_file"
                | "view_file"
                | "edit"
                | "edit_file"
                | "replace"
                | "search_replace"
                | "write"
                | "write_file"
                | "create_file"
                | "delete_file"
                | "remove_file"
                | "apply_patch"
                | "patch"
                | "search"
                | "grep"
                | "grep_search"
                | "write_todos"
                | "read_skill"
                | "work_list"
                | "web_fetch"
                | "web_search"
        )
}

fn is_shell_result_envelope(obj: &Value) -> bool {
    obj.get("chunk_id").is_some()
        || obj.get("terminal_status").is_some()
        || obj.get("terminalStatus").is_some()
        || obj.get("execution_state").is_some()
        || obj.get("executionState").is_some()
        || obj.get("exit_code").is_some()
        || obj.get("exitCode").is_some()
}

/// One normalized tool invocation collected from Muse `session.jsonl` run events.
#[derive(Debug, Clone)]
pub struct MuseToolCall {
    pub event_id: String,
    pub tool_call_id: Option<String>,
    pub block_index: i64,
    pub event_at: i64,
    pub tool_name: String,
    pub args: Option<Value>,
    pub status: AgentEventStatus,
    pub exit_code: Option<i64>,
    pub duration_ms: Option<i64>,
    pub error_text: Option<String>,
    pub dropped_mixed_output: bool,
    pub output_text: Option<String>,
    /// True when committed in a multi-call batch so batch elapsed time is not attributed to each
    /// sibling tool individually.
    in_multi_call_batch: bool,
}

fn status_from_muse(event: &Value, exit_code: Option<i64>) -> AgentEventStatus {
    if let Some(is_error) = event
        .get("is_error")
        .or_else(|| event.get("isError"))
        .and_then(Value::as_bool)
    {
        return if is_error {
            AgentEventStatus::Failure
        } else {
            AgentEventStatus::Success
        };
    }
    let kind = event
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    if kind.contains("failed") || kind.contains("error") {
        return AgentEventStatus::Failure;
    }
    let raw_status = event
        .get("status")
        .or_else(|| event.get("outcome"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    match raw_status.as_str() {
        "completed" | "succeeded" | "success" | "ok" | "done" => match exit_code {
            Some(code) if code != 0 => AgentEventStatus::Failure,
            _ => AgentEventStatus::Success,
        },
        "failed" | "error" | "rejected" | "denied" | "timed_out" | "timedout" => {
            AgentEventStatus::Failure
        }
        "cancelled" | "canceled" | "in_progress" | "inprogress" | "running" => {
            AgentEventStatus::Unknown
        }
        "" => match exit_code {
            Some(0) => AgentEventStatus::Success,
            Some(_) => AgentEventStatus::Failure,
            None => {
                if kind.contains("completed")
                    || kind.contains("finished")
                    || kind.contains("result")
                {
                    AgentEventStatus::Success
                } else {
                    AgentEventStatus::Unknown
                }
            }
        },
        _ => AgentEventStatus::Unknown,
    }
}

fn extract_tool_call_id(obj: &Value) -> Option<String> {
    non_empty_str(obj, &["tool_call_id", "toolCallId", "call_id", "callId"]).map(str::to_string)
}

/// Items inside a `model_completed` `tool_calls` array may use `"id"` in addition to `"call_id"`.
fn extract_tool_call_item_id(item: &Value) -> Option<String> {
    extract_tool_call_id(item).or_else(|| non_empty_str(item, &["id"]).map(str::to_string))
}

fn extract_tool_name(obj: &Value) -> Option<String> {
    non_empty_str(obj, &["tool_name", "toolName", "name"]).map(str::to_string)
}

fn extract_exit_code(obj: &Value) -> Option<i64> {
    obj.get("exit_code")
        .or_else(|| obj.get("exitCode"))
        .and_then(Value::as_i64)
        .or_else(|| {
            obj.get("result")
                .and_then(|r| r.get("exit_code").or_else(|| r.get("exitCode")))
                .and_then(Value::as_i64)
        })
        .and_then(|code| i32::try_from(code).ok().map(i64::from))
}

fn extract_duration_ms(obj: &Value) -> Option<i64> {
    obj.get("duration_ms")
        .or_else(|| obj.get("durationMs"))
        .and_then(Value::as_i64)
        .and_then(|ms| u32::try_from(ms).ok().map(i64::from))
}

pub(crate) fn elapsed_duration_ms(start_ms: i64, end_ms: i64) -> Option<i64> {
    if start_ms <= 0 || end_ms <= start_ms {
        return None;
    }
    u32::try_from(end_ms - start_ms).ok().map(i64::from)
}

pub(crate) fn status_from_terminal_fields(
    terminal_status: Option<&str>,
    execution_state: Option<&str>,
    exit_code: Option<i64>,
    ok_flag: Option<bool>,
) -> AgentEventStatus {
    if let Some(raw) = terminal_status {
        match raw.to_ascii_lowercase().as_str() {
            "completed" | "succeeded" | "success" | "ok" | "done" => {
                return match exit_code {
                    Some(code) if code != 0 => AgentEventStatus::Failure,
                    _ => AgentEventStatus::Success,
                };
            }
            "failed" | "error" | "rejected" | "denied" | "timed_out" | "timedout" => {
                return AgentEventStatus::Failure;
            }
            "cancelled" | "canceled" | "in_progress" | "inprogress" | "running"
            | "background_running" => {
                return AgentEventStatus::Unknown;
            }
            _ => {}
        }
    }
    if let Some(raw) = execution_state {
        match raw.to_ascii_lowercase().as_str() {
            "running" | "background_running" | "in_progress" | "inprogress" | "pending" => {
                return AgentEventStatus::Unknown;
            }
            "failed" | "error" => return AgentEventStatus::Failure,
            "completed" | "succeeded" | "success" | "done" => {
                return match exit_code {
                    Some(code) if code != 0 => AgentEventStatus::Failure,
                    _ => AgentEventStatus::Success,
                };
            }
            _ => return AgentEventStatus::Unknown,
        }
    }
    if let Some(code) = exit_code {
        return if code == 0 {
            AgentEventStatus::Success
        } else {
            AgentEventStatus::Failure
        };
    }
    if let Some(ok) = ok_flag {
        return if ok {
            AgentEventStatus::Success
        } else {
            AgentEventStatus::Failure
        };
    }
    AgentEventStatus::Success
}

struct ParsedBatchToolResult {
    status: AgentEventStatus,
    exit_code: Option<i64>,
    duration_ms: Option<i64>,
    explicit_error: Option<String>,
    output_text: Option<String>,
    /// Text checked to detect withheld mixed stdout/stderr on failed shell calls without an
    /// explicit error diagnostic.
    mixed_output_for_drop_check: Option<String>,
}

pub(crate) fn starts_with_ascii_case(text: &str, prefix: &str) -> bool {
    text.get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
}

/// True when a malformed/truncated `{...` batch tool result still carries Muse's shell wrapper
/// keys alongside `"command"`, so PR-link scanning must skip the raw text rather than extracting
/// URLs from the echoed shell command.
pub(crate) fn looks_like_truncated_shell_wrapper(trimmed: &str) -> bool {
    trimmed.starts_with('{')
        && trimmed.contains("\"command\"")
        && (trimmed.contains("\"chunk_id\"")
            || trimmed.contains("\"terminal_status\"")
            || trimmed.contains("\"execution_state\"")
            || trimmed.contains("\"exit_code\""))
}

fn parse_batch_tool_result(item: &Value, tool_name: Option<&str>) -> ParsedBatchToolResult {
    let raw_output = extract_output_text(item);
    let item_exit_code = extract_exit_code(item);
    let item_duration_ms = extract_duration_ms(item);
    let item_explicit_error = extract_error_text(item);
    let item_is_error = item
        .get("is_error")
        .or_else(|| item.get("isError"))
        .and_then(Value::as_bool);

    let trimmed = raw_output.as_deref().map(str::trim).unwrap_or("");
    let is_shell = tool_name.is_some_and(is_shell_tool);
    let lower_tool = tool_name.map(str::to_ascii_lowercase);

    // Only parse JSON result payloads for recognized Muse runtime envelopes (shell tools and
    // `write_todos`). Arbitrary JSON returned by MCP tools, `web_fetch`, or `read_file` is
    // customer/external data and must never become failure metadata or `error_excerpt`.
    if trimmed.starts_with('{') {
        if is_shell {
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(trimmed) {
                let obj = Value::Object(map);
                if is_shell_result_envelope(&obj) {
                    let exit_code = extract_exit_code(&obj).or(item_exit_code);
                    let duration_ms = extract_duration_ms(&obj).or(item_duration_ms);
                    let terminal_status = non_empty_str(
                        &obj,
                        &["terminal_status", "terminalStatus", "status", "outcome"],
                    );
                    let execution_state =
                        non_empty_str(&obj, &["execution_state", "executionState"]);
                    let status = match item_is_error {
                        Some(true) => AgentEventStatus::Failure,
                        Some(false) => AgentEventStatus::Success,
                        None => status_from_terminal_fields(
                            terminal_status,
                            execution_state,
                            exit_code,
                            None,
                        ),
                    };
                    let explicit_error = item_explicit_error.or_else(|| {
                        non_empty_str(&obj, &["terminal_reason", "terminalReason"])
                            .map(str::to_string)
                    });
                    let mixed_output_for_drop_check = obj
                        .get("output")
                        .or_else(|| obj.get("stdout"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    return ParsedBatchToolResult {
                        status,
                        exit_code,
                        duration_ms,
                        explicit_error,
                        output_text: raw_output,
                        mixed_output_for_drop_check,
                    };
                }
            }
        } else if lower_tool.as_deref() == Some("write_todos") {
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(trimmed) {
                if let Some(ok) = map.get("ok").and_then(Value::as_bool) {
                    return ParsedBatchToolResult {
                        status: match item_is_error {
                            Some(true) => AgentEventStatus::Failure,
                            Some(false) => AgentEventStatus::Success,
                            None if ok => AgentEventStatus::Success,
                            None => AgentEventStatus::Failure,
                        },
                        exit_code: item_exit_code,
                        duration_ms: item_duration_ms,
                        explicit_error: item_explicit_error,
                        mixed_output_for_drop_check: None,
                        output_text: raw_output,
                    };
                }
            }
        }
    }

    if let Some(is_error) = item_is_error {
        return ParsedBatchToolResult {
            status: if is_error {
                AgentEventStatus::Failure
            } else {
                AgentEventStatus::Success
            },
            exit_code: item_exit_code,
            duration_ms: item_duration_ms,
            explicit_error: item_explicit_error,
            mixed_output_for_drop_check: is_shell.then(|| raw_output.clone()).flatten(),
            output_text: raw_output,
        };
    }

    // Muse built-in tool runtime errors are emitted as single-line `"tool failed: ..."` strings.
    // For `web_fetch`/`web_search`, never copy raw response text into `error_excerpt` because the
    // tool returns untrusted external content without a separate `is_error` flag; for MCP/unknown
    // tools, never scan payloads as runtime diagnostics.
    let single_line = !trimmed.is_empty() && !trimmed.contains('\n');
    if single_line {
        let (matched_builtin_error, allow_text_as_error) = match lower_tool.as_deref() {
            Some("web_fetch") => (
                starts_with_ascii_case(trimmed, "tool failed: web_fetch failed:"),
                false,
            ),
            Some("web_search") => (
                starts_with_ascii_case(trimmed, "tool failed: web_search failed:"),
                false,
            ),
            Some(name) if is_known_muse_builtin_tool(name) => {
                (starts_with_ascii_case(trimmed, "tool failed:"), true)
            }
            _ => (false, false),
        };
        if matched_builtin_error {
            let explicit_error = if allow_text_as_error {
                item_explicit_error.or_else(|| Some(trimmed.to_string()))
            } else {
                item_explicit_error
            };
            return ParsedBatchToolResult {
                status: AgentEventStatus::Failure,
                exit_code: item_exit_code,
                duration_ms: item_duration_ms,
                explicit_error,
                mixed_output_for_drop_check: is_shell.then(|| raw_output.clone()).flatten(),
                output_text: raw_output,
            };
        }
    }

    if lower_tool.as_deref() == Some("read_skill") && trimmed.starts_with("<read-skill-result") {
        let first_line = trimmed.lines().next().unwrap_or("");
        if first_line.contains("status=\"error\"") || first_line.contains("status='error'") {
            return ParsedBatchToolResult {
                status: AgentEventStatus::Failure,
                exit_code: item_exit_code,
                duration_ms: item_duration_ms,
                explicit_error: item_explicit_error,
                mixed_output_for_drop_check: None,
                output_text: raw_output,
            };
        }
    }

    let status = match item_exit_code {
        Some(code) if code != 0 => AgentEventStatus::Failure,
        _ => AgentEventStatus::Success,
    };
    ParsedBatchToolResult {
        status,
        exit_code: item_exit_code,
        duration_ms: item_duration_ms,
        explicit_error: item_explicit_error,
        mixed_output_for_drop_check: is_shell.then(|| raw_output.clone()).flatten(),
        output_text: raw_output,
    }
}

fn extract_output_text(obj: &Value) -> Option<String> {
    for key in ["output", "stdout", "result", "content", "text"] {
        if let Some(s) = obj.get(key).and_then(Value::as_str) {
            if !s.is_empty() {
                return Some(s.to_string());
            }
        }
    }
    None
}

fn extract_error_text(obj: &Value) -> Option<String> {
    for key in [
        "error",
        "error_message",
        "errorMessage",
        "stderr",
        "message",
    ] {
        if let Some(s) = obj.get(key).and_then(Value::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
        if let Some(msg) = obj
            .get(key)
            .and_then(|v| v.get("message"))
            .and_then(Value::as_str)
        {
            let trimmed = msg.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// Collects and correlates Muse tool calls with their completion/result events in document order.
pub fn collect_tool_calls(records: &[Value], ctx: &SessionContext) -> Vec<MuseToolCall> {
    let mut calls: Vec<MuseToolCall> = Vec::new();
    let mut index_by_call_id: HashMap<String, usize> = HashMap::new();

    for (pos, record) in records.iter().enumerate() {
        let Some(event) = run_event(record) else {
            continue;
        };
        let event_at = record_event_at(record, ctx);
        let event_id = record_event_id(record, pos);
        let kind = event
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();

        // 1. Model-emitted batch of tool calls attached to `model_completed`, direct
        //    `runtime.model.completed`, or `assistant_tool_calls_committed`.
        if is_model_completed(record, event) || kind == "assistant_tool_calls_committed" {
            if let Some(batch) = event.get("tool_calls").and_then(Value::as_array) {
                let in_multi_call_batch = batch.len() > 1;
                for (sub_idx, item) in batch.iter().enumerate() {
                    let Some(tool_name) = extract_tool_name(item) else {
                        continue;
                    };
                    let tool_call_id = extract_tool_call_item_id(item);
                    let parsed_args = parse_tool_args(item);
                    if let Some(ref cid) = tool_call_id {
                        if let Some(&existing_idx) = index_by_call_id.get(cid) {
                            merge_tool_args(&mut calls[existing_idx].args, parsed_args);
                            continue;
                        }
                    }
                    let idx = calls.len();
                    if let Some(ref cid) = tool_call_id {
                        index_by_call_id.insert(cid.clone(), idx);
                    }
                    calls.push(MuseToolCall {
                        event_id: event_id.clone(),
                        tool_call_id,
                        block_index: sub_idx as i64,
                        event_at,
                        tool_name,
                        args: parsed_args,
                        status: AgentEventStatus::Unknown,
                        exit_code: None,
                        duration_ms: None,
                        error_text: None,
                        dropped_mixed_output: false,
                        output_text: None,
                        in_multi_call_batch,
                    });
                }
            }
            continue;
        }

        // 2. Start/request event for a single tool call.
        if matches!(
            kind.as_str(),
            "tool_call_requested" | "tool_started" | "tool_call_started" | "tool_invoked"
        ) {
            let Some(tool_name) = extract_tool_name(event) else {
                continue;
            };
            let tool_call_id = extract_tool_call_id(event);
            let parsed_args = parse_tool_args(event);
            if let Some(ref cid) = tool_call_id {
                if let Some(&existing_idx) = index_by_call_id.get(cid) {
                    merge_tool_args(&mut calls[existing_idx].args, parsed_args);
                    continue;
                }
            }
            let idx = calls.len();
            if let Some(ref cid) = tool_call_id {
                index_by_call_id.insert(cid.clone(), idx);
            }
            calls.push(MuseToolCall {
                event_id,
                tool_call_id,
                // Single-call records carry a unique `event_id` (`seq:<n>`), so record-local
                // `block_index = 0` stays invariant even when earlier records gain facts later.
                block_index: 0,
                event_at,
                tool_name,
                args: parsed_args,
                status: AgentEventStatus::Unknown,
                exit_code: None,
                duration_ms: None,
                error_text: None,
                dropped_mixed_output: false,
                output_text: None,
                in_multi_call_batch: false,
            });
            continue;
        }

        // 3. Completion/result event: merge into the matching started call when correlated by id,
        //    otherwise emit a standalone tool call if the completion carries a tool name.
        if matches!(
            kind.as_str(),
            "tool_completed"
                | "tool_call_completed"
                | "tool_finished"
                | "tool_result"
                | "tool_failed"
                | "tool_call_failed"
                | "tool_execution"
        ) {
            let tool_call_id = extract_tool_call_id(event);
            let exit_code = extract_exit_code(event);
            let duration_ms = extract_duration_ms(event);
            let status = status_from_muse(event, exit_code);
            let output_text = extract_output_text(event);
            let explicit_error = extract_error_text(event);
            let parsed_args = parse_tool_args(event);

            if let Some(ref cid) = tool_call_id {
                if let Some(&existing_idx) = index_by_call_id.get(cid) {
                    let entry = &mut calls[existing_idx];
                    // Never fall back to mixed `output`/`stdout` for `error_text` (even for shell
                    // tools, stdout can include arbitrary customer data). Record mixed output
                    // withheld on failed shell calls so `dropped_sensitive` reflects the drop.
                    let error_text = (status == AgentEventStatus::Failure)
                        .then_some(explicit_error)
                        .flatten();
                    let dropped_mixed_output = status == AgentEventStatus::Failure
                        && is_shell_tool(&entry.tool_name)
                        && error_text.is_none()
                        && output_text.as_deref().is_some_and(|s| !s.trim().is_empty());
                    entry.status = status;
                    if exit_code.is_some() {
                        entry.exit_code = exit_code;
                    }
                    if duration_ms.is_some() {
                        entry.duration_ms = duration_ms;
                    } else if let Some(elapsed) = elapsed_duration_ms(entry.event_at, event_at) {
                        entry.duration_ms = Some(elapsed);
                    }
                    merge_tool_args(&mut entry.args, parsed_args);
                    if error_text.is_some() {
                        entry.error_text = error_text;
                    }
                    if dropped_mixed_output {
                        entry.dropped_mixed_output = true;
                    }
                    if output_text.is_some() {
                        entry.output_text = output_text;
                    }
                    continue;
                }
            }

            let Some(tool_name) = extract_tool_name(event) else {
                continue;
            };
            let error_text = (status == AgentEventStatus::Failure)
                .then_some(explicit_error)
                .flatten();
            let dropped_mixed_output = status == AgentEventStatus::Failure
                && is_shell_tool(&tool_name)
                && error_text.is_none()
                && output_text.as_deref().is_some_and(|s| !s.trim().is_empty());
            let idx = calls.len();
            if let Some(ref cid) = tool_call_id {
                index_by_call_id.insert(cid.clone(), idx);
            }
            calls.push(MuseToolCall {
                event_id,
                tool_call_id,
                block_index: 0,
                event_at,
                tool_name,
                args: parsed_args,
                status,
                exit_code,
                duration_ms,
                error_text,
                dropped_mixed_output,
                output_text,
                in_multi_call_batch: false,
            });
            continue;
        }

        // 4. Batched tool results (`tool_result_batch_committed`): correlate each result item by
        //    `tool_call_id` into its committed tool call without leaking shell stdout or external
        //    tool payloads into errors.
        if kind == "tool_result_batch_committed" {
            let Some(results) = event.get("results").and_then(Value::as_array) else {
                continue;
            };
            let single_result_batch = results.len() == 1;
            for (sub_idx, item) in results.iter().enumerate() {
                let tool_call_id = extract_tool_call_id(item);
                let parsed_args = parse_tool_args(item);

                if let Some(ref cid) = tool_call_id {
                    if let Some(&existing_idx) = index_by_call_id.get(cid) {
                        let entry = &mut calls[existing_idx];
                        let parsed = parse_batch_tool_result(item, Some(&entry.tool_name));
                        let error_text = (parsed.status == AgentEventStatus::Failure)
                            .then_some(parsed.explicit_error)
                            .flatten();
                        let dropped_mixed_output = parsed.status == AgentEventStatus::Failure
                            && is_shell_tool(&entry.tool_name)
                            && error_text.is_none()
                            && parsed
                                .mixed_output_for_drop_check
                                .as_deref()
                                .is_some_and(|s| !s.trim().is_empty());
                        entry.status = parsed.status;
                        if parsed.exit_code.is_some() {
                            entry.exit_code = parsed.exit_code;
                        }
                        if parsed.duration_ms.is_some() {
                            entry.duration_ms = parsed.duration_ms;
                        } else if single_result_batch && !entry.in_multi_call_batch {
                            if let Some(elapsed) = elapsed_duration_ms(entry.event_at, event_at) {
                                entry.duration_ms = Some(elapsed);
                            }
                        }
                        merge_tool_args(&mut entry.args, parsed_args);
                        if error_text.is_some() {
                            entry.error_text = error_text;
                        }
                        if dropped_mixed_output {
                            entry.dropped_mixed_output = true;
                        }
                        if parsed.output_text.is_some() {
                            entry.output_text = parsed.output_text;
                        }
                        continue;
                    }
                }

                let Some(tool_name) = extract_tool_name(item) else {
                    continue;
                };
                let parsed = parse_batch_tool_result(item, Some(&tool_name));
                let error_text = (parsed.status == AgentEventStatus::Failure)
                    .then_some(parsed.explicit_error)
                    .flatten();
                let dropped_mixed_output = parsed.status == AgentEventStatus::Failure
                    && is_shell_tool(&tool_name)
                    && error_text.is_none()
                    && parsed
                        .mixed_output_for_drop_check
                        .as_deref()
                        .is_some_and(|s| !s.trim().is_empty());
                let idx = calls.len();
                if let Some(ref cid) = tool_call_id {
                    index_by_call_id.insert(cid.clone(), idx);
                }
                calls.push(MuseToolCall {
                    event_id: event_id.clone(),
                    tool_call_id,
                    block_index: sub_idx as i64,
                    event_at,
                    tool_name,
                    args: parsed_args,
                    status: parsed.status,
                    exit_code: parsed.exit_code,
                    duration_ms: parsed.duration_ms,
                    error_text,
                    dropped_mixed_output,
                    output_text: parsed.output_text,
                    in_multi_call_batch: !single_result_batch,
                });
            }
        }
    }

    calls
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn converts_microsecond_millisecond_second_and_rfc3339_timestamps() {
        assert_eq!(
            muse_timestamp_ms(&json!(1_796_863_843_358_805i64)),
            Some(1_796_863_843_358)
        );
        assert_eq!(
            muse_timestamp_ms(&json!(1_796_863_843_358i64)),
            Some(1_796_863_843_358)
        );
        assert_eq!(
            muse_timestamp_ms(&json!(1_796_863_843i64)),
            Some(1_796_863_843_000)
        );
        assert_eq!(
            muse_timestamp_ms(&json!("2026-12-10T01:00:00.000Z")),
            Some(1_796_864_400_000)
        );
    }
}
