// SPDX-License-Identifier: Apache-2.0
// Crate root adapted from otto-sync/src/lib.rs (~/src/otto, 2026-05-25); each module's header notes
// what was adapted and what was left out. otto-sync's `pricing` and `provider_usage` modules are
// deliberately NOT carried over: provider-usage cost tracking is a separate Trace Flow feature, and
// pricing is server-side (the consumer prices facts, the Collector never does). Trace Flow owns the
// contract, IDs, pricing, redaction, and storage around this code.

//! Trace Flow Collector sync engine.
//!
//! The headless half of the Collector: it turns parsed `collector-parser` facts into POSTed
//! `AgentIngestEnvelope`s and advances a per-source cursor only on a `2xx`. It is decoupled from any
//! embedder (Tauri desktop, CLI) — the orchestrator state machine, FSEvents/poll watcher, and SQLite
//! cursor store are seams the embedder wires up; the SQLite, filesystem-watch, and live-POST paths
//! are exercised by the 3d headless end-to-end run, not by this crate's unit tests.
//!
//! Landed so far (3b): [`git`] — git remote resolution with a process-lifetime freeze cache;
//! [`orchestrator`] — the one-job-at-a-time state machine (pure transition core); [`cursor`] — the
//! durable per-source file cursor store (SQLite, advance-only-after-2xx); [`import`] — the sync-window
//! policy (24h first-run grace + history presets); [`envelope`] — the POST envelope assembler;
//! [`sync_cycle`] — the drive loop that POSTs a batch and advances each cursor only on a `2xx`.
//!
//! Started (3d): [`discovery`] — the scan + selection half that walks the transcript root and narrows
//! to in-window, new-or-changed files; [`claude_session`] — pulls a Claude session's identity fields
//! (vendor id, start instant, cwd, branch hint) out of its records; [`git_remote`] — canonicalizes a
//! remote URL to one `host/owner/repo` form; [`assemble_units`] — the async read + git resolve that
//! ties those together into the `SyncUnit` the drive loop POSTs. The headless end-to-end run is the
//! last 3d leaf.

pub mod antigravity_session;
pub mod assemble_units;
mod batches;
pub mod claude_session;
#[cfg(test)]
mod codex_archive;
pub mod codex_lineage;
pub mod codex_session;
pub mod cursor;
pub mod cursor_reader;
pub mod discovery;
pub mod envelope;
mod fact_batches;
mod fact_dedupe;
pub mod git;
pub mod git_remote;
pub mod import;
pub mod muse_session;
pub mod orchestrator;
mod quarantine;
pub mod session_git;
pub mod sync_cycle;
mod transcript_file;

pub use antigravity_session::{antigravity_session_fields, AntigravitySessionFields};
pub use assemble_units::{
    assemble_snapshot, assemble_sync_unit, assemble_sync_unit_from_bytes,
    assemble_sync_unit_with_lineage, build_session_context, read_transcript, read_transcript_file,
    TranscriptRecords, TranscriptSnapshot,
};
pub use claude_session::{
    agent_depth_from_transcript_path, claude_session_fields, ClaudeSessionFields,
};
pub use codex_lineage::CodexLineage;
pub use codex_session::{codex_session_fields, CodexSessionFields};
pub use cursor::{
    ComposerCursor, CursorStore, CursorStoreError, FileCursor, CURSOR_DB_MAX_SKIPPED_PASSES,
};
pub use cursor_reader::{assemble_cursor_units, cursor_db_state, CursorReadError};
pub use discovery::{
    head_hash, select_changed, walk_transcripts, walk_transcripts_for, DiscoveredFile,
    DiscoveryWalk, DISCOVERY_INCOMPLETE,
};
pub use envelope::{build_envelope, BatchMeta};
pub use git::{resolve_git_metadata, GitMetadata, GitProbeError, GitRemoteCache, GitResolution};
pub use git_remote::normalize_git_remote;
pub use import::{HistoryPreset, ImportWindow};
pub use muse_session::{muse_session_fields, MuseSessionFields};
pub use orchestrator::{Action, Orchestrator, OrchestratorState, Trigger};
pub use sync_cycle::{
    run_sync_cycle, run_sync_cycle_tuned, CycleReport, IngestClient, SyncTuning, SyncUnit,
    UnconfirmedRejection, UnitCursor,
};
pub use transcript_file::{resident_bytes, uncompressed_path};
