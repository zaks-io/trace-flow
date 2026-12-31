// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. Single-pass streaming parser for Muse Code `session.jsonl`.

//! Streaming Muse Code transcript parser.
//!
//! Reads a Muse `session.jsonl` line by line into compact typed state without retaining raw
//! `serde_json::Value` trees. Large message/output/diff bodies are scanned for PR links or reduced
//! on the single line where they appear, while producing facts identical to
//! [`crate::assemble::session_facts`].

use std::collections::HashMap;
use std::fmt;
use std::path::Path;

use collector_contracts::enums::{
    AgentEventStatus, AgentFileOperation, AgentMessageRole, AgentToolErrorCategory,
    AgentToolErrorCoverage, CacheCoverage, PullRequestLinkEvidence, TokenCoverage,
};
use collector_contracts::envelope::AgentIngestFacts;
use collector_contracts::facts::{AgentFileEventFact, AgentMessageFact, AgentToolEventFact};
use serde::de::{Deserialize, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};

use crate::emit_pr_links::{parse_pr_links, PrLink};
use crate::lenient_de::{
    skip_value, trim_nonempty, FieldKey, FromJsonMap, LenientBool, LenientI64, LenientObj,
    LenientString, LenientVec,
};
use crate::muse_records::is_shell_tool;
use crate::paths::relativize_repo_path;
use crate::redaction::redact_field;
use crate::session_context::SessionContext;
use crate::stream_common::{
    ErrorTextOrPrepared, PrLinksAndNonEmpty, PreparedCommand, PreparedError, StreamingPrLinks,
};
use crate::timestamp::rfc3339_to_epoch_ms;

const PATCH_BLOCK_STRIDE: i64 = 10_000;

/// Session metadata extracted from a Muse `session.jsonl` stream.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct MuseStreamMeta {
    pub stream_id: Option<String>,
    pub cwd: Option<String>,
    pub git_branch: Option<String>,
    pub parent_session_id: Option<String>,
    pub raw_depth: i64,
    pub vendor_started_at: Option<i64>,
}

#[derive(Debug, Default)]
pub struct MuseSessionStream {
    meta: MuseStreamMeta,
    provider_id: Option<String>,
    pos: usize,
    active_model: String,
    next_turn_index: i64,
    messages: Vec<PendingMuseMessage>,
    tool_calls: Vec<PendingMuseToolCall>,
    index_by_call_id: HashMap<String, usize>,
    pr_links: StreamingPrLinks,
}

#[derive(Debug)]
struct PendingMuseMessage {
    role: AgentMessageRole,
    vendor_message_id: String,
    turn_index: i64,
    timestamp_ms: Option<i64>,
    model: String,
    usage: Option<RawMuseUsage>,
    is_subagent_spawn: bool,
}

#[derive(Debug, Default, Clone, Copy)]
struct RawMuseUsage {
    input_tokens: Option<i64>,
    output_tokens: Option<i64>,
    cache_read: Option<i64>,
    cache_creation: Option<i64>,
    reasoning: Option<i64>,
    prompt_tokens: Option<i64>,
}

impl RawMuseUsage {
    fn is_empty(&self) -> bool {
        self.input_tokens.is_none()
            && self.output_tokens.is_none()
            && self.cache_read.is_none()
            && self.cache_creation.is_none()
            && self.reasoning.is_none()
            && self.prompt_tokens.is_none()
    }
}

/// Per-key state preserving exact `muse_records::merge_tool_args` + `arg_string` semantics:
/// missing/null/blank slots accept later values, non-string non-null values block overwrites
/// without producing a string, and canonical alias precedence runs after all merges complete.
#[derive(Debug, Default, Clone)]
enum ArgSlot<T> {
    #[default]
    MissingOrEmpty,
    NonString,
    Present(T),
}

impl<T> ArgSlot<T> {
    fn merge_from(&mut self, incoming: Self) {
        if matches!(self, Self::MissingOrEmpty) {
            *self = incoming;
        }
    }

    fn as_ref(&self) -> Option<&T> {
        match self {
            Self::Present(v) => Some(v),
            Self::MissingOrEmpty | Self::NonString => None,
        }
    }
}

#[derive(Debug, Default, Clone)]
struct CompactMuseArgs {
    /// `["command", "cmd", "command_line", "commandLine", "commandText"]`
    commands: [ArgSlot<String>; 5],
    /// `["file_path", "filePath", "path", "target_file", "targetFile"]`
    file_paths: [ArgSlot<String>; 5],
    /// `["patch", "input", "diff"]`
    patches: [ArgSlot<Vec<(AgentFileOperation, String)>>; 3],
}

impl CompactMuseArgs {
    fn merge_from(&mut self, incoming: CompactMuseArgs) {
        for (dst, src) in self.commands.iter_mut().zip(incoming.commands) {
            dst.merge_from(src);
        }
        for (dst, src) in self.file_paths.iter_mut().zip(incoming.file_paths) {
            dst.merge_from(src);
        }
        for (dst, src) in self.patches.iter_mut().zip(incoming.patches) {
            dst.merge_from(src);
        }
    }

    fn command(&self) -> Option<&str> {
        self.commands
            .iter()
            .find_map(|s| s.as_ref().map(String::as_str))
    }

    fn file_path(&self) -> Option<&str> {
        self.file_paths
            .iter()
            .find_map(|s| s.as_ref().map(String::as_str))
    }

    fn patch_ops(&self) -> Option<&[(AgentFileOperation, String)]> {
        self.patches
            .iter()
            .find_map(|s| s.as_ref().map(Vec::as_slice))
    }
}

#[derive(Debug)]
struct PendingMuseToolCall {
    event_id: String,
    tool_call_id: Option<String>,
    block_index: i64,
    timestamp_ms: Option<i64>,
    tool_name: String,
    args: CompactMuseArgs,
    status: AgentEventStatus,
    exit_code: Option<i64>,
    duration_ms: Option<i64>,
    fallback_completion_ts: Option<Option<i64>>,
    error: Option<PreparedError>,
    dropped_mixed_output: bool,
}

impl MuseSessionStream {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn meta(&self) -> &MuseStreamMeta {
        &self.meta
    }

    pub fn push_line(&mut self, line: MuseLine) {
        let pos = self.pos;
        self.pos += 1;
        let Some(rec) = line.0 else {
            return;
        };

        if self.meta.stream_id.is_none() {
            self.meta.stream_id = rec.stream_id.as_deref().and_then(trim_nonempty);
        }
        let timestamp_ms = rec.recorded_at.or(rec.timestamp);
        if let Some(ts) = timestamp_ms {
            self.meta.vendor_started_at = Some(match self.meta.vendor_started_at {
                Some(prev) => prev.min(ts),
                None => ts,
            });
        }

        if let Some(payload) = rec.payload.as_ref() {
            if let Some(model) = payload.model_update() {
                self.active_model = model.to_string();
            }
        }

        let Some(pt) = rec.payload_type.as_deref() else {
            return;
        };
        let event_id = match rec.seq {
            Some(seq) => format!("seq:{seq}"),
            None => format!("pos:{pos}"),
        };

        // Emit `runtime.user_intent.accepted` turns based on `payload_type` alone (matching
        // `emit_muse::muse_message_facts`), even when `payload` is missing, null, or non-object.
        if pt == "runtime.user_intent.accepted" {
            if let Some(payload) = rec.payload {
                self.pr_links.push_links(
                    payload.user_intent_pr_links,
                    Some(&event_id),
                    timestamp_ms,
                    PullRequestLinkEvidence::TranscriptRecord,
                );
            }
            self.messages.push(PendingMuseMessage {
                role: AgentMessageRole::User,
                vendor_message_id: event_id,
                turn_index: self.next_turn_index,
                timestamp_ms,
                model: String::new(),
                usage: None,
                is_subagent_spawn: false,
            });
            self.next_turn_index += 1;
            return;
        }

        let Some(payload) = rec.payload else {
            return;
        };

        if pt == "runtime.session.metadata" {
            if let Some(meta_rec) = payload.record {
                if self.meta.cwd.is_none() {
                    self.meta.cwd = meta_rec.cwd();
                }
                if self.meta.git_branch.is_none() {
                    self.meta.git_branch = meta_rec.git_branch();
                }
                if self.meta.parent_session_id.is_none() {
                    self.meta.parent_session_id = meta_rec.parent_session_id();
                }
                if self.meta.raw_depth == 0 {
                    self.meta.raw_depth = meta_rec.depth();
                }
                if self.provider_id.is_none() {
                    self.provider_id = meta_rec.provider_id();
                }
            }
            return;
        }

        let direct_model = payload.model_update().map(str::to_string);
        let mut event = if pt == "runtime.session" {
            if let Some(ev) = payload.event {
                ev
            } else if payload.direct_event.kind.is_some() {
                payload.direct_event
            } else {
                return;
            }
        } else if pt.starts_with("runtime.model.") || pt.starts_with("runtime.tool.") {
            payload.direct_event
        } else {
            return;
        };

        let kind = event.kind.as_deref().unwrap_or("").to_ascii_lowercase();
        let is_model_done = kind == "model_completed" || pt == "runtime.model.completed";

        if is_model_done {
            self.pr_links.push_links(
                std::mem::take(&mut event.assistant_pr_links),
                Some(&event_id),
                timestamp_ms,
                PullRequestLinkEvidence::AssistantText,
            );
            let mut spawns = false;
            let prompt_tokens = event.prompt_tokens();
            if let Some(batch) = event.tool_calls {
                for (sub_idx, item) in batch.into_iter().enumerate() {
                    let Some(item) = item.0 else {
                        continue;
                    };
                    if item.spawn_name().is_some_and(is_muse_subagent_spawn_name) {
                        spawns = true;
                    }
                    let Some(tool_name) = item.name().map(str::to_string) else {
                        continue;
                    };
                    let tool_call_id = item.call_id();
                    let parsed_args = item.args.unwrap_or_default();
                    if let Some(ref cid) = tool_call_id {
                        if let Some(&existing_idx) = self.index_by_call_id.get(cid) {
                            self.tool_calls[existing_idx].args.merge_from(parsed_args);
                            continue;
                        }
                    }
                    let idx = self.tool_calls.len();
                    if let Some(ref cid) = tool_call_id {
                        self.index_by_call_id.insert(cid.clone(), idx);
                    }
                    self.tool_calls.push(PendingMuseToolCall {
                        event_id: event_id.clone(),
                        tool_call_id,
                        block_index: sub_idx as i64,
                        timestamp_ms,
                        tool_name,
                        args: parsed_args,
                        status: AgentEventStatus::Unknown,
                        exit_code: None,
                        duration_ms: None,
                        fallback_completion_ts: None,
                        error: None,
                        dropped_mixed_output: false,
                    });
                }
            }
            let mut usage = event.usage.unwrap_or_default();
            if let Some(prompt) = prompt_tokens {
                usage.prompt_tokens = Some(prompt);
            }
            let model = direct_model.unwrap_or_else(|| self.active_model.clone());
            self.messages.push(PendingMuseMessage {
                role: AgentMessageRole::Assistant,
                vendor_message_id: event_id,
                turn_index: self.next_turn_index,
                timestamp_ms,
                model,
                usage: (!usage.is_empty()).then_some(usage),
                is_subagent_spawn: spawns,
            });
            self.next_turn_index += 1;
            return;
        }

        if matches!(
            kind.as_str(),
            "tool_completed" | "tool_call_completed" | "tool_finished" | "tool_result"
        ) {
            for links in event.take_output_pr_links_in_order() {
                self.pr_links.push_links(
                    links,
                    Some(&event_id),
                    timestamp_ms,
                    PullRequestLinkEvidence::ToolOutput,
                );
            }
        }

        if matches!(
            kind.as_str(),
            "tool_call_requested" | "tool_started" | "tool_call_started" | "tool_invoked"
        ) {
            let Some(tool_name) = event.tool_name() else {
                return;
            };
            let tool_call_id = event.tool_call_id();
            let parsed_args = event.args.unwrap_or_default();
            if let Some(ref cid) = tool_call_id {
                if let Some(&existing_idx) = self.index_by_call_id.get(cid) {
                    self.tool_calls[existing_idx].args.merge_from(parsed_args);
                    return;
                }
            }
            let idx = self.tool_calls.len();
            if let Some(ref cid) = tool_call_id {
                self.index_by_call_id.insert(cid.clone(), idx);
            }
            self.tool_calls.push(PendingMuseToolCall {
                event_id,
                tool_call_id,
                block_index: 0,
                timestamp_ms,
                tool_name,
                args: parsed_args,
                status: AgentEventStatus::Unknown,
                exit_code: None,
                duration_ms: None,
                fallback_completion_ts: None,
                error: None,
                dropped_mixed_output: false,
            });
            return;
        }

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
            let tool_call_id = event.tool_call_id();
            let exit_code = event.exit_code();
            let duration_ms = event.duration_ms();
            let status =
                status_from_muse_fields(event.is_error(), &kind, event.status_str(), exit_code);
            let has_nonempty_output = event.has_nonempty_first_output();
            let fallback_tool_name = event.tool_name();
            let parsed_args = event.args.take().unwrap_or_default();
            let explicit_error = event.take_first_error();

            if let Some(ref cid) = tool_call_id {
                if let Some(&existing_idx) = self.index_by_call_id.get(cid) {
                    let entry = &mut self.tool_calls[existing_idx];
                    let prepared_err = (status == AgentEventStatus::Failure)
                        .then(|| explicit_error.into_prepared_failure())
                        .flatten();
                    let dropped_mixed = status == AgentEventStatus::Failure
                        && is_shell_tool(&entry.tool_name)
                        && prepared_err.is_none()
                        && has_nonempty_output;
                    entry.status = status;
                    if exit_code.is_some() {
                        entry.exit_code = exit_code;
                    }
                    if duration_ms.is_some() {
                        entry.duration_ms = duration_ms;
                        entry.fallback_completion_ts = None;
                    } else {
                        entry.fallback_completion_ts = Some(timestamp_ms);
                    }
                    entry.args.merge_from(parsed_args);
                    if let Some(err) = prepared_err {
                        entry.error = Some(err);
                    }
                    if dropped_mixed {
                        entry.dropped_mixed_output = true;
                    }
                    return;
                }
            }

            let Some(tool_name) = fallback_tool_name else {
                return;
            };
            let error = (status == AgentEventStatus::Failure)
                .then(|| explicit_error.into_prepared_failure())
                .flatten();
            let dropped_mixed = status == AgentEventStatus::Failure
                && is_shell_tool(&tool_name)
                && error.is_none()
                && has_nonempty_output;
            let idx = self.tool_calls.len();
            if let Some(ref cid) = tool_call_id {
                self.index_by_call_id.insert(cid.clone(), idx);
            }
            self.tool_calls.push(PendingMuseToolCall {
                event_id,
                tool_call_id,
                block_index: 0,
                timestamp_ms,
                tool_name,
                args: parsed_args,
                status,
                exit_code,
                duration_ms,
                fallback_completion_ts: None,
                error,
                dropped_mixed_output: dropped_mixed,
            });
        }
    }

    pub fn finish(self, ctx: &SessionContext) -> AgentIngestFacts {
        let provider_is_anthropic = self
            .provider_id
            .as_deref()
            .is_some_and(|p| p.to_ascii_lowercase().contains("anthropic"));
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
                    let (
                        input_tokens,
                        output_tokens,
                        cache_read_tokens,
                        cache_creation_tokens,
                        reasoning_tokens,
                        token_coverage,
                        cache_coverage,
                    ) = finalize_muse_usage(m.usage, provider_is_anthropic);
                    AgentMessageFact {
                        parent_vendor_session_id: parent_vendor_session_id.clone(),
                        vendor_session_id: ctx.vendor_session_id.clone(),
                        vendor_message_id: Some(m.vendor_message_id),
                        turn_index: m.turn_index,
                        role: AgentMessageRole::Assistant,
                        event_at,
                        model: m.model,
                        input_tokens,
                        output_tokens,
                        cache_read_tokens,
                        cache_creation_tokens,
                        cache_creation_5m_tokens: 0,
                        cache_creation_1h_tokens: 0,
                        reasoning_tokens,
                        token_coverage,
                        cache_coverage,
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

        let mut tool_events = Vec::with_capacity(self.tool_calls.len());
        let mut file_events = Vec::new();
        for call in self.tool_calls {
            let event_at = call.timestamp_ms.or(ctx.vendor_started_at).unwrap_or(0);
            let duration_ms = call
                .fallback_completion_ts
                .and_then(|comp| {
                    let comp_at = comp.or(ctx.vendor_started_at).unwrap_or(0);
                    (comp_at > event_at && event_at > 0).then_some(comp_at - event_at)
                })
                .or(call.duration_ms);

            // File facts (mirrors `emit_muse_files::muse_file_facts`).
            let lower_name = call.tool_name.to_ascii_lowercase();
            if lower_name == "apply_patch" || lower_name == "patch" {
                if let Some(ops) = call.args.patch_ops() {
                    for (patch_idx, (operation, raw_path)) in ops.iter().enumerate() {
                        let normalized = relativize_repo_path(repo_root, raw_path);
                        let redacted = redact_field(&normalized);
                        file_events.push(AgentFileEventFact {
                            vendor_session_id: ctx.vendor_session_id.clone(),
                            vendor_message_id: Some(call.event_id.clone()),
                            source_block_index: call
                                .block_index
                                .saturating_mul(PATCH_BLOCK_STRIDE)
                                .saturating_add(patch_idx as i64),
                            normalized_repo_path: redacted.value,
                            operation: *operation,
                            event_at,
                            dropped_sensitive: i64::from(redacted.dropped),
                        });
                    }
                }
            } else if let Some(operation) = muse_file_operation(&lower_name) {
                if let Some(raw_path) = call.args.file_path() {
                    let normalized = relativize_repo_path(repo_root, raw_path);
                    let redacted = redact_field(&normalized);
                    file_events.push(AgentFileEventFact {
                        vendor_session_id: ctx.vendor_session_id.clone(),
                        vendor_message_id: Some(call.event_id.clone()),
                        source_block_index: call.block_index.saturating_mul(PATCH_BLOCK_STRIDE),
                        normalized_repo_path: redacted.value,
                        operation,
                        event_at,
                        dropped_sensitive: i64::from(redacted.dropped),
                    });
                }
            }

            // Tool fact (mirrors `emit_muse_tools::muse_tool_facts`).
            let cmd = if is_shell_tool(&call.tool_name) {
                call.args.command()
            } else {
                None
            };
            let prepared_cmd = PreparedCommand::from_shell(cmd);
            let mut err = match call.error {
                Some(e) => e,
                None if call.status == AgentEventStatus::Failure => {
                    PreparedError::from_failure(None)
                }
                None => PreparedError::non_failure(),
            };
            // Reference `classify_tool_error` classifies against final status (returning
            // `Unknown/NotApplicable` for non-failures) while still redacting/capping any
            // previously retained `error_text`.
            if call.status != AgentEventStatus::Failure {
                err.category = AgentToolErrorCategory::Unknown;
                err.coverage = AgentToolErrorCoverage::NotApplicable;
            }
            let is_navigation = prepared_cmd.is_navigation;
            let navigation_kind = prepared_cmd.navigation_kind;
            let navigation_hint_coverage = prepared_cmd.navigation_hint_coverage;
            let command_family = prepared_cmd.classification.family.clone();
            let command_program = prepared_cmd.classification.program.clone();
            let command_subcommand = prepared_cmd.classification.subcommand.clone();
            let command_excerpt = prepared_cmd.command_excerpt.clone();
            let (navigation_path_hint, navigation_pattern_hint, cmd_dropped) =
                prepared_cmd.finish_hints(err.excerpt.len());
            tool_events.push(AgentToolEventFact {
                vendor_session_id: ctx.vendor_session_id.clone(),
                vendor_message_id: Some(call.event_id),
                tool_use_id: call.tool_call_id,
                source_block_index: call.block_index,
                event_at,
                tool_name: call.tool_name,
                command_family,
                command_program,
                command_subcommand,
                status: call.status,
                error_category: err.category,
                error_category_coverage: err.coverage,
                exit_code: call.exit_code,
                duration_ms,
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
                error_excerpt: err.excerpt,
                extracted_subagent_agent_id: String::new(),
                extracted_subagent_model: String::new(),
                extracted_subagent_input_tokens: 0,
                extracted_subagent_output_tokens: 0,
                extracted_subagent_cache_read_tokens: 0,
                extracted_subagent_cache_creation_tokens: 0,
                dropped_sensitive: cmd_dropped + err.dropped + i64::from(call.dropped_mixed_output),
            });
        }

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

fn finalize_muse_usage(
    usage: Option<RawMuseUsage>,
    provider_is_anthropic: bool,
) -> (i64, i64, i64, i64, i64, TokenCoverage, CacheCoverage) {
    let Some(u) = usage else {
        return (
            0,
            0,
            0,
            0,
            0,
            TokenCoverage::Missing,
            CacheCoverage::Missing,
        );
    };
    let cache_read_val = u.cache_read.unwrap_or(0);
    let cache_creation_val = u.cache_creation.unwrap_or(0);
    let (uncached_input, input_complete) = if let Some(total_prompt) = u.prompt_tokens {
        let cache_total = cache_read_val.saturating_add(cache_creation_val);
        if total_prompt >= cache_total {
            (total_prompt - cache_total, true)
        } else {
            (0, false)
        }
    } else if provider_is_anthropic {
        match u.input_tokens {
            Some(input) => (input, true),
            None => (0, false),
        }
    } else {
        match u.input_tokens {
            Some(input) if input >= cache_read_val => (input - cache_read_val, true),
            Some(_) | None => (0, false),
        }
    };
    let token_coverage = if input_complete && u.output_tokens.is_some() {
        TokenCoverage::Full
    } else {
        TokenCoverage::Partial
    };
    let cache_coverage = if u.cache_read.is_some() || u.cache_creation.is_some() {
        CacheCoverage::Full
    } else {
        CacheCoverage::Missing
    };
    (
        uncached_input,
        u.output_tokens.unwrap_or(0),
        cache_read_val,
        cache_creation_val,
        u.reasoning.unwrap_or(0),
        token_coverage,
        cache_coverage,
    )
}

fn is_muse_subagent_spawn_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("subagent")
        || lower == "spawn_agent"
        || lower == "delegate_task"
        || lower == "agent"
}

fn muse_file_operation(lower_name: &str) -> Option<AgentFileOperation> {
    match lower_name {
        "read" | "read_file" | "view_file" => Some(AgentFileOperation::Read),
        "edit" | "edit_file" | "replace" | "search_replace" => Some(AgentFileOperation::Edit),
        "write" | "write_file" => Some(AgentFileOperation::Write),
        "create_file" => Some(AgentFileOperation::Create),
        "delete_file" | "remove_file" => Some(AgentFileOperation::Delete),
        _ => None,
    }
}

fn muse_patch_operations(patch: &str) -> Vec<(AgentFileOperation, String)> {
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

fn status_from_muse_fields(
    is_error: Option<bool>,
    kind: &str,
    raw_status: Option<&str>,
    exit_code: Option<i64>,
) -> AgentEventStatus {
    if let Some(err) = is_error {
        return if err {
            AgentEventStatus::Failure
        } else {
            AgentEventStatus::Success
        };
    }
    if kind.contains("failed") || kind.contains("error") {
        return AgentEventStatus::Failure;
    }
    match raw_status.unwrap_or("").to_ascii_lowercase().as_str() {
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

// --- Lenient Muse line deserialization ---

pub struct MuseLine(Option<MuseRecord>);

impl<'de> Deserialize<'de> for MuseLine {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(MuseLine(
            LenientObj::<MuseRecord>::deserialize(deserializer)?.0,
        ))
    }
}

#[derive(Default)]
struct MuseRecord {
    seq: Option<i64>,
    recorded_at: Option<i64>,
    timestamp: Option<i64>,
    stream_id: Option<String>,
    payload_type: Option<String>,
    payload: Option<MusePayload>,
}

impl FromJsonMap for MuseRecord {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut r = Self::default();
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "seq" => r.seq = map.next_value::<LenientI64>()?.0,
                "recorded_at" => r.recorded_at = map.next_value::<MuseTs>()?.0,
                "timestamp" => r.timestamp = map.next_value::<MuseTs>()?.0,
                "stream" => {
                    r.stream_id = map
                        .next_value::<LenientObj<StreamIdObj>>()?
                        .0
                        .and_then(|s| s.0)
                }
                "payload_type" => r.payload_type = map.next_value::<LenientString>()?.0,
                "payload" => r.payload = map.next_value::<LenientObj<MusePayload>>()?.0,
                _ => skip_value(&mut map)?,
            }
        }
        Ok(r)
    }
}

struct MuseTs(Option<i64>);

impl<'de> Deserialize<'de> for MuseTs {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = MuseTs;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("muse timestamp")
            }
            fn visit_i64<E>(self, ts: i64) -> Result<Self::Value, E> {
                if ts <= 0 {
                    return Ok(MuseTs(None));
                }
                let ms = if ts >= 100_000_000_000_000_000 {
                    ts / 1_000_000
                } else if ts >= 100_000_000_000_000 {
                    ts / 1_000
                } else if ts >= 100_000_000_000 {
                    ts
                } else {
                    ts.saturating_mul(1_000)
                };
                Ok(MuseTs(Some(ms)))
            }
            fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Self::Value, E> {
                match i64::try_from(v) {
                    Ok(ts) => self.visit_i64(ts),
                    Err(_) => Ok(MuseTs(None)),
                }
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(MuseTs(rfc3339_to_epoch_ms(v)))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(MuseTs(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(MuseTs(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(MuseTs(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(MuseTs(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(MuseTs(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

struct StreamIdObj(Option<String>);

impl FromJsonMap for StreamIdObj {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut id = None;
        while let Some(key) = map.next_key::<FieldKey>()? {
            if key.as_str() == "id" {
                id = map.next_value::<LenientString>()?.0;
            } else {
                skip_value(&mut map)?;
            }
        }
        Ok(Self(id))
    }
}

#[derive(Default)]
struct MuseModelSlots {
    effective_model: Option<String>,
    model_id: Option<String>,
    model_id_camel: Option<String>,
    model: Option<String>,
}

impl MuseModelSlots {
    fn best(&self) -> Option<&str> {
        [
            self.effective_model.as_deref(),
            self.model_id.as_deref(),
            self.model_id_camel.as_deref(),
            self.model.as_deref(),
        ]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|s| !s.is_empty())
    }
}

#[derive(Default)]
struct MusePayload {
    record: Option<MuseMetaRecord>,
    event: Option<MuseEvent>,
    direct_event: MuseEvent,
    user_intent_pr_links: Vec<PrLink>,
}

impl MusePayload {
    fn model_update(&self) -> Option<&str> {
        self.record
            .as_ref()
            .and_then(|r| r.models.best())
            .or_else(|| self.event.as_ref().and_then(|e| e.models.best()))
            .or_else(|| self.direct_event.models.best())
    }
}

impl FromJsonMap for MusePayload {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut p = Self::default();
        let mut intent_text = Vec::new();
        let mut intent_prompt = Vec::new();
        let mut intent_model_msgs = Vec::new();
        let mut intent_refill = Vec::new();
        let mut direct_event = MuseEvent::default();

        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "record" => p.record = map.next_value::<LenientObj<MuseMetaRecord>>()?.0,
                "event" => p.event = map.next_value::<LenientObj<MuseEvent>>()?.0,
                "prompt" => intent_prompt = map.next_value::<MuseTextFragments>()?.links,
                "model_messages" => {
                    intent_model_msgs = map.next_value::<MuseTextFragments>()?.links
                }
                "refill_blocks" => intent_refill = map.next_value::<MuseTextFragments>()?.links,
                "text" => {
                    let frags = map.next_value::<MuseTextFragments>()?;
                    direct_event.out_text = frags.top_str;
                    intent_text = frags.links.clone();
                    direct_event.assistant_text = frags.links;
                }
                other => direct_event.accept_field(other, &mut map)?,
            }
        }
        p.user_intent_pr_links.extend(intent_text);
        p.user_intent_pr_links.extend(intent_prompt);
        p.user_intent_pr_links.extend(intent_model_msgs);
        p.user_intent_pr_links.extend(intent_refill);
        direct_event.finalize();
        p.direct_event = direct_event;
        Ok(p)
    }
}

#[derive(Default)]
struct MuseMetaRecord {
    workspace_root: Option<String>,
    workspace_root_camel: Option<String>,
    cwd: Option<String>,
    git_branch: Option<String>,
    git_branch_camel: Option<String>,
    branch: Option<String>,
    parent_session_id: Option<String>,
    parent_session_id_camel: Option<String>,
    parent_thread_id: Option<String>,
    parent_thread_id_camel: Option<String>,
    nesting_depth: Option<i64>,
    agent_depth: Option<i64>,
    depth: Option<i64>,
    provider_id: Option<String>,
    provider: Option<String>,
    models: MuseModelSlots,
}

impl MuseMetaRecord {
    fn first_of(opts: &[Option<&str>]) -> Option<String> {
        opts.iter().copied().flatten().find_map(trim_nonempty)
    }

    fn cwd(&self) -> Option<String> {
        Self::first_of(&[
            self.workspace_root.as_deref(),
            self.workspace_root_camel.as_deref(),
            self.cwd.as_deref(),
        ])
    }

    fn git_branch(&self) -> Option<String> {
        Self::first_of(&[
            self.git_branch.as_deref(),
            self.git_branch_camel.as_deref(),
            self.branch.as_deref(),
        ])
    }

    fn parent_session_id(&self) -> Option<String> {
        Self::first_of(&[
            self.parent_session_id.as_deref(),
            self.parent_session_id_camel.as_deref(),
            self.parent_thread_id.as_deref(),
            self.parent_thread_id_camel.as_deref(),
        ])
    }

    fn depth(&self) -> i64 {
        self.nesting_depth
            .or(self.agent_depth)
            .or(self.depth)
            .unwrap_or(0)
    }

    fn provider_id(&self) -> Option<String> {
        Self::first_of(&[self.provider_id.as_deref(), self.provider.as_deref()])
    }
}

impl FromJsonMap for MuseMetaRecord {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut r = Self::default();
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "workspace_root" => r.workspace_root = map.next_value::<LenientString>()?.0,
                "workspaceRoot" => r.workspace_root_camel = map.next_value::<LenientString>()?.0,
                "cwd" => r.cwd = map.next_value::<LenientString>()?.0,
                "git_branch" => r.git_branch = map.next_value::<LenientString>()?.0,
                "gitBranch" => r.git_branch_camel = map.next_value::<LenientString>()?.0,
                "branch" => r.branch = map.next_value::<LenientString>()?.0,
                "parent_session_id" => r.parent_session_id = map.next_value::<LenientString>()?.0,
                "parentSessionId" => {
                    r.parent_session_id_camel = map.next_value::<LenientString>()?.0
                }
                "parent_thread_id" => r.parent_thread_id = map.next_value::<LenientString>()?.0,
                "parentThreadId" => r.parent_thread_id_camel = map.next_value::<LenientString>()?.0,
                "nesting_depth" => r.nesting_depth = map.next_value::<LenientI64>()?.0,
                "agent_depth" => r.agent_depth = map.next_value::<LenientI64>()?.0,
                "depth" => r.depth = map.next_value::<LenientI64>()?.0,
                "provider_id" => r.provider_id = map.next_value::<LenientString>()?.0,
                "provider" => r.provider = map.next_value::<LenientString>()?.0,
                "effective_model" => {
                    r.models.effective_model = map.next_value::<LenientString>()?.0
                }
                "model_id" => r.models.model_id = map.next_value::<LenientString>()?.0,
                "modelId" => r.models.model_id_camel = map.next_value::<LenientString>()?.0,
                "model" => r.models.model = map.next_value::<LenientString>()?.0,
                _ => skip_value(&mut map)?,
            }
        }
        Ok(r)
    }
}

#[derive(Default)]
struct MuseEvent {
    kind: Option<String>,
    models: MuseModelSlots,
    usage: Option<RawMuseUsage>,
    prompt_tokens_snake: Option<i64>,
    prompt_tokens_camel: Option<i64>,
    tool_calls: Option<Vec<LenientObj<MuseToolCallItem>>>,
    tool_call_id: Option<String>,
    tool_call_id_camel: Option<String>,
    call_id: Option<String>,
    call_id_camel: Option<String>,
    tool_name: Option<String>,
    tool_name_camel: Option<String>,
    name: Option<String>,
    is_error_snake: Option<Option<bool>>,
    is_error_camel: Option<bool>,
    status: Option<String>,
    outcome: Option<String>,
    exit_code: Option<i64>,
    exit_code_camel: Option<i64>,
    result_exit_code: Option<i64>,
    duration_ms: Option<i64>,
    duration_ms_camel: Option<i64>,
    args_slots: [Option<CompactMuseArgs>; 5],
    args: Option<CompactMuseArgs>,
    // Ordered output text slots for `output`, `stdout`, `result`, `content`, `text`.
    out_output: PrLinksAndNonEmpty,
    out_stdout: PrLinksAndNonEmpty,
    out_result: PrLinksAndNonEmpty,
    out_content: PrLinksAndNonEmpty,
    out_text: PrLinksAndNonEmpty,
    // Ordered error text slots for `error`, `error_message`, `errorMessage`, `stderr`, `message`.
    err_error: ErrorTextOrPrepared,
    err_error_message: ErrorTextOrPrepared,
    err_error_message_camel: ErrorTextOrPrepared,
    err_stderr: ErrorTextOrPrepared,
    err_message: ErrorTextOrPrepared,
    // Ordered assistant text slots for `text`, `content`, `output_text`, `message`.
    assistant_text: Vec<PrLink>,
    assistant_content: Vec<PrLink>,
    assistant_output_text: Vec<PrLink>,
    assistant_message: Vec<PrLink>,
    assistant_pr_links: Vec<PrLink>,
}

impl MuseEvent {
    fn prompt_tokens(&self) -> Option<i64> {
        self.prompt_tokens_snake.or(self.prompt_tokens_camel)
    }

    fn is_error(&self) -> Option<bool> {
        match self.is_error_snake {
            Some(v) => v,
            None => self.is_error_camel,
        }
    }

    fn tool_call_id(&self) -> Option<String> {
        [
            self.tool_call_id.as_deref(),
            self.tool_call_id_camel.as_deref(),
            self.call_id.as_deref(),
            self.call_id_camel.as_deref(),
        ]
        .into_iter()
        .flatten()
        .find_map(trim_nonempty)
    }

    fn tool_name(&self) -> Option<String> {
        [
            self.tool_name.as_deref(),
            self.tool_name_camel.as_deref(),
            self.name.as_deref(),
        ]
        .into_iter()
        .flatten()
        .find_map(trim_nonempty)
    }

    fn exit_code(&self) -> Option<i64> {
        self.exit_code
            .or(self.exit_code_camel)
            .or(self.result_exit_code)
    }

    fn duration_ms(&self) -> Option<i64> {
        self.duration_ms
            .or(self.duration_ms_camel)
            .filter(|&v| v >= 0)
    }

    fn status_str(&self) -> Option<&str> {
        self.status.as_deref().or(self.outcome.as_deref())
    }

    fn take_output_pr_links_in_order(&mut self) -> [Vec<PrLink>; 5] {
        [
            std::mem::take(&mut self.out_output.links),
            std::mem::take(&mut self.out_stdout.links),
            std::mem::take(&mut self.out_result.links),
            std::mem::take(&mut self.out_content.links),
            std::mem::take(&mut self.out_text.links),
        ]
    }

    fn has_nonempty_first_output(&self) -> bool {
        [
            &self.out_output,
            &self.out_stdout,
            &self.out_result,
            &self.out_content,
            &self.out_text,
        ]
        .into_iter()
        .find(|slot| slot.nonempty_len)
        .is_some_and(|slot| slot.nonempty_trimmed)
    }

    fn take_first_error(&mut self) -> ErrorTextOrPrepared {
        for slot in [
            &mut self.err_error,
            &mut self.err_error_message,
            &mut self.err_error_message_camel,
            &mut self.err_stderr,
            &mut self.err_message,
        ] {
            if slot.is_some() {
                return std::mem::take(slot);
            }
        }
        ErrorTextOrPrepared::None
    }

    fn finalize(&mut self) {
        self.args = self.args_slots.iter_mut().find_map(Option::take);
        self.assistant_pr_links.clear();
        self.assistant_pr_links.append(&mut self.assistant_text);
        self.assistant_pr_links.append(&mut self.assistant_content);
        self.assistant_pr_links
            .append(&mut self.assistant_output_text);
        self.assistant_pr_links.append(&mut self.assistant_message);
    }

    fn accept_field<'de, A: MapAccess<'de>>(
        &mut self,
        key: &str,
        map: &mut A,
    ) -> Result<(), A::Error> {
        match key {
            "kind" => self.kind = map.next_value::<LenientString>()?.0,
            "effective_model" => self.models.effective_model = map.next_value::<LenientString>()?.0,
            "model_id" => self.models.model_id = map.next_value::<LenientString>()?.0,
            "modelId" => self.models.model_id_camel = map.next_value::<LenientString>()?.0,
            "model" => self.models.model = map.next_value::<LenientString>()?.0,
            "usage" => self.usage = map.next_value::<LenientObj<RawMuseUsage>>()?.0,
            "prompt_tokens" => {
                self.prompt_tokens_snake = map.next_value::<LenientI64>()?.0.filter(|&v| v >= 0);
            }
            "promptTokens" => {
                self.prompt_tokens_camel = map.next_value::<LenientI64>()?.0.filter(|&v| v >= 0);
            }
            "tool_calls" => {
                self.tool_calls = map
                    .next_value::<LenientVec<LenientObj<MuseToolCallItem>>>()?
                    .0
            }
            "tool_call_id" => self.tool_call_id = map.next_value::<LenientString>()?.0,
            "toolCallId" => self.tool_call_id_camel = map.next_value::<LenientString>()?.0,
            "call_id" => self.call_id = map.next_value::<LenientString>()?.0,
            "callId" => self.call_id_camel = map.next_value::<LenientString>()?.0,
            "tool_name" => self.tool_name = map.next_value::<LenientString>()?.0,
            "toolName" => self.tool_name_camel = map.next_value::<LenientString>()?.0,
            "name" => self.name = map.next_value::<LenientString>()?.0,
            "is_error" => self.is_error_snake = Some(map.next_value::<LenientBool>()?.0),
            "isError" => self.is_error_camel = map.next_value::<LenientBool>()?.0,
            "status" => self.status = map.next_value::<LenientString>()?.0,
            "outcome" => self.outcome = map.next_value::<LenientString>()?.0,
            "exit_code" => self.exit_code = map.next_value::<LenientI64>()?.0,
            "exitCode" => self.exit_code_camel = map.next_value::<LenientI64>()?.0,
            "duration_ms" => self.duration_ms = map.next_value::<LenientI64>()?.0,
            "durationMs" => self.duration_ms_camel = map.next_value::<LenientI64>()?.0,
            "args" => self.args_slots[0] = map.next_value::<MuseArgsValue>()?.0,
            "arguments" => self.args_slots[1] = map.next_value::<MuseArgsValue>()?.0,
            "raw_args" => self.args_slots[2] = map.next_value::<MuseArgsValue>()?.0,
            "rawArgs" => self.args_slots[3] = map.next_value::<MuseArgsValue>()?.0,
            "input" => self.args_slots[4] = map.next_value::<MuseArgsValue>()?.0,
            "output" => self.out_output = map.next_value::<PrLinksAndNonEmpty>()?,
            "stdout" => self.out_stdout = map.next_value::<PrLinksAndNonEmpty>()?,
            "result" => {
                let r = map.next_value::<MuseResultField>()?;
                if r.output.present {
                    self.out_result = r.output;
                }
                if r.exit_code.is_some() {
                    self.result_exit_code = r.exit_code;
                }
            }
            "content" => {
                let frags = map.next_value::<MuseTextFragments>()?;
                self.out_content = frags.top_str;
                self.assistant_content = frags.links;
            }
            "text" => {
                let frags = map.next_value::<MuseTextFragments>()?;
                self.out_text = frags.top_str;
                self.assistant_text = frags.links;
            }
            "output_text" => {
                self.assistant_output_text = map.next_value::<MuseTextFragments>()?.links;
            }
            "error" => self.err_error = map.next_value::<MuseErrorField>()?.0,
            "error_message" => self.err_error_message = map.next_value::<MuseErrorField>()?.0,
            "errorMessage" => self.err_error_message_camel = map.next_value::<MuseErrorField>()?.0,
            "stderr" => self.err_stderr = map.next_value::<MuseErrorField>()?.0,
            "message" => {
                let m = map.next_value::<MuseMessageField>()?;
                self.err_message = m.error;
                self.assistant_message = m.links;
            }
            _ => skip_value(map)?,
        }
        Ok(())
    }
}

impl FromJsonMap for MuseEvent {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut e = Self::default();
        while let Some(key) = map.next_key::<FieldKey>()? {
            e.accept_field(key.as_str(), &mut map)?;
        }
        e.finalize();
        Ok(e)
    }
}

impl FromJsonMap for RawMuseUsage {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut u = Self::default();
        let mut input_tokens = None;
        let mut input_camel = None;
        let mut output_tokens = None;
        let mut output_camel = None;
        let mut cr1 = None;
        let mut cr2 = None;
        let mut cr3 = None;
        let mut cr4 = None;
        let mut cw1 = None;
        let mut cw2 = None;
        let mut cw3 = None;
        let mut cw4 = None;
        let mut r1 = None;
        let mut r2 = None;
        let mut p1 = None;
        let mut p2 = None;
        while let Some(key) = map.next_key::<FieldKey>()? {
            let mut val = || {
                map.next_value::<LenientI64>()
                    .map(|v| v.0.filter(|&x| x >= 0))
            };
            match key.as_str() {
                "input_tokens" => input_tokens = val()?,
                "inputTokens" => input_camel = val()?,
                "output_tokens" => output_tokens = val()?,
                "outputTokens" => output_camel = val()?,
                "cache_read_tokens" => cr1 = val()?,
                "cacheReadTokens" => cr2 = val()?,
                "cached_tokens" => cr3 = val()?,
                "cachedTokens" => cr4 = val()?,
                "cache_write_tokens" => cw1 = val()?,
                "cacheWriteTokens" => cw2 = val()?,
                "cache_creation_tokens" => cw3 = val()?,
                "cacheCreationTokens" => cw4 = val()?,
                "reasoning_tokens" => r1 = val()?,
                "reasoningTokens" => r2 = val()?,
                "prompt_tokens" => p1 = val()?,
                "promptTokens" => p2 = val()?,
                _ => skip_value(&mut map)?,
            }
        }
        u.input_tokens = input_tokens.or(input_camel);
        u.output_tokens = output_tokens.or(output_camel);
        u.cache_read = cr1.or(cr2).or(cr3).or(cr4);
        u.cache_creation = cw1.or(cw2).or(cw3).or(cw4);
        u.reasoning = r1.or(r2);
        u.prompt_tokens = p1.or(p2);
        Ok(u)
    }
}

#[derive(Default)]
struct MuseToolCallItem {
    tool_call_id: Option<String>,
    tool_call_id_camel: Option<String>,
    call_id: Option<String>,
    call_id_camel: Option<String>,
    id: Option<String>,
    tool_name: Option<String>,
    tool_name_camel: Option<String>,
    name: Option<String>,
    has_name_key: bool,
    args: Option<CompactMuseArgs>,
}

impl MuseToolCallItem {
    fn name(&self) -> Option<&str> {
        [
            self.tool_name.as_deref(),
            self.tool_name_camel.as_deref(),
            self.name.as_deref(),
        ]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|s| !s.is_empty())
    }

    fn spawn_name(&self) -> Option<&str> {
        if self.has_name_key {
            self.name.as_deref()
        } else {
            self.tool_name.as_deref()
        }
    }

    fn call_id(&self) -> Option<String> {
        [
            self.tool_call_id.as_deref(),
            self.tool_call_id_camel.as_deref(),
            self.call_id.as_deref(),
            self.call_id_camel.as_deref(),
            self.id.as_deref(),
        ]
        .into_iter()
        .flatten()
        .find_map(trim_nonempty)
    }
}

impl FromJsonMap for MuseToolCallItem {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut item = Self::default();
        let mut args_slots: [Option<CompactMuseArgs>; 5] = Default::default();
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "tool_call_id" => item.tool_call_id = map.next_value::<LenientString>()?.0,
                "toolCallId" => item.tool_call_id_camel = map.next_value::<LenientString>()?.0,
                "call_id" => item.call_id = map.next_value::<LenientString>()?.0,
                "callId" => item.call_id_camel = map.next_value::<LenientString>()?.0,
                "id" => item.id = map.next_value::<LenientString>()?.0,
                "tool_name" => item.tool_name = map.next_value::<LenientString>()?.0,
                "toolName" => item.tool_name_camel = map.next_value::<LenientString>()?.0,
                "name" => {
                    item.has_name_key = true;
                    item.name = map.next_value::<LenientString>()?.0;
                }
                "args" => args_slots[0] = map.next_value::<MuseArgsValue>()?.0,
                "arguments" => args_slots[1] = map.next_value::<MuseArgsValue>()?.0,
                "raw_args" => args_slots[2] = map.next_value::<MuseArgsValue>()?.0,
                "rawArgs" => args_slots[3] = map.next_value::<MuseArgsValue>()?.0,
                "input" => args_slots[4] = map.next_value::<MuseArgsValue>()?.0,
                _ => skip_value(&mut map)?,
            }
        }
        item.args = args_slots.into_iter().find_map(|s| s);
        Ok(item)
    }
}

struct MuseArgsValue(Option<CompactMuseArgs>);

struct NonEmptyCompactMuseArgs(Option<CompactMuseArgs>);

struct ArgStringSlot(ArgSlot<String>);

impl<'de> Deserialize<'de> for ArgStringSlot {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = ArgStringSlot;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("muse arg value")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(ArgStringSlot(match trim_nonempty(v) {
                    Some(s) => ArgSlot::Present(s),
                    None => ArgSlot::MissingOrEmpty,
                }))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(ArgStringSlot(ArgSlot::MissingOrEmpty))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(ArgStringSlot(ArgSlot::NonString))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(ArgStringSlot(ArgSlot::NonString))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(ArgStringSlot(ArgSlot::NonString))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(ArgStringSlot(ArgSlot::NonString))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(ArgStringSlot(ArgSlot::NonString))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(ArgStringSlot(ArgSlot::NonString))
            }
        }
        deserializer.deserialize_any(V)
    }
}

struct ArgPatchSlot(ArgSlot<Vec<(AgentFileOperation, String)>>);

impl<'de> Deserialize<'de> for ArgPatchSlot {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = ArgPatchSlot;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("muse patch arg value")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                let trimmed = v.trim();
                Ok(ArgPatchSlot(if trimmed.is_empty() {
                    ArgSlot::MissingOrEmpty
                } else {
                    ArgSlot::Present(muse_patch_operations(trimmed))
                }))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(ArgPatchSlot(ArgSlot::MissingOrEmpty))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(ArgPatchSlot(ArgSlot::NonString))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(ArgPatchSlot(ArgSlot::NonString))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(ArgPatchSlot(ArgSlot::NonString))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(ArgPatchSlot(ArgSlot::NonString))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(ArgPatchSlot(ArgSlot::NonString))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(ArgPatchSlot(ArgSlot::NonString))
            }
        }
        deserializer.deserialize_any(V)
    }
}

impl FromJsonMap for NonEmptyCompactMuseArgs {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut has_any_key = false;
        let mut args = CompactMuseArgs::default();
        while let Some(key) = map.next_key::<FieldKey>()? {
            has_any_key = true;
            match key.as_str() {
                "command" => args.commands[0] = map.next_value::<ArgStringSlot>()?.0,
                "cmd" => args.commands[1] = map.next_value::<ArgStringSlot>()?.0,
                "command_line" => args.commands[2] = map.next_value::<ArgStringSlot>()?.0,
                "commandLine" => args.commands[3] = map.next_value::<ArgStringSlot>()?.0,
                "commandText" => args.commands[4] = map.next_value::<ArgStringSlot>()?.0,
                "file_path" => args.file_paths[0] = map.next_value::<ArgStringSlot>()?.0,
                "filePath" => args.file_paths[1] = map.next_value::<ArgStringSlot>()?.0,
                "path" => args.file_paths[2] = map.next_value::<ArgStringSlot>()?.0,
                "target_file" => args.file_paths[3] = map.next_value::<ArgStringSlot>()?.0,
                "targetFile" => args.file_paths[4] = map.next_value::<ArgStringSlot>()?.0,
                "patch" => args.patches[0] = map.next_value::<ArgPatchSlot>()?.0,
                "input" => args.patches[1] = map.next_value::<ArgPatchSlot>()?.0,
                "diff" => args.patches[2] = map.next_value::<ArgPatchSlot>()?.0,
                _ => skip_value(&mut map)?,
            }
        }
        Ok(NonEmptyCompactMuseArgs(has_any_key.then_some(args)))
    }
}

impl<'de> Deserialize<'de> for MuseArgsValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = MuseArgsValue;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("tool args object or json string")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                let parsed = serde_json::from_str::<LenientObj<NonEmptyCompactMuseArgs>>(v)
                    .ok()
                    .and_then(|o| o.0)
                    .and_then(|n| n.0);
                Ok(MuseArgsValue(parsed))
            }
            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
                Ok(MuseArgsValue(NonEmptyCompactMuseArgs::from_map(map)?.0))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(MuseArgsValue(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(MuseArgsValue(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(MuseArgsValue(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(MuseArgsValue(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(MuseArgsValue(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(MuseArgsValue(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

#[derive(Default)]
struct MuseResultField {
    output: PrLinksAndNonEmpty,
    exit_code: Option<i64>,
}

impl<'de> Deserialize<'de> for MuseResultField {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = MuseResultField;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("result string or object")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(MuseResultField {
                    output: PrLinksAndNonEmpty {
                        present: true,
                        nonempty_len: !v.is_empty(),
                        nonempty_trimmed: !v.trim().is_empty(),
                        links: parse_pr_links(v),
                    },
                    exit_code: None,
                })
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut ec1 = None;
                let mut ec2 = None;
                while let Some(key) = map.next_key::<FieldKey>()? {
                    match key.as_str() {
                        "exit_code" => ec1 = map.next_value::<LenientI64>()?.0,
                        "exitCode" => ec2 = map.next_value::<LenientI64>()?.0,
                        _ => skip_value(&mut map)?,
                    }
                }
                Ok(MuseResultField {
                    output: PrLinksAndNonEmpty::default(),
                    exit_code: ec1.or(ec2),
                })
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(MuseResultField::default())
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(MuseResultField::default())
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(MuseResultField::default())
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(MuseResultField::default())
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(MuseResultField::default())
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(MuseResultField::default())
            }
        }
        deserializer.deserialize_any(V)
    }
}

struct MuseErrorField(ErrorTextOrPrepared);

impl<'de> Deserialize<'de> for MuseErrorField {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = MuseErrorField;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("error string or {message}")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(MuseErrorField(ErrorTextOrPrepared::from_trimmed_str(v)))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut msg = ErrorTextOrPrepared::None;
                while let Some(key) = map.next_key::<FieldKey>()? {
                    if key.as_str() == "message" {
                        msg = map.next_value::<ErrorTextOrPrepared>()?;
                    } else {
                        skip_value(&mut map)?;
                    }
                }
                Ok(MuseErrorField(msg))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(MuseErrorField(ErrorTextOrPrepared::None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(MuseErrorField(ErrorTextOrPrepared::None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(MuseErrorField(ErrorTextOrPrepared::None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(MuseErrorField(ErrorTextOrPrepared::None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(MuseErrorField(ErrorTextOrPrepared::None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(MuseErrorField(ErrorTextOrPrepared::None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

#[derive(Default)]
struct MuseMessageField {
    error: ErrorTextOrPrepared,
    links: Vec<PrLink>,
}

impl<'de> Deserialize<'de> for MuseMessageField {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = MuseMessageField;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("message field")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(MuseMessageField {
                    error: ErrorTextOrPrepared::from_trimmed_str(v),
                    links: parse_pr_links(v),
                })
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut out = Vec::new();
                while let Some(part) = seq.next_element::<MuseTextFragments>()? {
                    out.extend(part.links);
                }
                Ok(MuseMessageField {
                    error: ErrorTextOrPrepared::None,
                    links: out,
                })
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut error = ErrorTextOrPrepared::None;
                let (mut t, mut c, mut o, mut i) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
                while let Some(key) = map.next_key::<FieldKey>()? {
                    match key.as_str() {
                        "message" => error = map.next_value::<ErrorTextOrPrepared>()?,
                        "text" => t = map.next_value::<MuseTextFragments>()?.links,
                        "content" => c = map.next_value::<MuseTextFragments>()?.links,
                        "output_text" => o = map.next_value::<MuseTextFragments>()?.links,
                        "input_text" => i = map.next_value::<MuseTextFragments>()?.links,
                        _ => skip_value(&mut map)?,
                    }
                }
                let mut links = t;
                links.extend(c);
                links.extend(o);
                links.extend(i);
                Ok(MuseMessageField { error, links })
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(MuseMessageField::default())
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(MuseMessageField::default())
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(MuseMessageField::default())
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(MuseMessageField::default())
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(MuseMessageField::default())
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// Zero-clone extractor matching `emit_pr_links::collect_muse_text_fragments`, extracting PR links
/// directly inside `visit_str` without retaining multi-MB text bodies.
#[derive(Default)]
struct MuseTextFragments {
    links: Vec<PrLink>,
    top_str: PrLinksAndNonEmpty,
}

impl<'de> Deserialize<'de> for MuseTextFragments {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = MuseTextFragments;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("muse text fragments")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                let links = parse_pr_links(v);
                Ok(MuseTextFragments {
                    top_str: PrLinksAndNonEmpty {
                        present: true,
                        nonempty_len: !v.is_empty(),
                        nonempty_trimmed: !v.trim().is_empty(),
                        links: links.clone(),
                    },
                    links,
                })
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut out = Vec::new();
                while let Some(item) = seq.next_element::<MuseTextFragments>()? {
                    out.extend(item.links);
                }
                Ok(MuseTextFragments {
                    links: out,
                    top_str: PrLinksAndNonEmpty::default(),
                })
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let (mut t, mut c, mut o, mut i) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
                while let Some(key) = map.next_key::<FieldKey>()? {
                    match key.as_str() {
                        "text" => t = map.next_value::<MuseTextFragments>()?.links,
                        "content" => c = map.next_value::<MuseTextFragments>()?.links,
                        "output_text" => o = map.next_value::<MuseTextFragments>()?.links,
                        "input_text" => i = map.next_value::<MuseTextFragments>()?.links,
                        _ => skip_value(&mut map)?,
                    }
                }
                let mut out = t;
                out.extend(c);
                out.extend(o);
                out.extend(i);
                Ok(MuseTextFragments {
                    links: out,
                    top_str: PrLinksAndNonEmpty::default(),
                })
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(MuseTextFragments::default())
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(MuseTextFragments::default())
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(MuseTextFragments::default())
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(MuseTextFragments::default())
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(MuseTextFragments::default())
            }
        }
        deserializer.deserialize_any(V)
    }
}
