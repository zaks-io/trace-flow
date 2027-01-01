// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. Single-pass streaming parser for Antigravity `transcript.jsonl`.

//! Streaming Antigravity transcript parser.
//!
//! Reads an Antigravity `transcript.jsonl` line by line into compact typed state without retaining
//! raw `serde_json::Value` trees. Huge `GENERIC.content`, `PLANNER_RESPONSE.thinking`, and file
//! tool `Content`/`ReplacementContent` arguments are reduced or skipped on the single line where
//! they appear, while producing facts identical to [`crate::assemble::session_facts`].

use std::fmt;
use std::path::Path;

use collector_contracts::enums::{
    AgentEventStatus, AgentFileOperation, AgentMessageRole, CacheCoverage, PullRequestLinkEvidence,
    TokenCoverage,
};
use collector_contracts::envelope::AgentIngestFacts;
use collector_contracts::facts::{AgentFileEventFact, AgentMessageFact, AgentToolEventFact};
use serde::de::{Deserialize, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};

use crate::antigravity_records::{
    is_shell_tool, parse_exit_code, parse_header_created_at_ms, parse_header_duration_ms,
};
use crate::emit_pr_links::{parse_pr_links, PrLink};
use crate::lenient_de::{
    skip_value, trim_nonempty, FieldKey, FromJsonMap, LenientI64, LenientObj, LenientString,
    LenientVec,
};
use crate::paths::relativize_repo_path;
use crate::redaction::redact_field;
use crate::session_context::SessionContext;
use crate::stream_common::{
    ErrorTextOrPrepared, PrLinksOnly, PreparedCommand, PreparedError, StreamingPrLinks,
};
use crate::timestamp::rfc3339_to_epoch_ms;

/// Session metadata extracted from an Antigravity transcript stream.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct AntigravityStreamMeta {
    pub conversation_id: Option<String>,
    pub cwd: Option<String>,
    pub inferred_cwd: Option<String>,
    pub vendor_started_at: Option<i64>,
}

#[derive(Debug, Default)]
pub struct AntigravitySessionStream {
    meta: AntigravityStreamMeta,
    pos: usize,
    next_turn_index: i64,
    messages: Vec<PendingAgyMessage>,
    pending_batch: Option<PendingPlannerBatch>,
    tools: Vec<ResolvedAgyTool>,
    files: Vec<ResolvedAgyFile>,
    pr_links: StreamingPrLinks,
}

#[derive(Debug)]
struct PendingAgyMessage {
    role: AgentMessageRole,
    vendor_message_id: String,
    turn_index: i64,
    timestamp_ms: Option<i64>,
    model: String,
    input_tokens: Option<i64>,
    output_tokens: Option<i64>,
    cache_read_tokens: Option<i64>,
    reasoning_tokens: Option<i64>,
    is_subagent_spawn: bool,
}

#[derive(Debug)]
struct PendingPlannerBatch {
    message_id: String,
    planner_ts: Option<i64>,
    calls: Vec<Option<PendingAgyCall>>,
    next_idx: usize,
}

#[derive(Debug)]
struct PendingAgyCall {
    call_index: i64,
    tool_name: String,
    is_shell: bool,
    command: PreparedCommand,
    file_op: Option<AgentFileOperation>,
    file_path: Option<String>,
}

#[derive(Debug)]
struct ResolvedAgyTool {
    message_id: String,
    call_index: i64,
    event_at: Option<i64>,
    tool_name: String,
    command: PreparedCommand,
    status: AgentEventStatus,
    exit_code: Option<i64>,
    duration_ms: Option<i64>,
    error: PreparedError,
    dropped_mixed_output: bool,
}

#[derive(Debug)]
struct ResolvedAgyFile {
    message_id: String,
    call_index: i64,
    event_at: Option<i64>,
    operation: AgentFileOperation,
    raw_path: String,
}

impl AntigravitySessionStream {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn meta(&self) -> &AntigravityStreamMeta {
        &self.meta
    }

    pub fn push_line(&mut self, line: AntigravityLine) {
        let pos = self.pos;
        self.pos += 1;
        let Some(rec) = line.0 else {
            self.flush_pending_batch();
            return;
        };

        if self.meta.conversation_id.is_none() {
            self.meta.conversation_id = rec.conversation_id.as_deref().and_then(trim_nonempty);
        }
        if self.meta.cwd.is_none() {
            self.meta.cwd = rec.cwd.as_deref().and_then(trim_nonempty);
        }
        let created_at_ms = rec.created_at.as_deref().and_then(rfc3339_to_epoch_ms);
        let earliest_candidate =
            created_at_ms.or_else(|| rec.timestamp.as_deref().and_then(rfc3339_to_epoch_ms));
        if let Some(ts) = earliest_candidate {
            self.meta.vendor_started_at = Some(match self.meta.vendor_started_at {
                Some(prev) => prev.min(ts),
                None => ts,
            });
        }

        let kind = rec.record_type.as_deref();
        let event_id = match rec.step_index {
            Some(idx) => format!("step:{idx}"),
            None => format!("pos:{pos}"),
        };

        // Tool pairing state machine (mirrors `antigravity_records::paired_tool_calls`).
        match kind {
            Some("GENERIC") => {
                if let Some(mut content) = rec.content {
                    self.pr_links.push_links(
                        std::mem::take(&mut content.pr_links),
                        Some(&event_id),
                        created_at_ms,
                        PullRequestLinkEvidence::ToolOutput,
                    );
                    self.pair_generic_result(
                        created_at_ms,
                        rec.status.as_deref(),
                        rec.error,
                        Some(&content),
                    );
                } else {
                    self.pair_generic_result(created_at_ms, rec.status.as_deref(), rec.error, None);
                }
                return;
            }
            Some("SYSTEM_MESSAGE") => {
                // Interleaved system messages do not end a planner batch.
                return;
            }
            _ => {
                self.flush_pending_batch();
            }
        }

        match kind {
            Some("USER_INPUT") => {
                if let Some(content) = rec.content {
                    self.pr_links.push_links(
                        content.pr_links,
                        Some(&event_id),
                        created_at_ms,
                        PullRequestLinkEvidence::TranscriptRecord,
                    );
                }
                self.messages.push(PendingAgyMessage {
                    role: AgentMessageRole::User,
                    vendor_message_id: event_id,
                    turn_index: self.next_turn_index,
                    timestamp_ms: created_at_ms,
                    model: String::new(),
                    input_tokens: None,
                    output_tokens: None,
                    cache_read_tokens: None,
                    reasoning_tokens: None,
                    is_subagent_spawn: false,
                });
                self.next_turn_index += 1;
            }
            Some("PLANNER_RESPONSE") => {
                if let Some(content) = rec.content {
                    self.pr_links.push_links(
                        content.pr_links,
                        Some(&event_id),
                        created_at_ms,
                        PullRequestLinkEvidence::AssistantText,
                    );
                }
                if let Some(links) = rec.response_pr_links {
                    self.pr_links.push_links(
                        links,
                        Some(&event_id),
                        created_at_ms,
                        PullRequestLinkEvidence::AssistantText,
                    );
                }
                if let Some(links) = rec.text_pr_links {
                    self.pr_links.push_links(
                        links,
                        Some(&event_id),
                        created_at_ms,
                        PullRequestLinkEvidence::AssistantText,
                    );
                }

                let mut is_subagent_spawn = false;
                let mut pending_calls = Vec::new();
                if let Some(calls) = rec.tool_calls {
                    if !calls.is_empty() {
                        pending_calls.reserve(calls.len());
                        for (idx, call) in calls.into_iter().enumerate() {
                            if let Some(call) = call.0 {
                                if self.meta.inferred_cwd.is_none() {
                                    if let Some(raw) = call.cwd_path.as_deref() {
                                        let path = Path::new(raw);
                                        if path.is_absolute() {
                                            if let Some(parent) =
                                                path.parent().and_then(Path::to_str)
                                            {
                                                if !parent.is_empty() && parent != "/" {
                                                    self.meta.inferred_cwd =
                                                        Some(parent.to_string());
                                                }
                                            }
                                        }
                                    }
                                }
                                if let Some(name) = call.name.as_deref().filter(|n| !n.is_empty()) {
                                    if is_agy_subagent_spawn(name, call.swarm_action.as_deref()) {
                                        is_subagent_spawn = true;
                                    }
                                    let is_shell = is_shell_tool(name);
                                    let cmd = if is_shell {
                                        call.command.as_deref()
                                    } else {
                                        None
                                    };
                                    pending_calls.push(Some(PendingAgyCall {
                                        call_index: idx as i64,
                                        tool_name: name.to_string(),
                                        is_shell,
                                        command: PreparedCommand::from_shell(cmd),
                                        file_op: agy_file_operation(name),
                                        file_path: call.file_path,
                                    }));
                                } else {
                                    pending_calls.push(None);
                                }
                            } else {
                                pending_calls.push(None);
                            }
                        }
                    }
                }

                self.messages.push(PendingAgyMessage {
                    role: AgentMessageRole::Assistant,
                    vendor_message_id: event_id.clone(),
                    turn_index: self.next_turn_index,
                    timestamp_ms: created_at_ms,
                    model: rec.model.unwrap_or_default(),
                    input_tokens: rec.input_tokens.filter(|&v| v >= 0),
                    output_tokens: rec.output_tokens.filter(|&v| v >= 0),
                    cache_read_tokens: rec.cache_read_tokens.filter(|&v| v >= 0),
                    reasoning_tokens: rec.reasoning_tokens.filter(|&v| v >= 0),
                    is_subagent_spawn,
                });
                self.next_turn_index += 1;

                if !pending_calls.is_empty() {
                    self.pending_batch = Some(PendingPlannerBatch {
                        message_id: event_id,
                        planner_ts: created_at_ms,
                        calls: pending_calls,
                        next_idx: 0,
                    });
                }
            }
            _ => {}
        }
    }

    fn pair_generic_result(
        &mut self,
        result_ts: Option<i64>,
        raw_status: Option<&str>,
        raw_error: ErrorTextOrPrepared,
        result_content: Option<&AgyContentSummary>,
    ) {
        let Some(batch) = self.pending_batch.as_mut() else {
            return;
        };
        if batch.next_idx >= batch.calls.len() {
            return;
        }
        let idx = batch.next_idx;
        batch.next_idx += 1;
        let maybe_call = batch.calls[idx].take();
        let message_id = batch.message_id.clone();
        let planner_ts = batch.planner_ts;
        let exhausted = batch.next_idx >= batch.calls.len();
        if exhausted {
            self.pending_batch = None;
        }

        let Some(call) = maybe_call else {
            return;
        };

        let has_result_error = raw_error.is_some();
        let exit_code = if call.is_shell {
            result_content.and_then(|c| c.exit_code)
        } else {
            None
        };
        let duration_ms = result_content.and_then(|c| c.duration_ms);
        let status = classify_agy_status(raw_status, has_result_error, exit_code);
        let dropped_mixed_output = status == AgentEventStatus::Failure
            && call.is_shell
            && !has_result_error
            && result_content.is_some_and(|c| c.nonempty_trimmed);
        let event_at = result_ts
            .or_else(|| result_content.and_then(|c| c.header_created_at_ms))
            .or(planner_ts);

        let error = if status == AgentEventStatus::Failure {
            raw_error
                .into_prepared_failure()
                .unwrap_or_else(|| PreparedError::from_failure(None))
        } else {
            PreparedError::non_failure()
        };

        if let (Some(op), Some(path)) = (call.file_op, call.file_path) {
            self.files.push(ResolvedAgyFile {
                message_id: message_id.clone(),
                call_index: call.call_index,
                event_at,
                operation: op,
                raw_path: path,
            });
        }
        self.tools.push(ResolvedAgyTool {
            message_id,
            call_index: call.call_index,
            event_at,
            tool_name: call.tool_name,
            command: call.command,
            status,
            exit_code,
            duration_ms,
            error,
            dropped_mixed_output,
        });
    }

    fn flush_pending_batch(&mut self) {
        let Some(batch) = self.pending_batch.take() else {
            return;
        };
        for maybe_call in batch.calls.into_iter().skip(batch.next_idx) {
            let Some(call) = maybe_call else {
                continue;
            };
            if let (Some(op), Some(path)) = (call.file_op, call.file_path) {
                self.files.push(ResolvedAgyFile {
                    message_id: batch.message_id.clone(),
                    call_index: call.call_index,
                    event_at: batch.planner_ts,
                    operation: op,
                    raw_path: path,
                });
            }
            self.tools.push(ResolvedAgyTool {
                message_id: batch.message_id.clone(),
                call_index: call.call_index,
                event_at: batch.planner_ts,
                tool_name: call.tool_name,
                command: call.command,
                status: AgentEventStatus::Unknown,
                exit_code: None,
                duration_ms: None,
                error: PreparedError::non_failure(),
                dropped_mixed_output: false,
            });
        }
    }

    pub fn finish(mut self, ctx: &SessionContext) -> AgentIngestFacts {
        self.flush_pending_batch();
        let is_sidechain = ctx.agent_depth > 0;
        let parent_vendor_session_id = if is_sidechain {
            ctx.parent_vendor_session_id.clone()
        } else {
            String::new()
        };
        let repo_root = Path::new(&ctx.repo_root);

        let messages = self
            .messages
            .into_iter()
            .map(|m| {
                let event_at = m.timestamp_ms.or(ctx.vendor_started_at).unwrap_or(0);
                if m.role == AgentMessageRole::User {
                    AgentMessageFact {
                        parent_vendor_session_id: parent_vendor_session_id.clone(),
                        vendor_session_id: ctx.vendor_session_id.clone(),
                        vendor_message_id: Some(m.vendor_message_id),
                        turn_index: m.turn_index,
                        role: AgentMessageRole::User,
                        event_at,
                        model: String::new(),
                        input_tokens: 0,
                        output_tokens: 0,
                        cache_read_tokens: 0,
                        cache_creation_tokens: 0,
                        cache_creation_5m_tokens: 0,
                        cache_creation_1h_tokens: 0,
                        reasoning_tokens: 0,
                        token_coverage: TokenCoverage::Missing,
                        cache_coverage: CacheCoverage::Missing,
                        agent_depth: ctx.agent_depth,
                        is_subagent_spawn: false,
                        is_sidechain,
                        agent_id: ctx.agent_id.clone(),
                        normalized_git_remote: ctx.normalized_git_remote.clone(),
                        repo_path_fallback: ctx.repo_path_fallback.clone(),
                        git_branch: ctx.git_branch.clone(),
                        git_head_sha: ctx.git_head_sha.clone(),
                        vendor_started_at: ctx.vendor_started_at,
                        dropped_sensitive: 0,
                    }
                } else {
                    let has_any = m.input_tokens.is_some()
                        || m.output_tokens.is_some()
                        || m.cache_read_tokens.is_some()
                        || m.reasoning_tokens.is_some();
                    let token_coverage = if m.input_tokens.is_some() && m.output_tokens.is_some() {
                        TokenCoverage::Full
                    } else if has_any {
                        TokenCoverage::Partial
                    } else {
                        TokenCoverage::Missing
                    };
                    AgentMessageFact {
                        parent_vendor_session_id: parent_vendor_session_id.clone(),
                        vendor_session_id: ctx.vendor_session_id.clone(),
                        vendor_message_id: Some(m.vendor_message_id),
                        turn_index: m.turn_index,
                        role: AgentMessageRole::Assistant,
                        event_at,
                        model: m.model,
                        input_tokens: m.input_tokens.unwrap_or(0),
                        output_tokens: m.output_tokens.unwrap_or(0),
                        cache_read_tokens: m.cache_read_tokens.unwrap_or(0),
                        cache_creation_tokens: 0,
                        cache_creation_5m_tokens: 0,
                        cache_creation_1h_tokens: 0,
                        reasoning_tokens: m.reasoning_tokens.unwrap_or(0),
                        token_coverage,
                        cache_coverage: if m.cache_read_tokens.is_some() {
                            CacheCoverage::Full
                        } else {
                            CacheCoverage::Missing
                        },
                        agent_depth: ctx.agent_depth,
                        is_subagent_spawn: m.is_subagent_spawn,
                        is_sidechain,
                        agent_id: ctx.agent_id.clone(),
                        normalized_git_remote: ctx.normalized_git_remote.clone(),
                        repo_path_fallback: ctx.repo_path_fallback.clone(),
                        git_branch: ctx.git_branch.clone(),
                        git_head_sha: ctx.git_head_sha.clone(),
                        vendor_started_at: ctx.vendor_started_at,
                        dropped_sensitive: 0,
                    }
                }
            })
            .collect();

        let tool_events = self
            .tools
            .into_iter()
            .map(|t| {
                let is_navigation = t.command.is_navigation;
                let navigation_kind = t.command.navigation_kind;
                let navigation_hint_coverage = t.command.navigation_hint_coverage;
                let command_family = t.command.classification.family.clone();
                let command_program = t.command.classification.program.clone();
                let command_subcommand = t.command.classification.subcommand.clone();
                let command_excerpt = t.command.command_excerpt.clone();
                let (navigation_path_hint, navigation_pattern_hint, cmd_dropped) =
                    t.command.finish_hints(t.error.excerpt.len());
                let tool_use_id = format!("{}:call:{}", t.message_id, t.call_index);
                AgentToolEventFact {
                    vendor_session_id: ctx.vendor_session_id.clone(),
                    vendor_message_id: Some(t.message_id),
                    tool_use_id: Some(tool_use_id),
                    source_block_index: t.call_index,
                    event_at: t.event_at.or(ctx.vendor_started_at).unwrap_or(0),
                    tool_name: t.tool_name,
                    command_family,
                    command_program,
                    command_subcommand,
                    status: t.status,
                    error_category: t.error.category,
                    error_category_coverage: t.error.coverage,
                    exit_code: t.exit_code,
                    duration_ms: t.duration_ms,
                    is_navigation,
                    navigation_kind,
                    navigation_hint_coverage,
                    navigation_path_hint,
                    navigation_pattern_hint,
                    repo_relative_paths: Vec::new(),
                    extracted_provider: String::new(),
                    extracted_repo: String::new(),
                    extracted_pr_number: None,
                    command_excerpt,
                    error_excerpt: t.error.excerpt,
                    extracted_subagent_agent_id: String::new(),
                    extracted_subagent_model: String::new(),
                    extracted_subagent_input_tokens: 0,
                    extracted_subagent_output_tokens: 0,
                    extracted_subagent_cache_read_tokens: 0,
                    extracted_subagent_cache_creation_tokens: 0,
                    dropped_sensitive: cmd_dropped
                        + t.error.dropped
                        + i64::from(t.dropped_mixed_output),
                }
            })
            .collect();

        let file_events = self
            .files
            .into_iter()
            .map(|f| {
                let normalized = relativize_repo_path(repo_root, &f.raw_path);
                let redacted = redact_field(&normalized);
                AgentFileEventFact {
                    vendor_session_id: ctx.vendor_session_id.clone(),
                    vendor_message_id: Some(f.message_id),
                    source_block_index: f.call_index,
                    normalized_repo_path: redacted.value,
                    operation: f.operation,
                    event_at: f.event_at.or(ctx.vendor_started_at).unwrap_or(0),
                    dropped_sensitive: i64::from(redacted.dropped),
                }
            })
            .collect();

        let pull_request_links = self.pr_links.finish(ctx, None);

        AgentIngestFacts {
            messages,
            tool_events,
            file_events,
            capability_snapshots: Vec::new(),
            pull_request_links,
        }
    }
}

fn is_agy_subagent_spawn(name: &str, swarm_action: Option<&str>) -> bool {
    let lower = name.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "invoke_subagent" | "delegate_task" | "spawn_agent" | "run_workflow"
    ) {
        return true;
    }
    if lower == "swarm" {
        return swarm_action.is_some_and(|a| a.eq_ignore_ascii_case("add"));
    }
    false
}

fn agy_file_operation(tool_name: &str) -> Option<AgentFileOperation> {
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

fn classify_agy_status(
    raw_status: Option<&str>,
    has_result_error: bool,
    exit_code: Option<i64>,
) -> AgentEventStatus {
    if has_result_error {
        return AgentEventStatus::Failure;
    }
    match raw_status.unwrap_or("").to_ascii_uppercase().as_str() {
        "ERROR" | "FAILED" => AgentEventStatus::Failure,
        "DONE" | "COMPLETED" | "SUCCESS" => match exit_code {
            Some(code) if code != 0 => AgentEventStatus::Failure,
            _ => AgentEventStatus::Success,
        },
        _ => AgentEventStatus::Unknown,
    }
}

fn unwrap_quoted_arg(raw: &str) -> Option<String> {
    let unwrapped = if raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"') {
        serde_json::from_str::<String>(raw).unwrap_or_else(|_| raw.to_string())
    } else {
        raw.to_string()
    };
    trim_nonempty(&unwrapped)
}

// --- Lenient Antigravity line deserialization ---

pub struct AntigravityLine(Option<AntigravityRecord>);

impl<'de> Deserialize<'de> for AntigravityLine {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(AntigravityLine(
            LenientObj::<AntigravityRecord>::deserialize(deserializer)?.0,
        ))
    }
}

/// Compact summary extracted directly inside `visit_str` from Antigravity `content` strings
/// so multi-MB tool output / prompt bodies are never cloned.
struct AgyContentSummary {
    pr_links: Vec<PrLink>,
    nonempty_trimmed: bool,
    exit_code: Option<i64>,
    duration_ms: Option<i64>,
    header_created_at_ms: Option<i64>,
}

struct LenientAgyContent(Option<AgyContentSummary>);

impl<'de> Deserialize<'de> for LenientAgyContent {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = LenientAgyContent;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("antigravity content string")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(LenientAgyContent(Some(AgyContentSummary {
                    pr_links: parse_pr_links(v),
                    nonempty_trimmed: !v.trim().is_empty(),
                    exit_code: parse_exit_code(v),
                    duration_ms: parse_header_duration_ms(v),
                    header_created_at_ms: parse_header_created_at_ms(v),
                })))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(LenientAgyContent(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(LenientAgyContent(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(LenientAgyContent(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(LenientAgyContent(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(LenientAgyContent(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(LenientAgyContent(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(LenientAgyContent(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

#[derive(Default)]
struct AntigravityRecord {
    record_type: Option<String>,
    step_index: Option<i64>,
    conversation_id: Option<String>,
    cwd: Option<String>,
    created_at: Option<String>,
    timestamp: Option<String>,
    model: Option<String>,
    input_tokens: Option<i64>,
    output_tokens: Option<i64>,
    cache_read_tokens: Option<i64>,
    reasoning_tokens: Option<i64>,
    status: Option<String>,
    error: ErrorTextOrPrepared,
    content: Option<AgyContentSummary>,
    response_pr_links: Option<Vec<PrLink>>,
    text_pr_links: Option<Vec<PrLink>>,
    tool_calls: Option<Vec<LenientObj<AgyToolCall>>>,
}

impl FromJsonMap for AntigravityRecord {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut r = Self::default();
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "type" => r.record_type = map.next_value::<LenientString>()?.0,
                "step_index" => r.step_index = map.next_value::<LenientI64>()?.0,
                "conversation_id" => r.conversation_id = map.next_value::<LenientString>()?.0,
                "cwd" => r.cwd = map.next_value::<LenientString>()?.0,
                "created_at" => r.created_at = map.next_value::<LenientString>()?.0,
                "timestamp" => r.timestamp = map.next_value::<LenientString>()?.0,
                "model" => r.model = map.next_value::<LenientString>()?.0,
                "input_tokens" => r.input_tokens = map.next_value::<LenientI64>()?.0,
                "output_tokens" => r.output_tokens = map.next_value::<LenientI64>()?.0,
                "cache_read_tokens" => r.cache_read_tokens = map.next_value::<LenientI64>()?.0,
                "reasoning_tokens" => r.reasoning_tokens = map.next_value::<LenientI64>()?.0,
                "status" => r.status = map.next_value::<LenientString>()?.0,
                "error" => r.error = map.next_value::<ErrorTextOrPrepared>()?,
                "content" => r.content = map.next_value::<LenientAgyContent>()?.0,
                "response" => r.response_pr_links = map.next_value::<PrLinksOnly>()?.0,
                "text" => r.text_pr_links = map.next_value::<PrLinksOnly>()?.0,
                "tool_calls" => {
                    r.tool_calls = map.next_value::<LenientVec<LenientObj<AgyToolCall>>>()?.0
                }
                // Deliberately skips `thinking` and all other large fields.
                _ => skip_value(&mut map)?,
            }
        }
        Ok(r)
    }
}

struct AgyToolCall {
    name: Option<String>,
    command: Option<String>,
    file_path: Option<String>,
    cwd_path: Option<String>,
    swarm_action: Option<String>,
}

impl FromJsonMap for AgyToolCall {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut name = None;
        let mut args = None;
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "name" => name = map.next_value::<LenientString>()?.0,
                "args" => args = map.next_value::<LenientObj<AgyToolArgs>>()?.0,
                _ => skip_value(&mut map)?,
            }
        }
        let args = args.unwrap_or_default();
        Ok(Self {
            name,
            command: args.command(),
            file_path: args.file_path(),
            cwd_path: args.cwd_path(),
            swarm_action: args.action,
        })
    }
}

#[derive(Default)]
struct AgyToolArgs {
    command_line: Option<String>,
    command: Option<String>,
    cmd: Option<String>,
    path_cap: Option<String>,
    absolute_path: Option<String>,
    target_file: Option<String>,
    file: Option<String>,
    file_path: Option<String>,
    path_low: Option<String>,
    action: Option<String>,
}

impl AgyToolArgs {
    fn command(&self) -> Option<String> {
        self.command_line
            .clone()
            .or_else(|| self.command.clone())
            .or_else(|| self.cmd.clone())
    }

    fn cwd_path(&self) -> Option<String> {
        self.path_cap
            .clone()
            .or_else(|| self.absolute_path.clone())
            .or_else(|| self.target_file.clone())
            .or_else(|| self.file.clone())
    }

    fn file_path(&self) -> Option<String> {
        self.cwd_path()
            .or_else(|| self.file_path.clone())
            .or_else(|| self.path_low.clone())
    }
}

impl FromJsonMap for AgyToolArgs {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut a = Self::default();
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "CommandLine" => {
                    a.command_line = map
                        .next_value::<LenientString>()?
                        .0
                        .as_deref()
                        .and_then(unwrap_quoted_arg)
                }
                "command" => {
                    a.command = map
                        .next_value::<LenientString>()?
                        .0
                        .as_deref()
                        .and_then(unwrap_quoted_arg)
                }
                "cmd" => {
                    a.cmd = map
                        .next_value::<LenientString>()?
                        .0
                        .as_deref()
                        .and_then(unwrap_quoted_arg)
                }
                "Path" => {
                    a.path_cap = map
                        .next_value::<LenientString>()?
                        .0
                        .as_deref()
                        .and_then(unwrap_quoted_arg)
                }
                "AbsolutePath" => {
                    a.absolute_path = map
                        .next_value::<LenientString>()?
                        .0
                        .as_deref()
                        .and_then(unwrap_quoted_arg)
                }
                "TargetFile" => {
                    a.target_file = map
                        .next_value::<LenientString>()?
                        .0
                        .as_deref()
                        .and_then(unwrap_quoted_arg)
                }
                "File" => {
                    a.file = map
                        .next_value::<LenientString>()?
                        .0
                        .as_deref()
                        .and_then(unwrap_quoted_arg)
                }
                "file_path" => {
                    a.file_path = map
                        .next_value::<LenientString>()?
                        .0
                        .as_deref()
                        .and_then(unwrap_quoted_arg)
                }
                "path" => {
                    a.path_low = map
                        .next_value::<LenientString>()?
                        .0
                        .as_deref()
                        .and_then(unwrap_quoted_arg)
                }
                "action" => {
                    a.action = map
                        .next_value::<LenientString>()?
                        .0
                        .as_deref()
                        .and_then(unwrap_quoted_arg)
                }
                // Deliberately skips `Content`, `ReplacementContent`, `TargetContent`, etc.
                _ => skip_value(&mut map)?,
            }
        }
        Ok(a)
    }
}
