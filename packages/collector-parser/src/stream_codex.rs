// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. Single-pass streaming parser for Codex CLI JSONL rollouts.

//! Streaming Codex CLI transcript parser.
//!
//! Reads a Codex rollout line by line into compact typed state without retaining raw
//! `serde_json::Value` trees. Huge `custom_tool_call_output` base64 images, `compacted` history,
//! `event_msg/item_completed`, and encrypted `reasoning` payloads are skipped via [`IgnoredAny`]
//! without allocating, while producing facts identical to [`crate::assemble::session_facts`].

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fmt::Write as _;
use std::path::Path;

use collector_contracts::enums::{
    AgentCapabilityKind, AgentEventStatus, AgentFileOperation, AgentMessageRole, CacheCoverage,
    PullRequestLinkEvidence, TokenCoverage,
};
use collector_contracts::envelope::AgentIngestFacts;
use collector_contracts::facts::{
    AgentCapabilitySnapshotFact, AgentFileEventFact, AgentMessageFact, AgentToolEventFact,
};
use serde::de::{Deserialize, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::codex_continuation::scoped_turn_id;
use crate::codex_turns::CodexTurnRole;
use crate::codex_usage::{CodexTurnUsage, CumulativeUsage};
use crate::emit_codex_files::patch_files;
use crate::emit_codex_tools::exit_code_from_output;
use crate::emit_pr_links::{parse_pr_links, PrLink};
use crate::lenient_de::{
    skip_value, trim_nonempty, FieldKey, FromJsonMap, LenientI64, LenientObj, LenientString,
    LenientU64, LenientVec, RawTimestamp,
};
use crate::paths::relativize_repo_path;
use crate::session_context::SessionContext;
use crate::stream_common::{
    PrLinksOnly, PreparedCommand, PreparedError, StreamingPrLinks, INLINE_ERROR_TEXT_CAP,
};
use crate::timestamp::rfc3339_to_epoch_ms;

const MAX_DURATION_MS: i64 = 30 * 24 * 60 * 60 * 1000;

/// Session metadata extracted from a Codex rollout stream (mirrors `CodexSessionFields`).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct CodexStreamMeta {
    pub vendor_session_id: String,
    pub vendor_started_at: Option<i64>,
    pub cwd: Option<String>,
    pub git_remote_url: Option<String>,
    pub git_branch: Option<String>,
    pub git_head_sha: Option<String>,
    pub parent_thread_id: Option<String>,
    pub agent_depth: Option<i64>,
}

#[derive(Debug, Default)]
pub struct CodexSessionStream {
    saw_first_session_meta: bool,
    meta_started_at: Option<i64>,
    earliest_record_ts: Option<i64>,
    meta: CodexStreamMeta,

    // Collapsed archive detection (mirrors `codex_archive::is_collapsed_archive`).
    collapsed_start_ordinal: Option<u64>,
    total_valid_records: u64,
    first_record_ts: Option<RawTimestamp>,
    saw_differing_timestamp: bool,

    // Continuation page state.
    continuation_scope: Option<String>,
    has_nonempty_parent_thread_id: bool,

    // Turn segmentation state (mirrors `codex_turns::session_turns` + `models_by_turn`).
    current_model: String,
    prev_cumulative: CumulativeUsage,
    pending_activity: Option<(Option<i64>, String)>,
    continues_parent_cumulative: bool,
    next_turn_index: i64,
    turns: Vec<PendingCodexTurn>,

    // Tool call + output correlation.
    next_tool_block_index: i64,
    tool_calls: Vec<PendingCodexToolCall>,
    tool_outputs: HashMap<(CodexCallKind, String), PendingCodexOutput>,

    // File events (`apply_patch`).
    next_file_block_index: i64,
    file_events: Vec<PendingCodexFile>,

    // Capability snapshots.
    seen_caps: HashSet<String>,
    next_cap_ordinal: i64,
    caps: Vec<PendingCodexCap>,

    // PR links (Codex carries no per-record id; `continuation_scope` is stamped on finish).
    pr_links: StreamingPrLinks,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum CodexCallKind {
    Function,
    Custom,
}

#[derive(Debug)]
struct PendingCodexTurn {
    turn_index: i64,
    role: CodexTurnRole,
    usage: Option<CodexTurnUsage>,
    timestamp_ms: Option<i64>,
    model: String,
}

#[derive(Debug)]
struct PendingCodexToolCall {
    kind: CodexCallKind,
    call_id: String,
    tool_name: String,
    block_index: i64,
    timestamp_ms: Option<i64>,
    command: PreparedCommand,
}

#[derive(Debug)]
struct PendingCodexOutput {
    timestamp_ms: Option<i64>,
    status: AgentEventStatus,
    exit_code: Option<i64>,
    error: Option<PreparedError>,
}

#[derive(Debug)]
struct PendingCodexFile {
    block_index: i64,
    operation: AgentFileOperation,
    raw_path: String,
    timestamp_ms: Option<i64>,
}

#[derive(Debug)]
struct PendingCodexCap {
    ordinal: i64,
    timestamp_ms: Option<i64>,
    kind: AgentCapabilityKind,
    item_count: i64,
    total_size_bytes: i64,
    total_tokens_estimate: i64,
    content_hash: String,
    redacted_label: String,
}

impl CodexSessionStream {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_collapsed_archive(&self) -> bool {
        self.collapsed_start_ordinal.is_some_and(|start| {
            self.first_record_ts.is_some()
                && start >= self.total_valid_records
                && !self.saw_differing_timestamp
        })
    }

    pub fn resolved_meta(&self) -> CodexStreamMeta {
        let mut meta = self.meta.clone();
        meta.vendor_started_at = self.meta_started_at.or(self.earliest_record_ts);
        meta
    }

    pub fn push_line(&mut self, line: CodexLine) {
        self.total_valid_records += 1;
        let Some(rec) = line.0 else {
            // Non-object valid JSON record has `timestamp == None`.
            if self.total_valid_records == 1 {
                self.first_record_ts = None;
            } else if self.first_record_ts.is_some() {
                self.saw_differing_timestamp = true;
            }
            return;
        };

        // Track collapsed archive timestamp equality.
        if self.total_valid_records == 1 {
            self.first_record_ts = rec.timestamp.clone();
        } else if rec.timestamp != self.first_record_ts {
            self.saw_differing_timestamp = true;
        }

        let timestamp_ms = rec
            .timestamp
            .as_ref()
            .and_then(RawTimestamp::as_str)
            .and_then(rfc3339_to_epoch_ms);
        if let Some(ts) = timestamp_ms {
            self.earliest_record_ts = Some(match self.earliest_record_ts {
                Some(prev) => prev.min(ts),
                None => ts,
            });
        }

        let rtype = rec.record_type.as_deref();
        let payload = rec.payload;

        if rtype == Some("turn_context") {
            if let Some(model) = payload.as_ref().and_then(|p| p.model.as_deref()) {
                self.current_model = model.to_string();
            }
        }

        if rtype == Some("session_meta") {
            if let Some(p) = payload.as_ref() {
                if !self.saw_first_session_meta {
                    self.saw_first_session_meta = true;
                    self.collapsed_start_ordinal = p.subagent_history_start_ordinal;
                    self.capture_first_session_meta(p);
                }
                if p.parent_thread_id
                    .as_deref()
                    .and_then(trim_nonempty)
                    .is_some()
                {
                    self.has_nonempty_parent_thread_id = true;
                }
                if let Some(base) = p.history_base.as_ref() {
                    self.continues_parent_cumulative = true;
                    if self.continuation_scope.is_none() {
                        self.continuation_scope = base.scope();
                    }
                }
                self.capture_capabilities(p, timestamp_ms);
            }
            return;
        }

        let Some(mut p) = payload else {
            // `response_item` with no payload object is still `AssistantActivity` in `codex_turns`.
            if rtype == Some("response_item") {
                self.pending_activity = Some((timestamp_ms, self.current_model.clone()));
            }
            return;
        };

        let ptype = p.payload_type.as_deref();

        // Turn segmentation (mirrors `codex_turns::classify` + `session_turns`).
        match (rtype, ptype) {
            (Some("response_item"), Some("message")) => match p.role.as_deref() {
                Some("user") => {
                    if let Some((act_ts, act_model)) = self.pending_activity.take() {
                        self.turns.push(PendingCodexTurn {
                            turn_index: self.next_turn_index,
                            role: CodexTurnRole::Assistant,
                            usage: None,
                            timestamp_ms: act_ts,
                            model: act_model,
                        });
                        self.next_turn_index += 1;
                    }
                    self.turns.push(PendingCodexTurn {
                        turn_index: self.next_turn_index,
                        role: CodexTurnRole::User,
                        usage: None,
                        timestamp_ms,
                        model: self.current_model.clone(),
                    });
                    self.next_turn_index += 1;
                }
                Some("assistant") => {
                    self.pending_activity = Some((timestamp_ms, self.current_model.clone()));
                }
                _ => {}
            },
            (Some("response_item"), _) => {
                self.pending_activity = Some((timestamp_ms, self.current_model.clone()));
            }
            (Some("event_msg"), Some("token_count")) => {
                self.handle_token_count(p.info.as_ref(), timestamp_ms);
            }
            _ => {}
        }

        // PR links (`response_item` -> `message` or `function_call_output`).
        if rtype == Some("response_item") {
            match ptype {
                Some("message") => {
                    let evidence = match p.role.as_deref() {
                        Some("assistant") => PullRequestLinkEvidence::AssistantText,
                        _ => PullRequestLinkEvidence::TranscriptRecord,
                    };
                    self.pr_links.push_links(
                        std::mem::take(&mut p.message_pr_links),
                        None,
                        timestamp_ms,
                        evidence,
                    );
                }
                Some("function_call_output") => {
                    self.pr_links.push_links(
                        std::mem::take(&mut p.output.pr_links),
                        None,
                        timestamp_ms,
                        PullRequestLinkEvidence::ToolOutput,
                    );
                }
                _ => {}
            }
        }

        // Tool outputs (`function_call_output` / `custom_tool_call_output`).
        match ptype {
            Some("function_call_output") => {
                if let Some(call_id) = p.call_id {
                    let exit_code = p.output.exit_code;
                    let status = match exit_code {
                        Some(0) => AgentEventStatus::Success,
                        Some(_) => AgentEventStatus::Failure,
                        None => AgentEventStatus::Unknown,
                    };
                    let error = (status == AgentEventStatus::Failure).then(|| {
                        p.output
                            .failure_error
                            .unwrap_or_else(|| PreparedError::from_failure(None))
                    });
                    self.tool_outputs.insert(
                        (CodexCallKind::Function, call_id),
                        PendingCodexOutput {
                            timestamp_ms,
                            status,
                            exit_code,
                            error,
                        },
                    );
                }
            }
            Some("custom_tool_call_output") => {
                if let Some(call_id) = p.call_id {
                    let status = p.output.custom_status;
                    let error = (status == AgentEventStatus::Failure).then(|| {
                        p.output
                            .failure_error
                            .unwrap_or_else(|| PreparedError::from_failure(None))
                    });
                    self.tool_outputs.insert(
                        (CodexCallKind::Custom, call_id),
                        PendingCodexOutput {
                            timestamp_ms,
                            status,
                            exit_code: None,
                            error,
                        },
                    );
                }
            }
            Some("function_call") => {
                let tool_name = p.name.unwrap_or_default();
                // File facts (`apply_patch`) do not require `call_id`.
                if tool_name == "apply_patch" {
                    if let Some(raw_args) = p.arguments.as_deref() {
                        if let Some(patch) = extract_apply_patch_text(raw_args) {
                            for (operation, raw_path) in patch_files(&patch) {
                                self.file_events.push(PendingCodexFile {
                                    block_index: self.next_file_block_index,
                                    operation,
                                    raw_path,
                                    timestamp_ms,
                                });
                                self.next_file_block_index += 1;
                            }
                        }
                    }
                }
                if let Some(call_id) = p.call_id {
                    let shell_cmd = (tool_name == "exec_command")
                        .then(|| p.arguments.as_deref().and_then(extract_exec_cmd))
                        .flatten();
                    let command = PreparedCommand::from_shell(shell_cmd.as_deref());
                    self.tool_calls.push(PendingCodexToolCall {
                        kind: CodexCallKind::Function,
                        call_id,
                        tool_name,
                        block_index: self.next_tool_block_index,
                        timestamp_ms,
                        command,
                    });
                    self.next_tool_block_index += 1;
                }
            }
            Some("custom_tool_call") => {
                let tool_name = p.name.unwrap_or_default();
                if let Some(call_id) = p.call_id {
                    let command = if tool_name == "exec" {
                        match p.input.as_deref() {
                            Some(raw) => PreparedCommand::from_non_shell_input(raw),
                            None => PreparedCommand::from_shell(None),
                        }
                    } else {
                        PreparedCommand::from_shell(None)
                    };
                    self.tool_calls.push(PendingCodexToolCall {
                        kind: CodexCallKind::Custom,
                        call_id,
                        tool_name,
                        block_index: self.next_tool_block_index,
                        timestamp_ms,
                        command,
                    });
                    self.next_tool_block_index += 1;
                }
            }
            _ => {}
        }
    }

    fn handle_token_count(&mut self, info: Option<&CodexTokenInfo>, timestamp_ms: Option<i64>) {
        let Some(info) = info else {
            return;
        };
        let Some(cumulative) = info.total_token_usage else {
            return;
        };
        let usage = if self.continues_parent_cumulative {
            self.continues_parent_cumulative = false;
            self.prev_cumulative = cumulative;
            info.last_token_usage
        } else if cumulative.total_tokens > self.prev_cumulative.total_tokens {
            let u = cumulative.delta_since(self.prev_cumulative);
            self.prev_cumulative = cumulative;
            Some(u)
        } else if cumulative.total_tokens == self.prev_cumulative.total_tokens {
            return;
        } else {
            self.prev_cumulative = cumulative;
            info.last_token_usage
        };
        self.turns.push(PendingCodexTurn {
            turn_index: self.next_turn_index,
            role: CodexTurnRole::Assistant,
            usage,
            timestamp_ms,
            model: self.current_model.clone(),
        });
        self.next_turn_index += 1;
        self.pending_activity = None;
    }

    fn capture_first_session_meta(&mut self, p: &CodexPayload) {
        self.meta.vendor_session_id = p.id.as_deref().and_then(trim_nonempty).unwrap_or_default();
        self.meta_started_at = p.timestamp.as_deref().and_then(rfc3339_to_epoch_ms);
        self.meta.cwd = p.cwd.as_deref().and_then(trim_nonempty);
        if let Some(git) = p.git.as_ref() {
            self.meta.git_remote_url = git.repository_url.as_deref().and_then(trim_nonempty);
            self.meta.git_branch = git.branch.as_deref().and_then(trim_nonempty);
            self.meta.git_head_sha = git.commit_hash.as_deref().and_then(trim_nonempty);
        }
        let nested_parent = p
            .thread_spawn
            .as_ref()
            .and_then(|s| s.parent_thread_id.as_deref())
            .and_then(trim_nonempty);
        self.meta.parent_thread_id = p
            .parent_thread_id
            .as_deref()
            .and_then(trim_nonempty)
            .or(nested_parent);
        self.meta.agent_depth = p
            .thread_spawn
            .as_ref()
            .and_then(|s| s.depth)
            .filter(|&d| d >= 0);
    }

    fn capture_capabilities(&mut self, p: &CodexPayload, timestamp_ms: Option<i64>) {
        if let Some(text) = p
            .base_instructions
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let hash = sha256_prefixed(text.as_bytes());
            let key = format!("base_instructions:{hash}");
            if self.seen_caps.insert(key) {
                self.caps.push(PendingCodexCap {
                    ordinal: self.next_cap_ordinal,
                    timestamp_ms,
                    kind: AgentCapabilityKind::BaseInstructions,
                    item_count: 1,
                    total_size_bytes: text.len() as i64,
                    total_tokens_estimate: text.chars().count().div_ceil(4) as i64,
                    content_hash: hash,
                    redacted_label: "base instructions".to_string(),
                });
                self.next_cap_ordinal += 1;
            }
        }
        if let Some(tools) = p.dynamic_tools.as_ref().filter(|t| !t.is_empty()) {
            let mut serialized: Vec<String> = tools.iter().map(Value::to_string).collect();
            serialized.sort();
            let canonical = serialized.join("\n");
            let hash = sha256_prefixed(canonical.as_bytes());
            let key = format!("dynamic_tools:{hash}");
            if self.seen_caps.insert(key) {
                let item_count = tools.len() as i64;
                let plural = if item_count == 1 { "" } else { "s" };
                self.caps.push(PendingCodexCap {
                    ordinal: self.next_cap_ordinal,
                    timestamp_ms,
                    kind: AgentCapabilityKind::DynamicTools,
                    item_count,
                    total_size_bytes: canonical.len() as i64,
                    total_tokens_estimate: canonical.chars().count().div_ceil(4) as i64,
                    content_hash: hash,
                    redacted_label: format!("{item_count} dynamic tool{plural}"),
                });
                self.next_cap_ordinal += 1;
            }
        }
    }

    pub fn finish(mut self, ctx: &SessionContext) -> AgentIngestFacts {
        if let Some((act_ts, act_model)) = self.pending_activity.take() {
            self.turns.push(PendingCodexTurn {
                turn_index: self.next_turn_index,
                role: CodexTurnRole::Assistant,
                usage: None,
                timestamp_ms: act_ts,
                model: act_model,
            });
        }

        let is_sidechain = ctx.agent_depth > 0 || self.has_nonempty_parent_thread_id;
        let scope = self.continuation_scope.as_deref();
        let repo_root = Path::new(&ctx.repo_root);

        let messages = self
            .turns
            .into_iter()
            .map(|turn| {
                let has_usage = turn.usage.is_some();
                let usage = turn.usage.unwrap_or_default();
                AgentMessageFact {
                    parent_vendor_session_id: ctx.parent_vendor_session_id.clone(),
                    vendor_session_id: ctx.vendor_session_id.clone(),
                    vendor_message_id: scoped_turn_id(scope, turn.turn_index),
                    turn_index: turn.turn_index,
                    role: match turn.role {
                        CodexTurnRole::User => AgentMessageRole::User,
                        CodexTurnRole::Assistant => AgentMessageRole::Assistant,
                    },
                    event_at: turn.timestamp_ms.or(ctx.vendor_started_at).unwrap_or(0),
                    model: turn.model,
                    input_tokens: usage.input_tokens,
                    output_tokens: usage.output_tokens,
                    cache_read_tokens: usage.cache_read_tokens,
                    cache_creation_tokens: 0,
                    cache_creation_5m_tokens: 0,
                    cache_creation_1h_tokens: 0,
                    reasoning_tokens: usage.reasoning_tokens,
                    token_coverage: if has_usage {
                        TokenCoverage::Full
                    } else {
                        TokenCoverage::Missing
                    },
                    cache_coverage: if has_usage {
                        CacheCoverage::Full
                    } else {
                        CacheCoverage::Missing
                    },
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
            })
            .collect();

        let tool_events = self
            .tool_calls
            .into_iter()
            .map(|call| {
                let event_at = call.timestamp_ms.or(ctx.vendor_started_at).unwrap_or(0);
                let out = self.tool_outputs.get(&(call.kind, call.call_id.clone()));
                let status = out.map_or(AgentEventStatus::Unknown, |o| o.status);
                let exit_code = out.and_then(|o| o.exit_code);
                let duration_ms = out.and_then(|o| {
                    let delta = o.timestamp_ms.or(ctx.vendor_started_at).unwrap_or(0) - event_at;
                    (0..=MAX_DURATION_MS).contains(&delta).then_some(delta)
                });
                let err = out
                    .and_then(|o| o.error.as_ref())
                    .cloned()
                    .unwrap_or_else(PreparedError::non_failure);
                let is_navigation = call.command.is_navigation;
                let navigation_kind = call.command.navigation_kind;
                let navigation_hint_coverage = call.command.navigation_hint_coverage;
                let command_family = call.command.classification.family.clone();
                let command_program = call.command.classification.program.clone();
                let command_subcommand = call.command.classification.subcommand.clone();
                let command_excerpt = call.command.command_excerpt.clone();
                let (navigation_path_hint, navigation_pattern_hint, cmd_dropped) =
                    call.command.finish_hints(err.excerpt.len());
                AgentToolEventFact {
                    vendor_session_id: ctx.vendor_session_id.clone(),
                    vendor_message_id: None,
                    tool_use_id: Some(call.call_id),
                    source_block_index: call.block_index,
                    event_at,
                    tool_name: call.tool_name,
                    command_family,
                    command_program,
                    command_subcommand,
                    status,
                    error_category: err.category,
                    error_category_coverage: err.coverage,
                    exit_code,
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
                    dropped_sensitive: cmd_dropped + err.dropped,
                }
            })
            .collect();

        let file_events = self
            .file_events
            .into_iter()
            .map(|ev| AgentFileEventFact {
                vendor_session_id: ctx.vendor_session_id.clone(),
                vendor_message_id: self.continuation_scope.clone(),
                source_block_index: ev.block_index,
                normalized_repo_path: relativize_repo_path(repo_root, &ev.raw_path),
                operation: ev.operation,
                event_at: ev.timestamp_ms.or(ctx.vendor_started_at).unwrap_or(0),
                dropped_sensitive: 0,
            })
            .collect();

        let capability_snapshots = self
            .caps
            .into_iter()
            .map(|cap| AgentCapabilitySnapshotFact {
                vendor_session_id: ctx.vendor_session_id.clone(),
                source_snapshot_id: scoped_turn_id(scope, cap.ordinal),
                stable_turn_index: cap.ordinal,
                event_at: cap.timestamp_ms.or(ctx.vendor_started_at).unwrap_or(0),
                capability_kind: cap.kind,
                item_count: cap.item_count,
                total_size_bytes: cap.total_size_bytes,
                total_tokens_estimate: cap.total_tokens_estimate,
                content_hash: cap.content_hash,
                redacted_label: cap.redacted_label,
                dropped_sensitive: 0,
            })
            .collect();

        let pull_request_links = self.pr_links.finish(ctx, scope);

        AgentIngestFacts {
            messages,
            tool_events,
            file_events,
            capability_snapshots,
            pull_request_links,
        }
    }
}

fn sha256_prefixed(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity("sha256:".len() + digest.len() * 2);
    out.push_str("sha256:");
    for byte in digest {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn extract_exec_cmd(raw_arguments: &str) -> Option<String> {
    struct CmdObj(Option<String>);
    impl FromJsonMap for CmdObj {
        fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
            let mut cmd = None;
            while let Some(key) = map.next_key::<FieldKey>()? {
                if key.as_str() == "cmd" {
                    cmd = map.next_value::<LenientString>()?.0;
                } else {
                    skip_value(&mut map)?;
                }
            }
            Ok(Self(cmd))
        }
    }
    serde_json::from_str::<LenientObj<CmdObj>>(raw_arguments)
        .ok()
        .and_then(|o| o.0)
        .and_then(|c| c.0)
}

fn extract_apply_patch_text(raw: &str) -> Option<String> {
    enum PatchArg {
        Text(String),
        None,
    }
    impl<'de> Deserialize<'de> for PatchArg {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct V;
            impl<'de> Visitor<'de> for V {
                type Value = PatchArg;
                fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                    f.write_str("patch json")
                }
                fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                    Ok(PatchArg::Text(v.to_string()))
                }
                fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
                    Ok(PatchArg::Text(v))
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                    let mut input = None;
                    while let Some(key) = map.next_key::<FieldKey>()? {
                        if key.as_str() == "input" {
                            input = map.next_value::<LenientString>()?.0;
                        } else {
                            skip_value(&mut map)?;
                        }
                    }
                    Ok(match input {
                        Some(s) => PatchArg::Text(s),
                        None => PatchArg::None,
                    })
                }
                fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                    Ok(PatchArg::None)
                }
                fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                    Ok(PatchArg::None)
                }
                fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                    Ok(PatchArg::None)
                }
                fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                    Ok(PatchArg::None)
                }
                fn visit_unit<E>(self) -> Result<Self::Value, E> {
                    Ok(PatchArg::None)
                }
                fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                    while seq.next_element::<IgnoredAny>()?.is_some() {}
                    Ok(PatchArg::None)
                }
            }
            deserializer.deserialize_any(V)
        }
    }
    match serde_json::from_str::<PatchArg>(raw) {
        Ok(PatchArg::Text(s)) => Some(s),
        Ok(PatchArg::None) => None,
        Err(_) => Some(raw.to_string()),
    }
}

// --- Lenient, zero-bloat Codex line deserialization ---

pub struct CodexLine(Option<CodexRecord>);

impl<'de> Deserialize<'de> for CodexLine {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(CodexLine(
            LenientObj::<CodexRecord>::deserialize(deserializer)?.0,
        ))
    }
}

struct CodexRecord {
    record_type: Option<String>,
    timestamp: Option<RawTimestamp>,
    payload: Option<CodexPayload>,
}

impl FromJsonMap for CodexRecord {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut rec = Self {
            record_type: None,
            timestamp: None,
            payload: None,
        };
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "type" => rec.record_type = map.next_value::<LenientString>()?.0,
                "timestamp" => rec.timestamp = Some(map.next_value::<RawTimestamp>()?),
                "payload" => {
                    if matches!(
                        rec.record_type.as_deref(),
                        Some("compacted" | "world_state" | "token_usage_record")
                    ) {
                        skip_value(&mut map)?;
                    } else {
                        rec.payload = map.next_value::<LenientObj<CodexPayload>>()?.0;
                    }
                }
                _ => skip_value(&mut map)?,
            }
        }
        Ok(rec)
    }
}

#[derive(Default)]
struct CodexPayload {
    payload_type: Option<String>,
    role: Option<String>,
    model: Option<String>,
    id: Option<String>,
    cwd: Option<String>,
    timestamp: Option<String>,
    git: Option<CodexGit>,
    parent_thread_id: Option<String>,
    thread_spawn: Option<CodexThreadSpawn>,
    history_base: Option<CodexHistoryBase>,
    subagent_history_start_ordinal: Option<u64>,
    base_instructions: Option<String>,
    dynamic_tools: Option<Vec<Value>>,
    info: Option<CodexTokenInfo>,
    call_id: Option<String>,
    name: Option<String>,
    arguments: Option<String>,
    input: Option<String>,
    message_pr_links: Vec<PrLink>,
    output: CodexOutputSummary,
}

impl FromJsonMap for CodexPayload {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut p = Self::default();
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "type" => p.payload_type = map.next_value::<LenientString>()?.0,
                "role" => p.role = map.next_value::<LenientString>()?.0,
                "model" => p.model = map.next_value::<LenientString>()?.0,
                "id" => p.id = map.next_value::<LenientString>()?.0,
                "cwd" => p.cwd = map.next_value::<LenientString>()?.0,
                "timestamp" => p.timestamp = map.next_value::<LenientString>()?.0,
                "git" => p.git = map.next_value::<LenientObj<CodexGit>>()?.0,
                "parent_thread_id" => p.parent_thread_id = map.next_value::<LenientString>()?.0,
                "source" => {
                    p.thread_spawn = map
                        .next_value::<LenientObj<CodexSourceMeta>>()?
                        .0
                        .and_then(|s| s.thread_spawn)
                }
                "history_base" => {
                    p.history_base = map.next_value::<LenientObj<CodexHistoryBase>>()?.0
                }
                "subagent_history_start_ordinal" => {
                    p.subagent_history_start_ordinal = map.next_value::<LenientU64>()?.0
                }
                "base_instructions" => {
                    p.base_instructions = map.next_value::<BaseInstructionsText>()?.0
                }
                "dynamic_tools" => p.dynamic_tools = map.next_value::<LenientVec<Value>>()?.0,
                "info" => p.info = map.next_value::<LenientObj<CodexTokenInfo>>()?.0,
                "call_id" => p.call_id = map.next_value::<LenientString>()?.0,
                "name" => p.name = map.next_value::<LenientString>()?.0,
                "arguments" => p.arguments = map.next_value::<LenientString>()?.0,
                "input" => p.input = map.next_value::<LenientString>()?.0,
                "content" => {
                    if p.payload_type.as_deref() == Some("reasoning") {
                        skip_value(&mut map)?;
                    } else {
                        p.message_pr_links = map.next_value::<CodexMessagePrLinks>()?.0;
                    }
                }
                "output" => p.output = map.next_value::<CodexOutputSummary>()?,
                // Deliberately skips `encrypted_content`, `guardian_history`, `item`, `summary`, etc.
                _ => skip_value(&mut map)?,
            }
        }
        Ok(p)
    }
}

struct CodexGit {
    repository_url: Option<String>,
    branch: Option<String>,
    commit_hash: Option<String>,
}

impl FromJsonMap for CodexGit {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut g = Self {
            repository_url: None,
            branch: None,
            commit_hash: None,
        };
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "repository_url" => g.repository_url = map.next_value::<LenientString>()?.0,
                "branch" => g.branch = map.next_value::<LenientString>()?.0,
                "commit_hash" => g.commit_hash = map.next_value::<LenientString>()?.0,
                _ => skip_value(&mut map)?,
            }
        }
        Ok(g)
    }
}

struct CodexSourceMeta {
    thread_spawn: Option<CodexThreadSpawn>,
}

impl FromJsonMap for CodexSourceMeta {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut thread_spawn = None;
        while let Some(key) = map.next_key::<FieldKey>()? {
            if key.as_str() == "subagent" {
                thread_spawn = map
                    .next_value::<LenientObj<CodexSubagentMeta>>()?
                    .0
                    .and_then(|s| s.thread_spawn);
            } else {
                skip_value(&mut map)?;
            }
        }
        Ok(Self { thread_spawn })
    }
}

struct CodexSubagentMeta {
    thread_spawn: Option<CodexThreadSpawn>,
}

impl FromJsonMap for CodexSubagentMeta {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut thread_spawn = None;
        while let Some(key) = map.next_key::<FieldKey>()? {
            if key.as_str() == "thread_spawn" {
                thread_spawn = map.next_value::<LenientObj<CodexThreadSpawn>>()?.0;
            } else {
                skip_value(&mut map)?;
            }
        }
        Ok(Self { thread_spawn })
    }
}

struct CodexThreadSpawn {
    parent_thread_id: Option<String>,
    depth: Option<i64>,
}

impl FromJsonMap for CodexThreadSpawn {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut out = Self {
            parent_thread_id: None,
            depth: None,
        };
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "parent_thread_id" => out.parent_thread_id = map.next_value::<LenientString>()?.0,
                "depth" => out.depth = map.next_value::<LenientI64>()?.0,
                _ => skip_value(&mut map)?,
            }
        }
        Ok(out)
    }
}

struct CodexHistoryBase {
    end_ordinal_exclusive: Option<i64>,
    end_byte_offset: Option<i64>,
}

impl CodexHistoryBase {
    fn scope(&self) -> Option<String> {
        if let Some(ordinal) = self.end_ordinal_exclusive {
            return Some(format!("history:{ordinal}"));
        }
        self.end_byte_offset
            .map(|offset| format!("history-bytes:{offset}"))
    }
}

impl FromJsonMap for CodexHistoryBase {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut out = Self {
            end_ordinal_exclusive: None,
            end_byte_offset: None,
        };
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "end_ordinal_exclusive" => {
                    out.end_ordinal_exclusive = map.next_value::<LenientI64>()?.0
                }
                "end_byte_offset" => out.end_byte_offset = map.next_value::<LenientI64>()?.0,
                _ => skip_value(&mut map)?,
            }
        }
        Ok(out)
    }
}

struct BaseInstructionsText(Option<String>);

impl<'de> Deserialize<'de> for BaseInstructionsText {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = BaseInstructionsText;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("string or {text}")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(BaseInstructionsText(Some(v.to_string())))
            }
            fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
                Ok(BaseInstructionsText(Some(v)))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut text = None;
                while let Some(key) = map.next_key::<FieldKey>()? {
                    if key.as_str() == "text" {
                        text = map.next_value::<LenientString>()?.0;
                    } else {
                        skip_value(&mut map)?;
                    }
                }
                Ok(BaseInstructionsText(text))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(BaseInstructionsText(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(BaseInstructionsText(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(BaseInstructionsText(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(BaseInstructionsText(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(BaseInstructionsText(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(BaseInstructionsText(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

struct CodexTokenInfo {
    last_token_usage: Option<CodexTurnUsage>,
    total_token_usage: Option<CumulativeUsage>,
}

impl FromJsonMap for CodexTokenInfo {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut out = Self {
            last_token_usage: None,
            total_token_usage: None,
        };
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "last_token_usage" => {
                    out.last_token_usage = map
                        .next_value::<LenientObj<RawUsageObj>>()?
                        .0
                        .map(RawUsageObj::into_turn_usage);
                }
                "total_token_usage" => {
                    out.total_token_usage = map
                        .next_value::<LenientObj<RawUsageObj>>()?
                        .0
                        .map(RawUsageObj::into_cumulative);
                }
                _ => skip_value(&mut map)?,
            }
        }
        Ok(out)
    }
}

struct RawUsageObj {
    input_tokens: i64,
    cached_input_tokens: i64,
    output_tokens: i64,
    reasoning_output_tokens: i64,
    total_tokens: Option<i64>,
}

impl RawUsageObj {
    fn into_turn_usage(self) -> CodexTurnUsage {
        let input_tokens = (self.input_tokens - self.cached_input_tokens).max(0);
        let total_tokens = self
            .total_tokens
            .unwrap_or(input_tokens + self.cached_input_tokens + self.output_tokens);
        CodexTurnUsage {
            input_tokens,
            cache_read_tokens: self.cached_input_tokens,
            output_tokens: self.output_tokens,
            reasoning_tokens: self.reasoning_output_tokens,
            total_tokens,
        }
    }

    fn into_cumulative(self) -> CumulativeUsage {
        CumulativeUsage {
            raw_input_tokens: self.input_tokens,
            cache_read_tokens: self.cached_input_tokens,
            output_tokens: self.output_tokens,
            reasoning_tokens: self.reasoning_output_tokens,
            total_tokens: self.total_tokens.unwrap_or(0),
        }
    }
}

impl FromJsonMap for RawUsageObj {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut u = Self {
            input_tokens: 0,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
            total_tokens: None,
        };
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "input_tokens" => u.input_tokens = map.next_value::<LenientI64>()?.0.unwrap_or(0),
                "cached_input_tokens" => {
                    u.cached_input_tokens = map.next_value::<LenientI64>()?.0.unwrap_or(0)
                }
                "output_tokens" => u.output_tokens = map.next_value::<LenientI64>()?.0.unwrap_or(0),
                "reasoning_output_tokens" => {
                    u.reasoning_output_tokens = map.next_value::<LenientI64>()?.0.unwrap_or(0)
                }
                "total_tokens" => u.total_tokens = map.next_value::<LenientI64>()?.0,
                _ => skip_value(&mut map)?,
            }
        }
        Ok(u)
    }
}

struct CodexMessagePrLinks(Vec<PrLink>);

impl<'de> Deserialize<'de> for CodexMessagePrLinks {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Block(Vec<PrLink>);
        impl FromJsonMap for Block {
            fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
                let mut links = Vec::new();
                while let Some(key) = map.next_key::<FieldKey>()? {
                    if key.as_str() == "text" {
                        if let Some(found) = map.next_value::<PrLinksOnly>()?.0 {
                            links = found;
                        }
                    } else {
                        skip_value(&mut map)?;
                    }
                }
                Ok(Self(links))
            }
        }
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = CodexMessagePrLinks;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("message content")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(CodexMessagePrLinks(parse_pr_links(v)))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut links = Vec::new();
                while let Some(block) = seq.next_element::<LenientObj<Block>>()? {
                    if let Some(Block(found)) = block.0 {
                        links.extend(found);
                    }
                }
                Ok(CodexMessagePrLinks(links))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(CodexMessagePrLinks(Vec::new()))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(CodexMessagePrLinks(Vec::new()))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(CodexMessagePrLinks(Vec::new()))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(CodexMessagePrLinks(Vec::new()))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(CodexMessagePrLinks(Vec::new()))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(CodexMessagePrLinks(Vec::new()))
            }
        }
        deserializer.deserialize_any(V)
    }
}

fn custom_status_from_str(s: &str) -> AgentEventStatus {
    match s.lines().next().map(str::trim) {
        Some("Script failed") => AgentEventStatus::Failure,
        Some("Script completed") => AgentEventStatus::Success,
        _ => AgentEventStatus::Unknown,
    }
}

/// Compact summary extracted directly inside `visit_str` so giant tool outputs (e.g., 130 MiB
/// stdout) are never cloned alongside `serde_json`'s reader scratch buffer.
struct CodexOutputSummary {
    pr_links: Vec<PrLink>,
    exit_code: Option<i64>,
    custom_status: AgentEventStatus,
    failure_error: Option<PreparedError>,
}

impl Default for CodexOutputSummary {
    fn default() -> Self {
        Self {
            pr_links: Vec::new(),
            exit_code: None,
            custom_status: AgentEventStatus::Unknown,
            failure_error: None,
        }
    }
}

impl CodexOutputSummary {
    fn from_str_output(v: &str, allow_custom_status: bool) -> Self {
        let pr_links = parse_pr_links(v);
        let exit_code = exit_code_from_output(Some(v));
        let custom_status = if allow_custom_status {
            custom_status_from_str(v)
        } else {
            AgentEventStatus::Unknown
        };
        let failure_error = (exit_code.is_some_and(|c| c != 0)
            || custom_status == AgentEventStatus::Failure)
            .then(|| PreparedError::from_failure(Some(v)));
        Self {
            pr_links,
            exit_code,
            custom_status,
            failure_error,
        }
    }
}

impl<'de> Deserialize<'de> for CodexOutputSummary {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct WrappedStr(Option<CodexOutputSummary>);
        impl<'de> Deserialize<'de> for WrappedStr {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                struct V;
                impl<'de> Visitor<'de> for V {
                    type Value = WrappedStr;
                    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                        f.write_str("wrapped output string")
                    }
                    fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                        Ok(WrappedStr(Some(CodexOutputSummary::from_str_output(
                            v, false,
                        ))))
                    }
                    fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                        Ok(WrappedStr(None))
                    }
                    fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                        Ok(WrappedStr(None))
                    }
                    fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                        Ok(WrappedStr(None))
                    }
                    fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                        Ok(WrappedStr(None))
                    }
                    fn visit_unit<E>(self) -> Result<Self::Value, E> {
                        Ok(WrappedStr(None))
                    }
                    fn visit_seq<A: SeqAccess<'de>>(
                        self,
                        mut seq: A,
                    ) -> Result<Self::Value, A::Error> {
                        while seq.next_element::<IgnoredAny>()?.is_some() {}
                        Ok(WrappedStr(None))
                    }
                    fn visit_map<A: MapAccess<'de>>(
                        self,
                        mut map: A,
                    ) -> Result<Self::Value, A::Error> {
                        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                        Ok(WrappedStr(None))
                    }
                }
                d.deserialize_any(V)
            }
        }

        enum InputTextPart {
            Small(String),
            Large {
                custom_status: AgentEventStatus,
                exit_code: Option<i64>,
                error: PreparedError,
            },
        }
        struct LenientInputText(Option<InputTextPart>);
        impl<'de> Deserialize<'de> for LenientInputText {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                struct V;
                impl<'de> Visitor<'de> for V {
                    type Value = LenientInputText;
                    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                        f.write_str("input_text string")
                    }
                    fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                        if v.len() <= INLINE_ERROR_TEXT_CAP {
                            Ok(LenientInputText(Some(InputTextPart::Small(v.to_string()))))
                        } else {
                            Ok(LenientInputText(Some(InputTextPart::Large {
                                custom_status: custom_status_from_str(v),
                                exit_code: exit_code_from_output(Some(v)),
                                error: PreparedError::from_failure(Some(v)),
                            })))
                        }
                    }
                    fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                        Ok(LenientInputText(None))
                    }
                    fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                        Ok(LenientInputText(None))
                    }
                    fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                        Ok(LenientInputText(None))
                    }
                    fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                        Ok(LenientInputText(None))
                    }
                    fn visit_unit<E>(self) -> Result<Self::Value, E> {
                        Ok(LenientInputText(None))
                    }
                    fn visit_seq<A: SeqAccess<'de>>(
                        self,
                        mut seq: A,
                    ) -> Result<Self::Value, A::Error> {
                        while seq.next_element::<IgnoredAny>()?.is_some() {}
                        Ok(LenientInputText(None))
                    }
                    fn visit_map<A: MapAccess<'de>>(
                        self,
                        mut map: A,
                    ) -> Result<Self::Value, A::Error> {
                        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                        Ok(LenientInputText(None))
                    }
                }
                d.deserialize_any(V)
            }
        }

        struct Block {
            btype: Option<String>,
            text: Option<InputTextPart>,
        }
        impl FromJsonMap for Block {
            fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
                let mut btype = None;
                let mut text = None;
                while let Some(key) = map.next_key::<FieldKey>()? {
                    match key.as_str() {
                        "type" => btype = map.next_value::<LenientString>()?.0,
                        "text" => text = map.next_value::<LenientInputText>()?.0,
                        // Deliberately skips `image_url` (multi-MB base64 screenshots!) with zero alloc.
                        _ => skip_value(&mut map)?,
                    }
                }
                Ok(Self { btype, text })
            }
        }
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = CodexOutputSummary;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("codex tool output")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(CodexOutputSummary::from_str_output(v, true))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut inner = None;
                while let Some(key) = map.next_key::<FieldKey>()? {
                    if key.as_str() == "output" {
                        inner = map.next_value::<WrappedStr>()?.0;
                    } else {
                        skip_value(&mut map)?;
                    }
                }
                Ok(inner.unwrap_or_default())
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut parts: Vec<InputTextPart> = Vec::new();
                while let Some(block) = seq.next_element::<LenientObj<Block>>()? {
                    if let Some(b) = block.0 {
                        if b.btype.as_deref() == Some("input_text") {
                            if let Some(text) = b.text {
                                parts.push(text);
                            }
                        }
                    }
                }
                let custom_status = match parts.first() {
                    Some(InputTextPart::Small(s)) => custom_status_from_str(s),
                    Some(InputTextPart::Large { custom_status, .. }) => *custom_status,
                    None => AgentEventStatus::Unknown,
                };
                let exit_code = parts.iter().find_map(|p| match p {
                    InputTextPart::Small(s) => exit_code_from_output(Some(s)),
                    InputTextPart::Large { exit_code, .. } => *exit_code,
                });
                let is_failure =
                    exit_code.is_some_and(|c| c != 0) || custom_status == AgentEventStatus::Failure;
                let failure_error = if is_failure && !parts.is_empty() {
                    if parts.iter().all(|p| matches!(p, InputTextPart::Small(_))) {
                        let joined = parts
                            .into_iter()
                            .filter_map(|p| match p {
                                InputTextPart::Small(s) => Some(s),
                                InputTextPart::Large { .. } => None,
                            })
                            .collect::<Vec<_>>()
                            .join("\n");
                        Some(PreparedError::from_failure(
                            (!joined.is_empty()).then_some(joined.as_str()),
                        ))
                    } else {
                        let mut acc: Option<PreparedError> = None;
                        for part in parts {
                            let next = match part {
                                InputTextPart::Large { error, .. } => Some(error),
                                InputTextPart::Small(s) => {
                                    (!s.is_empty()).then(|| PreparedError::from_failure(Some(&s)))
                                }
                            };
                            if let Some(next) = next {
                                acc = Some(match acc.take() {
                                    Some(prev) => prev.join_failure(next),
                                    None => next,
                                });
                            }
                        }
                        acc
                    }
                } else {
                    None
                };
                Ok(CodexOutputSummary {
                    pr_links: Vec::new(),
                    exit_code,
                    custom_status,
                    failure_error,
                })
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(CodexOutputSummary::default())
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(CodexOutputSummary::default())
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(CodexOutputSummary::default())
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(CodexOutputSummary::default())
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(CodexOutputSummary::default())
            }
        }
        deserializer.deserialize_any(V)
    }
}
