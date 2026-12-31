// SPDX-License-Identifier: Apache-2.0
// Vendored and refactored from otto-parser/src/lib.rs (~/src/otto, 2026-05-25).
// Trace Flow owns the contract, IDs, pricing, redaction, and storage around this code.

//! Trace Flow Collector parser.
//!
//! Turns local coding-agent transcripts (Claude Code, Codex CLI) into the typed `Agent*Fact` shapes
//! defined in `collector-contracts`. It ships tokens + model only: never a cost (pricing is
//! server-side in the consumer) and never a final `*_pk` (identity is assembled by the ingest
//! Worker).
//!
//! `redaction` is the *primary* redaction trust boundary. The ingest Worker re-runs the same shared
//! canary corpus (`fixtures/redaction-canary.json`) as a backstop, so the two layers must agree —
//! see `apps/agent-ingest/src/redaction.ts`.

pub mod antigravity_records;
pub mod assemble;
pub mod claude_records;
pub mod claude_usage;
pub mod codex_continuation;
pub mod codex_turns;
pub mod codex_usage;
pub mod command;
pub mod cursor_records;
pub mod cursor_session;
pub mod emit_antigravity;
pub mod emit_antigravity_files;
pub mod emit_antigravity_tools;
pub mod emit_claude;
pub mod emit_claude_files;
pub mod emit_claude_tools;
pub mod emit_codex;
pub mod emit_codex_caps;
pub mod emit_codex_files;
pub mod emit_codex_tools;
pub mod emit_cursor;
pub mod emit_cursor_files;
pub mod emit_cursor_tools;
pub mod emit_muse;
pub mod emit_muse_files;
pub mod emit_muse_tools;
pub mod emit_pr_links;
pub mod lenient_de;
pub mod muse_records;
pub mod paths;
pub mod redaction;
pub mod session_context;
pub mod stream_antigravity;
pub mod stream_claude;
pub mod stream_codex;
pub mod stream_common;
pub mod stream_muse;
pub mod timestamp;
pub mod tool_fold;
pub mod tool_signals;
