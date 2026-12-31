// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. Single-pass streaming parser for Claude Code JSONL transcripts.

//! Streaming Claude Code transcript parser.
//!
//! Reads a Claude JSONL stream line by line into compact typed state without retaining raw
//! `serde_json::Value` trees. Huge `toolUseResult.stdout`, `attachment`, `thinking`, image, and
//! `tool_result` bodies are skipped or reduced on the single line where they appear, cutting peak
//! memory on multi-GB transcripts by orders of magnitude while producing facts identical to
//! [`crate::assemble::session_facts`].

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::path::Path;

use collector_contracts::enums::{
    AgentEventStatus, AgentFileOperation, AgentMessageRole, CacheCoverage, PullRequestLinkEvidence,
    TokenCoverage,
};
use collector_contracts::envelope::AgentIngestFacts;
use collector_contracts::facts::{AgentFileEventFact, AgentMessageFact, AgentToolEventFact};
use serde::de::{Deserialize, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};

use crate::claude_usage::ClaudeMessageUsage;
use crate::emit_pr_links::{parse_pr_links, PrLink};
use crate::lenient_de::{
    skip_value, trim_nonempty, FieldKey, FromJsonMap, IsObject, LenientBool, LenientI64,
    LenientObj, LenientString,
};
use crate::paths::relativize_repo_path;
use crate::session_context::SessionContext;
use crate::stream_common::{
    ErrorTextOrPrepared, PrLinksOnly, PreparedCommand, PreparedError, StreamingPrLinks,
    INLINE_ERROR_TEXT_CAP,
};
use crate::timestamp::rfc3339_to_epoch_ms;

const SUBAGENT_SPAWN_TOOL_NAMES: [&str; 2] = ["Task", "Agent"];

/// Session metadata extracted from a Claude transcript stream (mirrors `ClaudeSessionFields`).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ClaudeStreamMeta {
    pub vendor_session_id: String,
    pub agent_id: String,
    pub vendor_started_at: Option<i64>,
    pub cwd: Option<String>,
    pub git_branch: Option<String>,
}

/// Streaming accumulator for one Claude Code JSONL transcript.
#[derive(Debug, Default)]
pub struct ClaudeSessionStream {
    meta: ClaudeStreamMeta,
    seen_uuids: HashSet<String>,
    usage_by_id: HashMap<String, ClaudeMessageUsage>,
    spawns: HashSet<String>,
    seen_assistant_ids: HashSet<String>,
    seen_user_ids: HashSet<String>,
    messages: Vec<PendingMessage>,
    next_block_index: HashMap<String, i64>,
    seen_tool_use_ids: HashSet<String>,
    seen_file_tool_use_ids: HashSet<String>,
    tool_uses: Vec<PendingToolUse>,
    tool_results: HashMap<String, PendingToolResult>,
    file_events: Vec<PendingFileEvent>,
    pr_links: StreamingPrLinks,
}

#[derive(Debug)]
struct PendingMessage {
    role: AgentMessageRole,
    vendor_message_id: Option<String>,
    turn_index: i64,
    timestamp_ms: Option<i64>,
    model: String,
    is_sidechain: bool,
}

#[derive(Debug)]
struct PendingToolUse {
    message_id: String,
    tool_use_id: String,
    block_index: i64,
    timestamp_ms: Option<i64>,
    tool_name: String,
    command: PreparedCommand,
    raw_file_path: Option<String>,
}

#[derive(Debug)]
struct PendingToolResult {
    status: AgentEventStatus,
    duration_ms: Option<i64>,
    error: Option<PreparedError>,
}

#[derive(Debug)]
struct PendingFileEvent {
    message_id: String,
    block_index: i64,
    operation: AgentFileOperation,
    raw_path: String,
    timestamp_ms: Option<i64>,
}

impl ClaudeSessionStream {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn meta(&self) -> &ClaudeStreamMeta {
        &self.meta
    }

    pub fn push_line(&mut self, line: ClaudeLine) {
        let Some(rec) = line.0 else {
            return;
        };
        if rec.is_fork_copy {
            return;
        }

        // Session fields run over all non-fork records (before compact-boundary uuid dedup),
        // matching `claude_session_fields`.
        if self.meta.vendor_session_id.is_empty() {
            if let Some(s) = rec.session_id.as_deref().and_then(trim_nonempty) {
                self.meta.vendor_session_id = s;
            }
        }
        if self.meta.agent_id.is_empty() {
            if let Some(s) = rec.agent_id.as_deref().and_then(trim_nonempty) {
                self.meta.agent_id = s;
            }
        }
        if self.meta.cwd.is_none() {
            self.meta.cwd = rec.cwd.as_deref().and_then(trim_nonempty);
        }
        if self.meta.git_branch.is_none() {
            self.meta.git_branch = rec.git_branch.as_deref().and_then(trim_nonempty);
        }
        let timestamp_ms = rec.timestamp.as_deref().and_then(rfc3339_to_epoch_ms);
        if let Some(ts) = timestamp_ms {
            self.meta.vendor_started_at = Some(match self.meta.vendor_started_at {
                Some(prev) => prev.min(ts),
                None => ts,
            });
        }

        // Compact-boundary dedup: keep only the first occurrence of each `uuid`.
        if let Some(uuid) = rec.uuid.as_ref() {
            if !self.seen_uuids.insert(uuid.clone()) {
                return;
            }
        }

        let record_type = rec.record_type.as_deref();
        let source_event_id = rec.uuid.as_deref();

        if let Some(msg) = rec.message {
            // Usage collapse (independent of top-level `type`, matching `claude_usage.rs`).
            if let (Some(id), Some(usage)) = (msg.id.as_ref(), msg.usage) {
                self.usage_by_id
                    .insert(id.clone(), usage.into_usage(id.clone()));
            }

            // Messages emission.
            match record_type {
                Some("assistant") => {
                    if let Some(id) = msg.id.as_ref() {
                        if self.seen_assistant_ids.insert(id.clone()) {
                            let turn_index = self.messages.len() as i64;
                            self.messages.push(PendingMessage {
                                role: AgentMessageRole::Assistant,
                                vendor_message_id: Some(id.clone()),
                                turn_index,
                                timestamp_ms,
                                model: msg.model.unwrap_or_default(),
                                is_sidechain: rec.is_sidechain,
                            });
                        }
                    }
                }
                Some("user") if msg.content.is_text_bearing_user() => {
                    let keep = match rec.uuid.as_ref() {
                        Some(uuid) => self.seen_user_ids.insert(uuid.clone()),
                        None => true,
                    };
                    if keep {
                        let turn_index = self.messages.len() as i64;
                        self.messages.push(PendingMessage {
                            role: AgentMessageRole::User,
                            vendor_message_id: rec.uuid.clone(),
                            turn_index,
                            timestamp_ms,
                            model: String::new(),
                            is_sidechain: rec.is_sidechain,
                        });
                    }
                }
                _ => {}
            }

            // Process content blocks (tool_use, tool_result, file events, spawns, PR links).
            match msg.content {
                ClaudeContent::TextPrLinks(links) => {
                    if record_type == Some("user") {
                        self.pr_links.push_links(
                            links,
                            source_event_id,
                            timestamp_ms,
                            PullRequestLinkEvidence::TranscriptRecord,
                        );
                    }
                }
                ClaudeContent::Blocks(blocks) => {
                    let sidecar_interrupted =
                        rec.tool_use_result.as_ref().is_some_and(|s| s.interrupted);
                    let sidecar_duration = rec.tool_use_result.as_ref().and_then(|s| s.duration_ms);
                    let sidecar_stderr = rec
                        .tool_use_result
                        .and_then(|s| s.stderr.into_prepared_failure());

                    // Compute block cursor once if this record has a `message.id`.
                    let mut block_cursor = msg
                        .id
                        .as_ref()
                        .map(|id| *self.next_block_index.get(id).unwrap_or(&0));

                    for block in blocks {
                        let current_index = block_cursor;
                        if let Some(c) = block_cursor {
                            block_cursor = Some(c + 1);
                        }
                        let btype = block.block_type.as_deref();

                        // Spawn detection (matches `spawning_message_ids`).
                        if btype == Some("tool_use") {
                            if let (Some(id), Some(name)) = (msg.id.as_ref(), block.name.as_deref())
                            {
                                if SUBAGENT_SPAWN_TOOL_NAMES.contains(&name) {
                                    self.spawns.insert(id.clone());
                                }
                            }
                        }

                        // PR links on assistant text, user text, and user tool_result.
                        match (record_type, btype) {
                            (Some("assistant"), Some("text")) => {
                                if let Some(links) = block.text_pr_links {
                                    self.pr_links.push_links(
                                        links,
                                        source_event_id,
                                        timestamp_ms,
                                        PullRequestLinkEvidence::AssistantText,
                                    );
                                }
                            }
                            (Some("user"), Some("text")) => {
                                if let Some(links) = block.text_pr_links {
                                    self.pr_links.push_links(
                                        links,
                                        source_event_id,
                                        timestamp_ms,
                                        PullRequestLinkEvidence::TranscriptRecord,
                                    );
                                }
                            }
                            (Some("user"), Some("tool_result")) => {
                                self.pr_links.push_links(
                                    block.result_content.pr_links,
                                    source_event_id,
                                    timestamp_ms,
                                    PullRequestLinkEvidence::ToolOutput,
                                );
                            }
                            _ => {}
                        }

                        // Tool result resolution (matches `tool_fold::resolve_results`).
                        if btype == Some("tool_result") {
                            if let Some(tool_use_id) = block.tool_use_id {
                                let status = if sidecar_interrupted {
                                    AgentEventStatus::Unknown
                                } else if block.is_error {
                                    AgentEventStatus::Failure
                                } else {
                                    AgentEventStatus::Success
                                };
                                let error = if status == AgentEventStatus::Failure {
                                    Some(
                                        sidecar_stderr
                                            .clone()
                                            .or_else(|| {
                                                block.result_content.error.into_prepared_failure()
                                            })
                                            .unwrap_or_else(|| PreparedError::from_failure(None)),
                                    )
                                } else {
                                    None
                                };
                                self.tool_results.insert(
                                    tool_use_id,
                                    PendingToolResult {
                                        status,
                                        duration_ms: sidecar_duration,
                                        error,
                                    },
                                );
                            }
                        }

                        // Tool use + file events (only when `message.id` is present).
                        if btype == Some("tool_use") {
                            if let (Some(message_id), Some(block_index)) =
                                (msg.id.as_ref(), current_index)
                            {
                                let (cmd_opt, file_path_opt) = match block.input {
                                    Some(inp) => (inp.command, inp.file_path),
                                    None => (None, None),
                                };
                                // File event emitter (allows id-less tool_use; separate dedup set).
                                if let Some(op) =
                                    block.name.as_deref().and_then(claude_file_operation)
                                {
                                    let keep_file = match block.id.as_ref() {
                                        Some(id) => self.seen_file_tool_use_ids.insert(id.clone()),
                                        None => true,
                                    };
                                    if keep_file {
                                        if let Some(path) = file_path_opt.as_ref() {
                                            self.file_events.push(PendingFileEvent {
                                                message_id: message_id.clone(),
                                                block_index,
                                                operation: op,
                                                raw_path: path.clone(),
                                                timestamp_ms,
                                            });
                                        }
                                    }
                                }
                                // Tool event emitter (requires `id`).
                                if let Some(tool_use_id) = block.id {
                                    if self.seen_tool_use_ids.insert(tool_use_id.clone()) {
                                        self.tool_uses.push(PendingToolUse {
                                            message_id: message_id.clone(),
                                            tool_use_id,
                                            block_index,
                                            timestamp_ms,
                                            tool_name: block.name.unwrap_or_default(),
                                            command: PreparedCommand::from_shell(
                                                cmd_opt.as_deref(),
                                            ),
                                            raw_file_path: file_path_opt,
                                        });
                                    }
                                }
                            }
                        }
                    }

                    if let (Some(id), Some(cursor)) = (msg.id, block_cursor) {
                        self.next_block_index.insert(id, cursor);
                    }
                }
                ClaudeContent::None => {}
            }
        }
    }

    pub fn finish(self, ctx: &SessionContext) -> AgentIngestFacts {
        let repo_root = Path::new(&ctx.repo_root);
        let messages = self
            .messages
            .into_iter()
            .map(|msg| {
                let event_at = msg.timestamp_ms.or(ctx.vendor_started_at).unwrap_or(0);
                if msg.role == AgentMessageRole::User {
                    AgentMessageFact {
                        parent_vendor_session_id: String::new(),
                        vendor_session_id: ctx.vendor_session_id.clone(),
                        vendor_message_id: msg.vendor_message_id,
                        turn_index: msg.turn_index,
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
                        is_sidechain: msg.is_sidechain,
                        agent_id: ctx.agent_id.clone(),
                        normalized_git_remote: ctx.normalized_git_remote.clone(),
                        repo_path_fallback: ctx.repo_path_fallback.clone(),
                        git_branch: ctx.git_branch.clone(),
                        git_head_sha: ctx.git_head_sha.clone(),
                        vendor_started_at: ctx.vendor_started_at,
                        dropped_sensitive: 0,
                    }
                } else {
                    let usage = msg
                        .vendor_message_id
                        .as_deref()
                        .and_then(|id| self.usage_by_id.get(id));
                    let is_spawn = msg
                        .vendor_message_id
                        .as_deref()
                        .is_some_and(|id| self.spawns.contains(id));
                    let has_usage = usage.is_some();
                    let u = usage.cloned().unwrap_or_default();
                    AgentMessageFact {
                        parent_vendor_session_id: String::new(),
                        vendor_session_id: ctx.vendor_session_id.clone(),
                        vendor_message_id: msg.vendor_message_id,
                        turn_index: msg.turn_index,
                        role: AgentMessageRole::Assistant,
                        event_at,
                        model: msg.model,
                        input_tokens: u.input_tokens,
                        output_tokens: u.output_tokens,
                        cache_read_tokens: u.cache_read_tokens,
                        cache_creation_tokens: u.cache_creation_tokens,
                        cache_creation_5m_tokens: u.cache_creation_5m_tokens,
                        cache_creation_1h_tokens: u.cache_creation_1h_tokens,
                        reasoning_tokens: u.reasoning_tokens,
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
                        is_subagent_spawn: is_spawn,
                        is_sidechain: msg.is_sidechain,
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
            .tool_uses
            .into_iter()
            .map(|tool| {
                let result = self.tool_results.get(&tool.tool_use_id);
                let status = result.map_or(AgentEventStatus::Unknown, |r| r.status);
                let duration_ms = result.and_then(|r| r.duration_ms);
                let err = result
                    .and_then(|r| r.error.as_ref())
                    .cloned()
                    .unwrap_or_else(PreparedError::non_failure);
                let is_navigation = tool.command.is_navigation;
                let navigation_kind = tool.command.navigation_kind;
                let navigation_hint_coverage = tool.command.navigation_hint_coverage;
                let command_family = tool.command.classification.family.clone();
                let command_program = tool.command.classification.program.clone();
                let command_subcommand = tool.command.classification.subcommand.clone();
                let command_excerpt = tool.command.command_excerpt.clone();
                let (navigation_path_hint, navigation_pattern_hint, cmd_dropped) =
                    tool.command.finish_hints(err.excerpt.len());
                let repo_relative_paths = tool
                    .raw_file_path
                    .as_deref()
                    .map(|p| vec![relativize_repo_path(repo_root, p)])
                    .unwrap_or_default();
                AgentToolEventFact {
                    vendor_session_id: ctx.vendor_session_id.clone(),
                    vendor_message_id: Some(tool.message_id),
                    tool_use_id: Some(tool.tool_use_id),
                    source_block_index: tool.block_index,
                    event_at: tool.timestamp_ms.or(ctx.vendor_started_at).unwrap_or(0),
                    tool_name: tool.tool_name,
                    command_family,
                    command_program,
                    command_subcommand,
                    status,
                    error_category: err.category,
                    error_category_coverage: err.coverage,
                    exit_code: None,
                    duration_ms,
                    is_navigation,
                    navigation_kind,
                    navigation_hint_coverage,
                    navigation_path_hint,
                    navigation_pattern_hint,
                    repo_relative_paths,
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
                vendor_message_id: Some(ev.message_id),
                source_block_index: ev.block_index,
                normalized_repo_path: relativize_repo_path(repo_root, &ev.raw_path),
                operation: ev.operation,
                event_at: ev.timestamp_ms.or(ctx.vendor_started_at).unwrap_or(0),
                dropped_sensitive: 0,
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

fn claude_file_operation(name: &str) -> Option<AgentFileOperation> {
    match name {
        "Read" => Some(AgentFileOperation::Read),
        "Write" => Some(AgentFileOperation::Write),
        "Edit" | "MultiEdit" => Some(AgentFileOperation::Edit),
        _ => None,
    }
}

// --- Lenient, zero-bloat line deserialization ---

pub struct ClaudeLine(Option<ClaudeRecord>);

impl<'de> Deserialize<'de> for ClaudeLine {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(ClaudeLine(
            LenientObj::<ClaudeRecord>::deserialize(deserializer)?.0,
        ))
    }
}

struct ClaudeRecord {
    record_type: Option<String>,
    uuid: Option<String>,
    session_id: Option<String>,
    agent_id: Option<String>,
    cwd: Option<String>,
    git_branch: Option<String>,
    timestamp: Option<String>,
    is_fork_copy: bool,
    is_sidechain: bool,
    message: Option<ClaudeMessage>,
    tool_use_result: Option<ClaudeToolUseResult>,
}

impl FromJsonMap for ClaudeRecord {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut rec = Self {
            record_type: None,
            uuid: None,
            session_id: None,
            agent_id: None,
            cwd: None,
            git_branch: None,
            timestamp: None,
            is_fork_copy: false,
            is_sidechain: false,
            message: None,
            tool_use_result: None,
        };
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "type" => rec.record_type = map.next_value::<LenientString>()?.0,
                "uuid" => rec.uuid = map.next_value::<LenientString>()?.0,
                "sessionId" => rec.session_id = map.next_value::<LenientString>()?.0,
                "agentId" => rec.agent_id = map.next_value::<LenientString>()?.0,
                "cwd" => rec.cwd = map.next_value::<LenientString>()?.0,
                "gitBranch" => rec.git_branch = map.next_value::<LenientString>()?.0,
                "timestamp" => rec.timestamp = map.next_value::<LenientString>()?.0,
                "forkedFrom" => rec.is_fork_copy = map.next_value::<IsObject>()?.0,
                "isSidechain" => {
                    rec.is_sidechain = map.next_value::<LenientBool>()?.0.unwrap_or(false)
                }
                "message" => rec.message = map.next_value::<LenientObj<ClaudeMessage>>()?.0,
                "toolUseResult" => {
                    rec.tool_use_result = map.next_value::<LenientObj<ClaudeToolUseResult>>()?.0
                }
                _ => skip_value(&mut map)?,
            }
        }
        Ok(rec)
    }
}

struct ClaudeMessage {
    id: Option<String>,
    model: Option<String>,
    usage: Option<ClaudeRawUsage>,
    content: ClaudeContent,
}

impl FromJsonMap for ClaudeMessage {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut msg = Self {
            id: None,
            model: None,
            usage: None,
            content: ClaudeContent::None,
        };
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "id" => msg.id = map.next_value::<LenientString>()?.0,
                "model" => msg.model = map.next_value::<LenientString>()?.0,
                "usage" => msg.usage = map.next_value::<LenientObj<ClaudeRawUsage>>()?.0,
                "content" => msg.content = map.next_value::<ClaudeContent>()?,
                _ => skip_value(&mut map)?,
            }
        }
        Ok(msg)
    }
}

struct ClaudeRawUsage {
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_creation_tokens: Option<i64>,
    cache_creation_5m_tokens: i64,
    cache_creation_1h_tokens: i64,
}

impl ClaudeRawUsage {
    fn into_usage(self, message_id: String) -> ClaudeMessageUsage {
        let cache_creation_tokens = self
            .cache_creation_tokens
            .unwrap_or(self.cache_creation_5m_tokens + self.cache_creation_1h_tokens);
        ClaudeMessageUsage {
            message_id,
            input_tokens: self.input_tokens,
            output_tokens: self.output_tokens,
            cache_read_tokens: self.cache_read_tokens,
            cache_creation_tokens,
            cache_creation_5m_tokens: self.cache_creation_5m_tokens,
            cache_creation_1h_tokens: self.cache_creation_1h_tokens,
            reasoning_tokens: 0,
            total_tokens: self.input_tokens
                + self.output_tokens
                + self.cache_read_tokens
                + cache_creation_tokens,
        }
    }
}

struct CacheCreationBreakdown {
    c5m: i64,
    c1h: i64,
}

impl FromJsonMap for CacheCreationBreakdown {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut out = Self { c5m: 0, c1h: 0 };
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "ephemeral_5m_input_tokens" => {
                    out.c5m = map.next_value::<LenientI64>()?.0.unwrap_or(0)
                }
                "ephemeral_1h_input_tokens" => {
                    out.c1h = map.next_value::<LenientI64>()?.0.unwrap_or(0)
                }
                _ => skip_value(&mut map)?,
            }
        }
        Ok(out)
    }
}

impl FromJsonMap for ClaudeRawUsage {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut u = Self {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_creation_tokens: None,
            cache_creation_5m_tokens: 0,
            cache_creation_1h_tokens: 0,
        };
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "input_tokens" => u.input_tokens = map.next_value::<LenientI64>()?.0.unwrap_or(0),
                "output_tokens" => u.output_tokens = map.next_value::<LenientI64>()?.0.unwrap_or(0),
                "cache_read_input_tokens" => {
                    u.cache_read_tokens = map.next_value::<LenientI64>()?.0.unwrap_or(0)
                }
                "cache_creation_input_tokens" => {
                    u.cache_creation_tokens = map.next_value::<LenientI64>()?.0
                }
                "cache_creation" => {
                    if let Some(b) = map.next_value::<LenientObj<CacheCreationBreakdown>>()?.0 {
                        u.cache_creation_5m_tokens = b.c5m;
                        u.cache_creation_1h_tokens = b.c1h;
                    }
                }
                _ => skip_value(&mut map)?,
            }
        }
        Ok(u)
    }
}

struct ClaudeToolUseResult {
    interrupted: bool,
    duration_ms: Option<i64>,
    stderr: ErrorTextOrPrepared,
}

impl FromJsonMap for ClaudeToolUseResult {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut out = Self {
            interrupted: false,
            duration_ms: None,
            stderr: ErrorTextOrPrepared::None,
        };
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "interrupted" => {
                    out.interrupted = map.next_value::<LenientBool>()?.0.unwrap_or(false)
                }
                "durationMs" => out.duration_ms = map.next_value::<LenientI64>()?.0,
                "stderr" => out.stderr = map.next_value::<ErrorTextOrPrepared>()?,
                // Deliberately skips `stdout`, `file`, `content`, etc. without allocating.
                _ => skip_value(&mut map)?,
            }
        }
        Ok(out)
    }
}

enum ClaudeContent {
    None,
    TextPrLinks(Vec<PrLink>),
    Blocks(Vec<ClaudeBlock>),
}

impl ClaudeContent {
    fn is_text_bearing_user(&self) -> bool {
        match self {
            Self::TextPrLinks(_) => true,
            Self::Blocks(blocks) => blocks
                .iter()
                .any(|b| b.block_type.as_deref() == Some("text")),
            Self::None => false,
        }
    }
}

impl<'de> Deserialize<'de> for ClaudeContent {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = ClaudeContent;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("string, array, or other json")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(ClaudeContent::TextPrLinks(parse_pr_links(v)))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut blocks = Vec::new();
                while let Some(block) = seq.next_element::<ClaudeBlock>()? {
                    blocks.push(block);
                }
                Ok(ClaudeContent::Blocks(blocks))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(ClaudeContent::None)
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(ClaudeContent::None)
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(ClaudeContent::None)
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(ClaudeContent::None)
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(ClaudeContent::None)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(ClaudeContent::None)
            }
        }
        deserializer.deserialize_any(V)
    }
}

#[derive(Default)]
struct ClaudeBlock {
    block_type: Option<String>,
    id: Option<String>,
    name: Option<String>,
    text_pr_links: Option<Vec<PrLink>>,
    tool_use_id: Option<String>,
    is_error: bool,
    input: Option<ClaudeToolInput>,
    result_content: ClaudeResultContent,
}

impl FromJsonMap for ClaudeBlock {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut block = Self::default();
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "type" => block.block_type = map.next_value::<LenientString>()?.0,
                "id" => block.id = map.next_value::<LenientString>()?.0,
                "name" => block.name = map.next_value::<LenientString>()?.0,
                "text" => block.text_pr_links = map.next_value::<PrLinksOnly>()?.0,
                "tool_use_id" => block.tool_use_id = map.next_value::<LenientString>()?.0,
                "is_error" => block.is_error = map.next_value::<LenientBool>()?.0.unwrap_or(false),
                "input" => block.input = map.next_value::<LenientObj<ClaudeToolInput>>()?.0,
                "content" => block.result_content = map.next_value::<ClaudeResultContent>()?,
                // Deliberately skips `thinking`, `signature`, `source` (base64 images), etc.
                _ => skip_value(&mut map)?,
            }
        }
        Ok(block)
    }
}

impl<'de> Deserialize<'de> for ClaudeBlock {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(LenientObj::<ClaudeBlock>::deserialize(deserializer)?
            .0
            .unwrap_or_default())
    }
}

struct ClaudeToolInput {
    command: Option<String>,
    file_path: Option<String>,
}

impl FromJsonMap for ClaudeToolInput {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut out = Self {
            command: None,
            file_path: None,
        };
        while let Some(key) = map.next_key::<FieldKey>()? {
            match key.as_str() {
                "command" => out.command = map.next_value::<LenientString>()?.0,
                "file_path" => out.file_path = map.next_value::<LenientString>()?.0,
                // Deliberately skips `content`, `old_string`, `new_string`, `edits`, etc.
                _ => skip_value(&mut map)?,
            }
        }
        Ok(out)
    }
}

#[derive(Default)]
struct ClaudeResultContent {
    pr_links: Vec<PrLink>,
    error: ErrorTextOrPrepared,
}

enum TextPartError {
    Empty,
    Small(String),
    Large(PreparedError),
}

struct TextPart {
    pr_links: Vec<PrLink>,
    error: TextPartError,
}

struct LenientTextPartStr(Option<TextPart>);

impl<'de> Deserialize<'de> for LenientTextPartStr {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = LenientTextPartStr;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("text part string")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                let error = if v.len() <= INLINE_ERROR_TEXT_CAP {
                    if v.is_empty() {
                        TextPartError::Empty
                    } else {
                        TextPartError::Small(v.to_string())
                    }
                } else {
                    match ErrorTextOrPrepared::from_trimmed_str(v) {
                        ErrorTextOrPrepared::None => TextPartError::Empty,
                        ErrorTextOrPrepared::Raw(s) => TextPartError::Small(s),
                        ErrorTextOrPrepared::Prepared(p) => TextPartError::Large(p),
                    }
                };
                Ok(LenientTextPartStr(Some(TextPart {
                    pr_links: parse_pr_links(v),
                    error,
                })))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(LenientTextPartStr(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(LenientTextPartStr(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(LenientTextPartStr(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(LenientTextPartStr(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(LenientTextPartStr(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(LenientTextPartStr(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(LenientTextPartStr(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

struct TextPartObj(Option<TextPart>);

impl FromJsonMap for TextPartObj {
    fn from_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<Self, A::Error> {
        let mut part = None;
        while let Some(key) = map.next_key::<FieldKey>()? {
            if key.as_str() == "text" {
                part = map.next_value::<LenientTextPartStr>()?.0;
            } else {
                skip_value(&mut map)?;
            }
        }
        Ok(Self(part))
    }
}

impl<'de> Deserialize<'de> for ClaudeResultContent {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = ClaudeResultContent;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("string, array, or other json")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(ClaudeResultContent {
                    pr_links: parse_pr_links(v),
                    error: ErrorTextOrPrepared::from_trimmed_str(v),
                })
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut pr_links = Vec::new();
                let mut raw_parts: Vec<String> = Vec::new();
                let mut raw_len = 0usize;
                let mut folded: Option<PreparedError> = None;

                let fold_part = |acc: &mut Option<PreparedError>, next: PreparedError| {
                    *acc = Some(match acc.take() {
                        Some(prev) => prev.join_failure(next),
                        None => next,
                    });
                };

                while let Some(part) = seq.next_element::<LenientObj<TextPartObj>>()? {
                    if let Some(TextPartObj(Some(tp))) = part.0 {
                        pr_links.extend(tp.pr_links);
                        match tp.error {
                            TextPartError::Empty => {}
                            TextPartError::Small(s) => {
                                if folded.is_none()
                                    && raw_len.saturating_add(s.len()) <= INLINE_ERROR_TEXT_CAP
                                {
                                    raw_len = raw_len.saturating_add(s.len());
                                    raw_parts.push(s);
                                } else {
                                    if !raw_parts.is_empty() {
                                        let joined = raw_parts.join("\n");
                                        raw_parts.clear();
                                        if let Some(trimmed) = trim_nonempty(&joined) {
                                            fold_part(
                                                &mut folded,
                                                PreparedError::from_failure(Some(&trimmed)),
                                            );
                                        }
                                    }
                                    if let Some(trimmed) = trim_nonempty(&s) {
                                        fold_part(
                                            &mut folded,
                                            PreparedError::from_failure(Some(&trimmed)),
                                        );
                                    }
                                }
                            }
                            TextPartError::Large(p) => {
                                if !raw_parts.is_empty() {
                                    let joined = raw_parts.join("\n");
                                    raw_parts.clear();
                                    if let Some(trimmed) = trim_nonempty(&joined) {
                                        fold_part(
                                            &mut folded,
                                            PreparedError::from_failure(Some(&trimmed)),
                                        );
                                    }
                                }
                                fold_part(&mut folded, p);
                            }
                        }
                    }
                }
                let error = if let Some(p) = folded {
                    ErrorTextOrPrepared::Prepared(p)
                } else if raw_parts.is_empty() {
                    ErrorTextOrPrepared::None
                } else {
                    let joined = raw_parts.join("\n");
                    match trim_nonempty(&joined) {
                        Some(trimmed) => ErrorTextOrPrepared::Raw(trimmed),
                        None => ErrorTextOrPrepared::None,
                    }
                };
                Ok(ClaudeResultContent { pr_links, error })
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(ClaudeResultContent::default())
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(ClaudeResultContent::default())
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(ClaudeResultContent::default())
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(ClaudeResultContent::default())
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(ClaudeResultContent::default())
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(ClaudeResultContent::default())
            }
        }
        deserializer.deserialize_any(V)
    }
}
