// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. The per-source fan-out that turns one parsed session into the typed
// `AgentIngestFacts` bundle the collector-sync uploader (3b) wraps in an `AgentIngestEnvelope`.
// Trace Flow owns the contract, IDs, pricing, redaction, and storage around this code.

//! Per-session fact assembly.
//!
//! [`session_facts`] is the collector-parser's public entrypoint: given one session's transcript
//! records and its [`SessionContext`], it dispatches on [`AgentSource`] and runs every emitter for
//! that source, collecting the results into a single [`AgentIngestFacts`] bundle. It is a pure
//! fan-out — each field is exactly the matching emitter's output, so the bundle's identity,
//! redaction, and token rules stay entirely the emitters' (this layer adds none of its own).
//!
//! Source coverage:
//! - **Claude Code** emits messages, tool events, file events, and PR links from the records left after
//!   [`drop_fork_copies`] removes history copied from a forked session's parent and
//!   [`drop_reappended_records`] removes the compact-boundary tail copies. It has no capability
//!   snapshots — that signal is Codex `session_meta`-only — so `capability_snapshots` is empty by
//!   design, not a missing emitter.
//! - **Codex CLI** emits all five fact kinds.
//! - **Cursor** emits messages, tool events, file events, and PR links from its `state.vscdb` bubbles.
//!   It has no capability snapshots in v1 (the `cursorRules`/`mcpDescriptors` surface is deferred), so
//!   `capability_snapshots` is empty by design, not a missing emitter.

use collector_contracts::enums::AgentSource;
use collector_contracts::envelope::AgentIngestFacts;
use serde_json::Value;

use crate::claude_records::{drop_fork_copies, drop_reappended_records};
use crate::emit_antigravity::antigravity_message_facts;
use crate::emit_antigravity_files::antigravity_file_facts;
use crate::emit_antigravity_tools::antigravity_tool_facts;
use crate::emit_claude::claude_message_facts;
use crate::emit_claude_files::claude_file_facts;
use crate::emit_claude_tools::claude_tool_facts;
use crate::emit_codex::codex_message_facts;
use crate::emit_codex_caps::codex_capability_facts;
use crate::emit_codex_files::codex_file_facts;
use crate::emit_codex_tools::codex_tool_facts;
use crate::emit_cursor::cursor_message_facts;
use crate::emit_cursor_files::cursor_file_facts;
use crate::emit_cursor_tools::cursor_tool_facts;
use crate::emit_muse::muse_message_facts;
use crate::emit_muse_files::muse_file_facts;
use crate::emit_muse_tools::muse_tool_facts;
use crate::emit_pr_links::{
    antigravity_pr_link_facts, claude_pr_link_facts, codex_pr_link_facts, cursor_pr_link_facts,
    muse_pr_link_facts,
};
use crate::session_context::SessionContext;

/// Run every emitter for `source` over one session's `records` and collect the typed
/// [`AgentIngestFacts`] bundle. Pure fan-out: see the module docs for the per-source coverage.
pub fn session_facts(
    source: AgentSource,
    records: &[Value],
    ctx: &SessionContext,
) -> AgentIngestFacts {
    match source {
        AgentSource::Claude => {
            let own = drop_fork_copies(records);
            let records = drop_reappended_records(&own);
            AgentIngestFacts {
                messages: claude_message_facts(&records, ctx),
                tool_events: claude_tool_facts(&records, ctx),
                file_events: claude_file_facts(&records, ctx),
                capability_snapshots: Vec::new(),
                pull_request_links: claude_pr_link_facts(&records, ctx),
            }
        }
        AgentSource::Codex => AgentIngestFacts {
            messages: codex_message_facts(records, ctx),
            tool_events: codex_tool_facts(records, ctx),
            file_events: codex_file_facts(records, ctx),
            capability_snapshots: codex_capability_facts(records, ctx),
            pull_request_links: codex_pr_link_facts(records, ctx),
        },
        AgentSource::Cursor => AgentIngestFacts {
            messages: cursor_message_facts(records, ctx),
            tool_events: cursor_tool_facts(records, ctx),
            file_events: cursor_file_facts(records, ctx),
            // Cursor capability snapshots (cursorRules/mcpDescriptors) are deferred enrichment.
            capability_snapshots: Vec::new(),
            pull_request_links: cursor_pr_link_facts(records, ctx),
        },
        AgentSource::Antigravity => AgentIngestFacts {
            messages: antigravity_message_facts(records, ctx),
            tool_events: antigravity_tool_facts(records, ctx),
            file_events: antigravity_file_facts(records, ctx),
            capability_snapshots: Vec::new(),
            pull_request_links: antigravity_pr_link_facts(records, ctx),
        },
        AgentSource::Muse => AgentIngestFacts {
            messages: muse_message_facts(records, ctx),
            tool_events: muse_tool_facts(records, ctx),
            file_events: muse_file_facts(records, ctx),
            capability_snapshots: Vec::new(),
            pull_request_links: muse_pr_link_facts(records, ctx),
        },
    }
}
