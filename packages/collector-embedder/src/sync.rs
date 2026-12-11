// SPDX-License-Identifier: Apache-2.0
// Trace Flow Collector CLI: the sync embedder over collector-sync.

//! The CLI's sync embedder.
//!
//! `collector-sync` is headless and embedder-agnostic: it exposes discovery (`walk_transcripts` +
//! `select_changed`), per-file assembly (`assemble_sync_unit_from_bytes`), and the drive loop
//! (`run_sync_cycle`) that POSTs each unit and advances its cursor only on a `2xx`. This module is
//! the CLI/desktop embedder that wires those together against a real [`CollectorApiClient`] and a
//! per-org SQLite [`CursorStore`].
//!
//! Fact sync walks each Source once, narrows to in-window files, and reads each needed transcript
//! once for parsed-fact assembly.
//!
//! The window is the 24h active-session grace for `sync`, measured back from the last complete pass
//! recorded in the cursor store (or from the start of the first pass), or a `HistoryPreset` for
//! `import`/`--since`. A pass that finishes with no discovery, assembly, or ingest failures records
//! its start time as the new watermark, so time the collector spent not running is rescanned, never
//! skipped. Before discovery, the store retains the earliest unfinished cutoff. Retries use the
//! earlier of that cutoff and the requested window, so failures cannot age files out even before
//! the first watermark. Completion atomically records the watermark and clears the pending cutoff
//! only if this pass scanned at least that far back, so an overlapping narrower pass (the desktop
//! loop beside a CLI import) cannot drop a wider unfinished window.
//! Presets, `--since`, and the legacy 7-day replay backfill still choose the requested window; an
//! unfinished wider window remains in scope until a clean pass completes it.
//! Batch ids are minted per POST from a process counter seeded by the wall clock so they are unique
//! within a run without needing `Date.now()` at the cursor seam.

use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result};
pub use collector_api_client::InvalidEnvelopeCause;
use collector_api_client::{CollectorApiClient, CollectorApiClientConfig};
use collector_contracts::AgentSource;
use collector_sync::{
    assemble_cursor_units, cursor_db_state, run_sync_cycle, BatchMeta, CursorStore, GitRemoteCache,
    HistoryPreset, ImportWindow, Orchestrator, SyncUnit, Trigger, UnconfirmedRejection,
};

use crate::connection::Paths;
use crate::fact_sources::FactSources;
use crate::sources::{cursor_db_path, ingestable_sources, SourceHomes};

/// The parser version the ingest worker's compatibility policy gates on, next to
/// [`RunConfig::app_version`]. It tracks the `collector-parser` crate. Bump it whenever fact identity or
/// content changes, so known transcripts are re-parsed and quarantined units retried.
/// 0.4.0: redact tool commands before classification and parse Antigravity and Muse sessions.
pub const PARSER_VERSION: &str = "0.4.0";

/// How far back a sync reaches.
#[derive(Debug, Clone, Copy)]
pub enum Window {
    /// The default scan: the 24h active-session grace before the last complete pass (or before now,
    /// when no pass has completed yet).
    Incremental,
    /// An explicit history backfill of one preset.
    History(HistoryPreset),
}

impl Window {
    fn import_window(self, now_ms: i64, last_complete_sync_at_ms: Option<i64>) -> ImportWindow {
        match self {
            Window::Incremental => match last_complete_sync_at_ms {
                Some(last) => ImportWindow::resume_incremental(last, now_ms),
                None => ImportWindow::first_incremental(now_ms),
            },
            Window::History(preset) => ImportWindow::history(preset, now_ms),
        }
    }
}

/// What one Source's pass did. Aggregated across Sources for the command's summary.
#[derive(Debug, Default, Clone)]
pub struct SourceReport {
    pub source_files_scanned: usize,
    pub selected: usize,
    pub advanced: u32,
    pub failed: u32,
    /// WalkDir or metadata errors skipped while scanning this Source. Count only — no paths.
    pub discovery_errors: u32,
    /// True when a cycle-fatal error (bad credential, too-old client, rate limit) stopped the pass.
    pub aborted_early: bool,
    /// The first ingest error class of the pass, surfaced so a failed sync says *why* (no secrets).
    pub first_error: Option<String>,
    /// Vendor session ids newly quarantined this pass after the Worker rejected them on their own.
    /// Ids only, never paths or transcript content.
    pub quarantined: Vec<String>,
    /// Units skipped because they were already quarantined in their current state.
    pub skipped_quarantined: u32,
    /// True when the Worker shed load; the embedder should wait [`SyncRunOutcome::backoff`].
    pub throttled: bool,
    /// The Worker's `Retry-After` for that wait, when it sent one.
    pub retry_after: Option<Duration>,
    /// Transcript lines skipped as malformed in the files read this pass. They do not fail the pass;
    /// a nonzero count flags format drift that would otherwise drop data silently.
    pub skipped_lines: u32,
    /// Codex rollouts skipped because Codex collapsed them when compressing the file. Sending one
    /// would inflate the facts its live rollout already produced; see `TranscriptSnapshot`.
    pub skipped_collapsed_archives: u32,
    /// Reason and category codes of the pass's first `400 invalid_envelope`, including rejections
    /// that ended in quarantine. Codes only.
    pub invalid_envelope: Option<InvalidEnvelopeCause>,
}

impl SourceReport {
    /// A pass is complete when discovery, assembly, and ingest all finish without failure.
    pub fn is_complete(&self) -> bool {
        self.failed == 0 && !self.aborted_early && self.discovery_errors == 0
    }
}

/// The inputs a sync run needs that don't come from saved state: where the ingest worker is and the
/// raw Collector Credential. Both are runtime-resolved (env / credential store), never persisted here.
pub struct RunConfig<'a> {
    pub ingest_url: String,
    pub credential: String,
    pub org_id: &'a str,
    pub home: &'a Path,
    /// Resolved transcript homes. Desktop persists this list because GUI launches may not inherit
    /// the shell environment that selected a non-default agent home.
    pub source_homes: Option<&'a SourceHomes>,
    pub window: Window,
    /// Explicitly resend facts in the selected history window without deleting local cursors.
    pub replay: bool,
    /// `now` in epoch ms, injected so the window math is testable and the cursor seam stays clock-free.
    pub now_ms: i64,
    /// A short embedder tag (e.g. `"cli"`, `"desktop"`) that prefixes the per-POST batch id, so a
    /// batch id reads as `cli-<n>` / `desktop-<n>` for audit. Not security-relevant.
    pub batch_id_prefix: &'a str,
    /// The embedding app's release version, sent as each batch's `desktop_version` so the ingest
    /// compatibility policy can tell releases apart. This crate's own version never changes.
    pub app_version: &'a str,
    /// The state directory. `None` resolves the default through [`Paths::resolve`]; host-wide
    /// services and tests pass their own.
    pub state_dir: Option<&'a Path>,
}

#[derive(Debug, Clone)]
pub struct SyncRunOutcome {
    pub reports: Vec<(AgentSource, SourceReport)>,
    pub discovery_passes: usize,
    pub files_read: usize,
}

impl SyncRunOutcome {
    /// How long to wait before the next pass when the Worker shed load, honoring its `Retry-After`
    /// with jitter; `None` when the pass was not throttled.
    pub fn backoff(&self) -> Option<Duration> {
        let throttled: Vec<&SourceReport> = self
            .reports
            .iter()
            .map(|(_, report)| report)
            .filter(|report| report.throttled)
            .collect();
        if throttled.is_empty() {
            return None;
        }
        let retry_after = throttled.iter().filter_map(|r| r.retry_after).max();
        Some(crate::backoff::backoff_delay(
            retry_after,
            crate::backoff::jitter_unit(),
        ))
    }
}

/// Run a sync pass over every ingestable Source, returning one report per Source attempted.
///
/// Errors only on setup failures (bad client config, broken cursor DB). A per-envelope or cycle-fatal
/// ingest failure is captured in the [`SourceReport`], not returned as `Err`, so a bad credential on
/// Claude still lets the caller render a useful summary.
pub async fn run(cfg: RunConfig<'_>) -> Result<Vec<(AgentSource, SourceReport)>> {
    Ok(run_detailed(cfg).await?.reports)
}

pub async fn run_detailed(cfg: RunConfig<'_>) -> Result<SyncRunOutcome> {
    let resolved_source_homes;
    let source_homes = match cfg.source_homes {
        Some(homes) => homes,
        None => {
            resolved_source_homes = SourceHomes::standard(cfg.home);
            &resolved_source_homes
        }
    };
    let client = CollectorApiClient::new(CollectorApiClientConfig::new(
        cfg.ingest_url.clone(),
        cfg.credential.clone(),
    ))
    .context("build ingest client")?;

    let paths = resolve_paths(&cfg)?;
    let mut store =
        CursorStore::open(paths.cursor_db(cfg.org_id), cfg.org_id).context("open cursor store")?;
    store.set_active_parser_version(PARSER_VERSION);
    let reparse_known = store.parser_version()?.as_deref() != Some(PARSER_VERSION);
    store
        .repair_legacy_cursors_without_fact_state()
        .context("repair legacy cursor state")?;
    let needs_replay_backfill = store
        .needs_replay_backfill()
        .context("read replay backfill marker")?;
    let window = if needs_replay_backfill && matches!(cfg.window, Window::Incremental) {
        Window::History(HistoryPreset::Last7Days)
    } else {
        cfg.window
    };
    let last_complete_sync_at_ms = store
        .last_complete_sync_at_ms()
        .context("read last complete sync")?;
    let window = window.import_window(cfg.now_ms, last_complete_sync_at_ms);
    let window = ImportWindow::from_cutoff_ms(
        store
            .begin_sync(window.cutoff_ms())
            .context("preserve unfinished sync window")?,
    );

    let cache = GitRemoteCache::new();
    let mut batch_seq: u64 = cfg.now_ms.max(0) as u64;
    let prefix = cfg.batch_id_prefix.to_string();
    let mut mint = move || {
        batch_seq = batch_seq.wrapping_add(1);
        format!("{prefix}-{batch_seq}")
    };

    let mut discovery_passes = 0usize;
    let mut files_read = 0usize;
    let mut reports = Vec::new();
    for source in ingestable_sources() {
        let meta = BatchMeta {
            source,
            desktop_version: cfg.app_version.to_string(),
            parser_version: PARSER_VERSION.to_string(),
        };
        let mut report = SourceReport::default();
        let mut unconfirmed = Vec::new();
        let roots = source_homes.roots(source);
        store.set_replay_facts(cfg.replay);
        let mut cursor_db_read = None;
        if source == AgentSource::Cursor {
            let (units, read) =
                assemble_cursor_source_units(&store, &cfg, &paths, window, &mut report)?;
            cursor_db_read = read;
            if !units.is_empty() {
                apply_fact_cycle(
                    &client,
                    &store,
                    &meta,
                    &units,
                    &mut mint,
                    &mut report,
                    &mut unconfirmed,
                )
                .await?;
            }
        } else if !roots.is_empty() {
            discovery_passes += 1;
            let mut files = FactSources::discover(
                &roots,
                source,
                &store,
                window,
                cfg.replay,
                reparse_known,
                &mut report,
            )
            .context("select changed files")?;
            while let Some(units) = files
                .next_batch(&cache, &store, &mut report, &mut files_read)
                .await
            {
                if !units.is_empty() {
                    apply_fact_cycle(
                        &client,
                        &store,
                        &meta,
                        &units,
                        &mut mint,
                        &mut report,
                        &mut unconfirmed,
                    )
                    .await?;
                }
                if report.aborted_early {
                    break;
                }
            }
        }
        settle_unconfirmed(&store, source, unconfirmed, &mut report)?;
        if let Some(read) = cursor_db_read.filter(|_| report.is_complete()) {
            store
                .mark_cursor_db_synced(&read.db_state, window.cutoff_ms())
                .context("record cursor db sync")?;
        }
        let aborted_early = report.aborted_early;
        reports.push((source, report));
        if aborted_early {
            break;
        }
    }

    let complete = reports.iter().all(|(_, report)| report.is_complete());
    if complete {
        store.mark_parser_version(PARSER_VERSION)?;
        // The pass started at `now_ms`; anything modified after that is caught by the next pass's
        // grace window. A pass with discovery, assembly, or ingest failures keeps the old watermark
        // so unread or failed files stay in the next incremental window.
        store
            .mark_complete_sync(cfg.now_ms, window.cutoff_ms())
            .context("record complete sync")?;
    }
    if needs_replay_backfill && complete {
        store
            .mark_replay_backfill_complete()
            .context("mark replay backfill complete")?;
    }
    Ok(SyncRunOutcome {
        reports,
        discovery_passes,
        files_read,
    })
}

fn resolve_paths(cfg: &RunConfig<'_>) -> Result<Paths> {
    let paths = match cfg.state_dir {
        Some(dir) => Paths::at(dir.to_path_buf()),
        None => Paths::resolve()?,
    };
    paths.ensure()?;
    Ok(paths)
}

async fn apply_fact_cycle(
    client: &CollectorApiClient,
    store: &CursorStore,
    meta: &BatchMeta,
    units: &[SyncUnit],
    mint: &mut dyn FnMut() -> String,
    report: &mut SourceReport,
    unconfirmed: &mut Vec<UnconfirmedRejection>,
) -> Result<()> {
    let mut orch = Orchestrator::new();
    orch.apply(Trigger::Resume);
    orch.apply(Trigger::SyncNow);

    let (cycle, _actions) = run_sync_cycle(client, store, &mut orch, meta, units, mint, None)
        .await
        .context("run sync cycle")?;

    report.advanced += cycle.advanced;
    report.failed += cycle.failed;
    report.aborted_early = cycle.aborted_early;
    report.quarantined.extend(cycle.quarantined);
    report.skipped_quarantined += cycle.skipped_quarantined;
    report.throttled |= cycle.throttled;
    report.retry_after = report.retry_after.max(cycle.retry_after);
    if report.invalid_envelope.is_none() {
        report.invalid_envelope = cycle.invalid_envelope;
    }
    unconfirmed.extend(cycle.unconfirmed);
    if let Some(err) = &cycle.first_error {
        // The IngestError Display is a stable error class (e.g. "unauthorized", "upgrade required"),
        // never the credential or transcript text — safe to surface.
        report.first_error = Some(err.to_string());
    }
    Ok(())
}

/// Settle the Source pass's rejections that no single cycle could attribute. Assembly splits a pass
/// into several cycles, so a unit accepted in any of them shows ingest takes this client's envelopes
/// and the rejection is about the unit: quarantine it so it stops blocking pass completion. With
/// nothing accepted, the rejections stay failed and the first one is the pass's reason.
fn settle_unconfirmed(
    store: &CursorStore,
    source: AgentSource,
    rejections: Vec<UnconfirmedRejection>,
    report: &mut SourceReport,
) -> Result<()> {
    if report.advanced == 0 {
        if let Some(rejection) = rejections.first() {
            report
                .first_error
                .get_or_insert_with(|| rejection.error.to_string());
        }
        return Ok(());
    }
    for rejection in rejections {
        store
            .quarantine_unit(source, &rejection.cursor)
            .context("quarantine rejected unit")?;
        report.failed -= 1;
        report.quarantined.push(rejection.vendor_session_id);
    }
    Ok(())
}

/// One Cursor DB read, recorded with [`CursorStore::mark_cursor_db_synced`] once its pass completes.
/// It holds the Cursor gate lock until then.
struct CursorDbRead {
    db_state: String,
    _gate: std::fs::File,
}

/// Discover + assemble units for the Cursor source: snapshot `state.vscdb` read-only and assemble each
/// changed composer, plus the read those units came from. A missing DB (Cursor not installed,
/// or a non-macOS host) is a clean no-op. So is a DB that has not changed since the last complete pass
/// over at least this window: reading the whole multi-GB store again would find nothing new.
fn assemble_cursor_source_units(
    store: &CursorStore,
    cfg: &RunConfig<'_>,
    paths: &Paths,
    window: ImportWindow,
    report: &mut SourceReport,
) -> Result<(Vec<SyncUnit>, Option<CursorDbRead>)> {
    let Some(db) = cursor_db_path(cfg.home).filter(|p| p.exists()) else {
        return Ok((Vec::new(), None));
    };
    // For the Cursor source, "files scanned" is the single state.vscdb; "selected" is the changed
    // composers the snapshot assembled.
    report.source_files_scanned = 1;
    // Only one pass at a time may skip or record a read, so a read never completes over a skip that
    // relied on an earlier read. A pass that finds the gate held reads Cursor and records nothing.
    let read = match paths.try_lock_cursor_gate(cfg.org_id)? {
        Some(gate) => {
            // A parser upgrade can change what a composer yields, so it invalidates the recorded state.
            let db_state = format!(
                "parser {PARSER_VERSION} {}",
                cursor_db_state(&db).context("read cursor db state")?
            );
            if !cfg.replay
                && store
                    .skip_cursor_db_pass(&db_state, window.cutoff_ms())
                    .context("read cursor db sync state")?
            {
                return Ok((Vec::new(), None));
            }
            Some(CursorDbRead {
                db_state,
                _gate: gate,
            })
        }
        None => None,
    };
    let read_window = match store
        .cursor_db_read_cutoff_ms()
        .context("read cursor db read cutoff")?
    {
        Some(last_read) if last_read < window.cutoff_ms() => {
            ImportWindow::from_cutoff_ms(last_read)
        }
        _ => window,
    };
    let units = assemble_cursor_units(&db, store, read_window, cfg.replay)
        .context("assemble cursor units")?;
    report.selected = units.len();
    Ok((units, read))
}

/// Parse a `--since` value into a [`Window`]. Accepts the ADR presets only; an unknown value is a
/// hard error so a typo can't silently widen or narrow the import.
pub fn window_from_since(since: &str) -> Result<Window> {
    let w = match since {
        "24h" | "1d" => Window::Incremental,
        "7d" => Window::History(HistoryPreset::Last7Days),
        "30d" => Window::History(HistoryPreset::Last30Days),
        "1y" | "365d" => Window::History(HistoryPreset::LastYear),
        other => anyhow::bail!("unknown --since '{other}'; use one of: 24h, 7d, 30d, 1y"),
    };
    Ok(w)
}

#[cfg(test)]
#[path = "session_git_tests.rs"]
mod session_git_tests;

#[cfg(all(test, target_os = "macos"))]
#[path = "cursor_source_tests.rs"]
mod cursor_source_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::Mutex;
    use std::time::UNIX_EPOCH;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    pub(super) const TEST_APP_VERSION: &str = "9.8.7";

    const CLAUDE: &[u8] = br#"{"uuid":"claude-record-001","type":"user","sessionId":"claude-session-001","message":{"role":"user","content":"Inspect src/lib.rs"}}
{"uuid":"claude-record-002","type":"assistant","sessionId":"claude-session-001","message":{"id":"msg-001","role":"assistant","content":[{"type":"text","text":"I will inspect it."}]}}
"#;
    const CODEX: &[u8] = br#"{"type":"session_meta","timestamp":"2026-09-01T12:00:00.000Z","payload":{"id":"codex-session-001","cwd":"project","git":{"branch":"main","commit_hash":"0123456789abcdef0123456789abcdef01234567"}}}
{"type":"response_item","timestamp":"2026-09-01T12:00:01.000Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Inspect src/lib.rs"}]}}
"#;

    #[test]
    fn since_maps_to_the_adr_presets() {
        assert!(matches!(
            window_from_since("24h").unwrap(),
            Window::Incremental
        ));
        assert!(matches!(
            window_from_since("7d").unwrap(),
            Window::History(HistoryPreset::Last7Days)
        ));
        assert!(matches!(
            window_from_since("30d").unwrap(),
            Window::History(HistoryPreset::Last30Days)
        ));
        assert!(matches!(
            window_from_since("1y").unwrap(),
            Window::History(HistoryPreset::LastYear)
        ));
    }

    #[test]
    fn an_unknown_since_is_rejected() {
        assert!(window_from_since("2w").is_err());
        assert!(window_from_since("").is_err());
    }

    #[test]
    fn first_incremental_window_is_the_24h_grace_ending_now() {
        let now = 1_779_840_000_000;
        let w = Window::Incremental.import_window(now, None);
        assert_eq!(w.cutoff_ms(), now - 24 * 60 * 60 * 1000);
    }

    #[test]
    fn later_incremental_windows_resume_from_the_last_complete_sync() {
        let now = 1_779_840_000_000;
        let thirteen_days = 13 * 24 * 60 * 60 * 1000;
        let w = Window::Incremental.import_window(now, Some(now - thirteen_days));
        assert_eq!(w.cutoff_ms(), now - thirteen_days - 24 * 60 * 60 * 1000);
    }

    #[test]
    fn history_windows_ignore_the_watermark() {
        let now = 1_779_840_000_000;
        let w = Window::History(HistoryPreset::Last7Days).import_window(now, Some(now - 1));
        assert_eq!(w.cutoff_ms(), now - 7 * 24 * 60 * 60 * 1000);
    }

    fn write_home_transcripts(home: &Path) {
        let claude_dir = home.join(".claude").join("projects").join("p1");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::write(claude_dir.join("claude-session-001.jsonl"), CLAUDE).unwrap();
        let codex_dir = home.join(".codex").join("sessions").join("p1");
        std::fs::create_dir_all(&codex_dir).unwrap();
        std::fs::write(codex_dir.join("codex-session-001.jsonl"), CODEX).unwrap();
    }

    pub(super) fn raw_response(status: u16, reason: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    pub(super) async fn spawn_http(
        handler: impl Fn(Vec<u8>) -> String + Send + Sync + 'static,
    ) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handler = Arc::new(handler);
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let n = stream.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if request_complete(&buf) || buf.len() > (1 << 20) {
                        break;
                    }
                }
                let response = handler(buf);
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });
        format!("http://{addr}")
    }

    fn request_complete(buf: &[u8]) -> bool {
        let Some(header_end) = buf.windows(4).position(|window| window == b"\r\n\r\n") else {
            return false;
        };
        let headers = String::from_utf8_lossy(&buf[..header_end]);
        let content_length = headers.lines().find_map(|line| {
            let (name, value) = line.split_once(':')?;
            if name.eq_ignore_ascii_case("content-length") {
                value.trim().parse::<usize>().ok()
            } else {
                None
            }
        });
        match content_length {
            Some(length) => buf.len() >= header_end + 4 + length,
            None => true,
        }
    }

    async fn run_with_servers(home: &Path, state: &Path, ingest_url: String) -> SyncRunOutcome {
        run_detailed(RunConfig {
            ingest_url,
            credential: "tfc_secret".to_string(),
            org_id: "org_1",
            home,
            source_homes: None,
            window: Window::Incremental,
            replay: false,
            now_ms: 1_779_840_000_000,
            batch_id_prefix: "test",
            app_version: TEST_APP_VERSION,
            state_dir: Some(state),
        })
        .await
        .unwrap()
    }

    fn last_complete_sync_at_ms(state: &Path) -> Option<i64> {
        let path = Paths::at(state.to_path_buf()).cursor_db("org_1");
        CursorStore::open(path, "org_1")
            .unwrap()
            .last_complete_sync_at_ms()
            .unwrap()
    }

    fn cursor_store(state: &Path) -> CursorStore {
        CursorStore::open(Paths::at(state.to_path_buf()).cursor_db("org_1"), "org_1").unwrap()
    }

    pub(super) async fn run_fact_sync(
        home: &Path,
        state: &Path,
        ingest_url: String,
        replay: bool,
        now_ms: i64,
    ) -> SyncRunOutcome {
        run_detailed(RunConfig {
            ingest_url,
            credential: "tfc_secret".to_string(),
            org_id: "org_1",
            home,
            source_homes: None,
            window: Window::Incremental,
            replay,
            now_ms,
            batch_id_prefix: "test",
            app_version: TEST_APP_VERSION,
            state_dir: Some(state),
        })
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn archived_codex_transcripts_are_ingested_by_the_normal_fact_cycle() {
        let home = crate::test_support::private_tempdir();
        let state = crate::test_support::private_tempdir();
        let archived = home.path().join(".codex").join("archived_sessions");
        std::fs::create_dir_all(&archived).unwrap();
        let transcript = archived.join("codex-session-001.jsonl");
        std::fs::write(&transcript, CODEX).unwrap();
        let hits = Arc::new(Mutex::new(0u32));
        let ingest_url = spawn_http({
            let hits = Arc::clone(&hits);
            move |_raw| {
                *hits.lock().unwrap() += 1;
                raw_response(
                    202,
                    "Accepted",
                    r#"{"accepted":true,"sessions":1,"skipped_conflict":0}"#,
                )
            }
        })
        .await;

        let outcome = run_fact_sync(
            home.path(),
            state.path(),
            ingest_url,
            false,
            1_779_840_000_000,
        )
        .await;
        let codex = outcome
            .reports
            .iter()
            .find(|(source, _)| *source == AgentSource::Codex)
            .unwrap();
        assert_eq!(codex.1.source_files_scanned, 1);
        assert_eq!(codex.1.selected, 1);
        assert_eq!(codex.1.advanced, 1);
        assert_eq!(*hits.lock().unwrap(), 1);
        assert!(cursor_store(state.path())
            .get(AgentSource::Codex, transcript.to_str().unwrap())
            .unwrap()
            .is_some());
    }

    #[tokio::test]
    async fn history_import_sends_compressed_rollouts_but_skips_collapsed_archives() {
        const COLLAPSED: &str = r#"{"type":"session_meta","timestamp":"2026-04-20T09:00:00.000Z","payload":{"id":"codex-collapsed-001","subagent_history_start_ordinal":2,"cwd":"project","git":{"branch":"main"},"source":{"subagent":{"thread_spawn":{"parent_thread_id":"codex-parent","depth":1}}}}}
{"type":"response_item","timestamp":"2026-04-20T09:00:00.000Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Collapsed history"}]}}
"#;
        let now = 1_779_840_000_000;
        let home = crate::test_support::private_tempdir();
        let state = crate::test_support::private_tempdir();
        let archived = home.path().join(".codex").join("archived_sessions");
        std::fs::create_dir_all(&archived).unwrap();
        let write_archived = |name: &str, text: &[u8]| {
            let path = archived.join(name);
            std::fs::write(&path, zstd::bulk::compress(text, 3).unwrap()).unwrap();
            // Codex keeps the last write's mtime, so only a history import reaches these.
            std::fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(UNIX_EPOCH + Duration::from_millis((now - 20 * 86_400_000) as u64))
                .unwrap();
            path
        };
        let compressed = write_archived("codex-session-001.jsonl.zst", CODEX);
        let collapsed = write_archived("codex-collapsed-001.jsonl.zst", COLLAPSED.as_bytes());
        let sent = Arc::new(Mutex::new(Vec::new()));
        let ingest_url = spawn_http({
            let sent = Arc::clone(&sent);
            move |raw| {
                let envelope: collector_contracts::AgentIngestEnvelope =
                    serde_json::from_str(&request_json(&raw)).unwrap();
                let mut sent = sent.lock().unwrap();
                sent.extend(
                    envelope
                        .facts
                        .messages
                        .into_iter()
                        .map(|m| m.vendor_session_id),
                );
                raw_response(
                    202,
                    "Accepted",
                    r#"{"accepted":true,"sessions":1,"skipped_conflict":0}"#,
                )
            }
        })
        .await;

        let outcome = run_detailed(RunConfig {
            ingest_url,
            credential: "tfc_secret".to_string(),
            org_id: "org_1",
            home: home.path(),
            source_homes: None,
            window: Window::History(HistoryPreset::Last30Days),
            replay: false,
            now_ms: now,
            batch_id_prefix: "test",
            app_version: TEST_APP_VERSION,
            state_dir: Some(state.path()),
        })
        .await
        .unwrap();

        let (_, codex) = outcome
            .reports
            .iter()
            .find(|(source, _)| *source == AgentSource::Codex)
            .unwrap();
        assert_eq!(codex.selected, 2, "{codex:?}");
        assert_eq!(codex.advanced, 1, "{codex:?}");
        assert_eq!(codex.skipped_collapsed_archives, 1, "{codex:?}");
        assert!(outcome.reports.iter().all(|(_, r)| r.is_complete()));
        let sent = sent.lock().unwrap();
        assert!(!sent.is_empty());
        assert!(sent.iter().all(|id| id == "codex-session-001"), "{sent:?}");
        let store = cursor_store(state.path());
        assert!(store
            .get(AgentSource::Codex, compressed.to_str().unwrap())
            .unwrap()
            .is_some());
        assert!(store
            .get(AgentSource::Codex, collapsed.to_str().unwrap())
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn every_batch_reports_the_embedding_apps_version() {
        let home = crate::test_support::private_tempdir();
        let state = crate::test_support::private_tempdir();
        write_home_transcripts(home.path());
        let batches = Arc::new(Mutex::new(Vec::new()));
        let ingest_url = spawn_http({
            let batches = Arc::clone(&batches);
            move |raw| {
                let envelope: collector_contracts::AgentIngestEnvelope =
                    serde_json::from_str(&request_json(&raw)).unwrap();
                batches.lock().unwrap().push(envelope.batch);
                raw_response(
                    202,
                    "Accepted",
                    r#"{"accepted":true,"sessions":1,"skipped_conflict":0}"#,
                )
            }
        })
        .await;

        run_fact_sync(
            home.path(),
            state.path(),
            ingest_url,
            false,
            1_779_840_000_000,
        )
        .await;

        let batches = batches.lock().unwrap();
        let sources: Vec<_> = batches.iter().map(|batch| batch.source).collect();
        assert_eq!(sources, [AgentSource::Claude, AgentSource::Codex]);
        for batch in batches.iter() {
            assert_eq!(batch.desktop_version, TEST_APP_VERSION);
            assert_eq!(batch.parser_version, PARSER_VERSION);
        }
    }

    #[tokio::test]
    async fn cycle_fatal_ingest_error_stops_before_later_sources() {
        let home = crate::test_support::private_tempdir();
        let state = crate::test_support::private_tempdir();
        write_home_transcripts(home.path());
        let hits = Arc::new(Mutex::new(0u32));
        let ingest_url = spawn_http({
            let hits = Arc::clone(&hits);
            move |_raw| {
                *hits.lock().unwrap() += 1;
                raw_response(401, "Unauthorized", r#"{"reason":"credential_revoked"}"#)
            }
        })
        .await;

        let outcome = run_fact_sync(
            home.path(),
            state.path(),
            ingest_url,
            false,
            1_779_840_000_000,
        )
        .await;

        assert_eq!(*hits.lock().unwrap(), 1);
        assert_eq!(outcome.reports.len(), 1);
        assert_eq!(outcome.reports[0].0, AgentSource::Claude);
        assert!(outcome.reports[0].1.aborted_early);
    }

    #[tokio::test]
    async fn fact_failure_does_not_advance_the_complete_sync_watermark() {
        let home = crate::test_support::private_tempdir();
        let state = crate::test_support::private_tempdir();
        write_home_transcripts(home.path());
        let ingest_url =
            spawn_http(|_raw| raw_response(500, "Error", r#"{"error":"ingest_failed"}"#)).await;

        let outcome = run_with_servers(home.path(), state.path(), ingest_url).await;

        assert!(outcome.reports.iter().any(|(_, report)| report.failed > 0));
        assert_eq!(last_complete_sync_at_ms(state.path()), None);
    }

    pub(super) fn request_json(raw: &[u8]) -> String {
        use std::io::Read as _;
        let start = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
        let mut json = String::new();
        flate2::read::GzDecoder::new(&raw[start..])
            .read_to_string(&mut json)
            .unwrap();
        json
    }

    #[tokio::test]
    async fn a_poisoned_session_is_quarantined_and_the_pass_still_completes() {
        let home = crate::test_support::private_tempdir();
        let state = crate::test_support::private_tempdir();
        write_home_transcripts(home.path());
        let poisoned = CLAUDE
            .iter()
            .map(|b| *b as char)
            .collect::<String>()
            .replace("claude-session-001", "poison-session")
            .replace("claude-record-00", "poison-record-00");
        let claude_dir = home.path().join(".claude").join("projects").join("p1");
        std::fs::write(claude_dir.join("poison-session.jsonl"), poisoned).unwrap();
        let poisoned_posts = Arc::new(Mutex::new(0u32));
        let ingest_url = spawn_http({
            let poisoned_posts = Arc::clone(&poisoned_posts);
            move |raw| {
                if request_json(&raw).contains("poison-session") {
                    *poisoned_posts.lock().unwrap() += 1;
                    return raw_response(400, "Bad Request", r#"{"error":"invalid_envelope"}"#);
                }
                raw_response(
                    202,
                    "Accepted",
                    r#"{"accepted":true,"sessions":1,"skipped_conflict":0}"#,
                )
            }
        })
        .await;
        let now = 1_779_840_000_000;

        let outcome =
            run_fact_sync(home.path(), state.path(), ingest_url.clone(), false, now).await;

        let claude = &outcome.reports[0].1;
        assert_eq!(claude.advanced, 1);
        assert_eq!(claude.failed, 0);
        assert_eq!(claude.quarantined, vec!["poison-session".to_string()]);
        assert!(claude.is_complete());
        assert_eq!(
            *poisoned_posts.lock().unwrap(),
            2,
            "batched once, then alone"
        );
        assert_eq!(last_complete_sync_at_ms(state.path()), Some(now));

        let replayed = run_fact_sync(home.path(), state.path(), ingest_url, false, now + 1).await;
        assert_eq!(
            *poisoned_posts.lock().unwrap(),
            2,
            "a quarantined unit is not re-sent"
        );
        assert_eq!(replayed.reports[0].1.skipped_quarantined, 1);
        assert!(replayed.reports[0].1.quarantined.is_empty());
    }

    #[tokio::test]
    async fn malformed_transcript_lines_are_counted_without_failing_the_pass() {
        let home = crate::test_support::private_tempdir();
        let state = crate::test_support::private_tempdir();
        let claude_dir = home.path().join(".claude").join("projects").join("p1");
        std::fs::create_dir_all(&claude_dir).unwrap();
        let mut body = b"not json\n".to_vec();
        body.extend_from_slice(CLAUDE);
        body.extend_from_slice(b"\n{\"uuid\":\"cut-off\n");
        std::fs::write(claude_dir.join("claude-session-001.jsonl"), body).unwrap();
        let ingest_url = spawn_http(|_raw| {
            raw_response(
                202,
                "Accepted",
                r#"{"accepted":true,"sessions":1,"skipped_conflict":0}"#,
            )
        })
        .await;
        let now = 1_779_840_000_000;

        let outcome = run_fact_sync(home.path(), state.path(), ingest_url, false, now).await;

        let claude = &outcome.reports[0].1;
        assert_eq!(claude.advanced, 1);
        assert_eq!(claude.skipped_lines, 2, "blank lines are not counted");
        assert!(claude.is_complete());
        assert_eq!(last_complete_sync_at_ms(state.path()), Some(now));
    }

    #[tokio::test]
    async fn a_named_400_reports_its_reason_and_category_with_the_quarantine() {
        let home = crate::test_support::private_tempdir();
        let state = crate::test_support::private_tempdir();
        let claude_dir = home.path().join(".claude").join("projects").join("p1");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::write(claude_dir.join("claude-session-001.jsonl"), CLAUDE).unwrap();
        let ingest_url = spawn_http(|_raw| {
            raw_response(
                400,
                "Bad Request",
                r#"{"error":"invalid_envelope","reason":"fact_identity_conflict","category":"messages","vendor_session_ids":["claude-session-001"]}"#,
            )
        })
        .await;

        let outcome = run_fact_sync(
            home.path(),
            state.path(),
            ingest_url,
            false,
            1_779_840_000_000,
        )
        .await;

        let claude = &outcome.reports[0].1;
        assert_eq!(claude.quarantined, vec!["claude-session-001".to_string()]);
        assert_eq!(
            claude.invalid_envelope,
            Some(InvalidEnvelopeCause {
                reason: Some("fact_identity_conflict".to_string()),
                category: Some("messages".to_string()),
            })
        );
    }

    #[tokio::test]
    async fn an_unnamed_400_is_quarantined_when_a_later_batch_of_the_pass_is_accepted() {
        let home = crate::test_support::private_tempdir();
        let state = crate::test_support::private_tempdir();
        let now: i64 = 1_779_840_000_000;
        let claude_dir = home.path().join(".claude").join("projects").join("p1");
        std::fs::create_dir_all(&claude_dir).unwrap();
        let fixture: String = CLAUDE.iter().map(|b| *b as char).collect();
        let write = |name: &str, body: &str, mtime_ms: i64| {
            let path = claude_dir.join(name);
            std::fs::write(&path, body).unwrap();
            std::fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(std::time::UNIX_EPOCH + Duration::from_millis(mtime_ms as u64))
                .unwrap();
        };
        // Sixteen older poisoned files fill the first assembly batch; the healthy file is the second.
        for i in 0..16 {
            let body = fixture
                .replace("claude-session-001", &format!("poison-{i:02}"))
                .replace("claude-record-00", &format!("poison-{i:02}-record-"));
            write(&format!("poison-{i:02}.jsonl"), &body, now - 60_000 + i);
        }
        write("claude-session-001.jsonl", &fixture, now - 1_000);
        let ingest_url = spawn_http(move |raw| {
            if request_json(&raw).contains("poison-") {
                return raw_response(400, "Bad Request", r#"{"error":"invalid_envelope"}"#);
            }
            raw_response(
                202,
                "Accepted",
                r#"{"accepted":true,"sessions":1,"skipped_conflict":0}"#,
            )
        })
        .await;

        let outcome = run_fact_sync(home.path(), state.path(), ingest_url, false, now).await;

        let claude = &outcome.reports[0].1;
        assert_eq!(claude.advanced, 1);
        assert_eq!(claude.failed, 0, "{claude:?}");
        assert_eq!(claude.quarantined.len(), 16);
        assert!(claude.is_complete());
        assert_eq!(last_complete_sync_at_ms(state.path()), Some(now));
    }

    #[tokio::test]
    async fn an_unnamed_400_stays_failed_when_nothing_in_the_pass_is_accepted() {
        let home = crate::test_support::private_tempdir();
        let state = crate::test_support::private_tempdir();
        let claude_dir = home.path().join(".claude").join("projects").join("p1");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::write(claude_dir.join("claude-session-001.jsonl"), CLAUDE).unwrap();
        let ingest_url =
            spawn_http(|_raw| raw_response(400, "Bad Request", r#"{"error":"invalid_envelope"}"#))
                .await;

        let outcome = run_fact_sync(
            home.path(),
            state.path(),
            ingest_url,
            false,
            1_779_840_000_000,
        )
        .await;

        let claude = &outcome.reports[0].1;
        assert_eq!(claude.failed, 1);
        assert!(claude.quarantined.is_empty());
        assert_eq!(claude.first_error.as_deref(), Some("invalid envelope"));
        assert_eq!(
            claude.invalid_envelope,
            Some(InvalidEnvelopeCause::default())
        );
        assert_eq!(last_complete_sync_at_ms(state.path()), None);
    }

    #[tokio::test]
    async fn enqueue_failed_stops_the_pass_and_asks_for_a_backoff() {
        let home = crate::test_support::private_tempdir();
        let state = crate::test_support::private_tempdir();
        write_home_transcripts(home.path());
        let hits = Arc::new(Mutex::new(0u32));
        // Above the client's in-request admission bound, so the wait falls to the pass back-off.
        let ingest_url = spawn_http({
            let hits = Arc::clone(&hits);
            move |_raw| {
                *hits.lock().unwrap() += 1;
                let body = r#"{"error":"enqueue_failed"}"#;
                format!(
                    "HTTP/1.1 503 Service Unavailable\r\ncontent-type: application/json\r\nretry-after: 600\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                )
            }
        })
        .await;

        let outcome = run_with_servers(home.path(), state.path(), ingest_url).await;

        assert_eq!(
            *hits.lock().unwrap(),
            1,
            "no later source posts into a closed gate"
        );
        assert_eq!(outcome.reports.len(), 1);
        let backoff = outcome
            .backoff()
            .expect("throttled pass asks for a backoff");
        assert!(backoff >= Duration::from_secs(600) && backoff < Duration::from_secs(900));
        assert_eq!(last_complete_sync_at_ms(state.path()), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn discovery_errors_hold_the_watermark_so_later_passes_still_see_older_files() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::{Duration, UNIX_EPOCH};

        let home = crate::test_support::private_tempdir();
        let state = crate::test_support::private_tempdir();
        let claude_dir = home.path().join(".claude/projects/p1");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::write(claude_dir.join("visible.jsonl"), CLAUDE).unwrap();

        let ingest_url = spawn_http(|_raw| {
            raw_response(
                202,
                "Accepted",
                r#"{"accepted":true,"sessions":1,"skipped_conflict":0}"#,
            )
        })
        .await;

        let t0 = 1_779_840_000_000;
        let first = run_fact_sync(home.path(), state.path(), ingest_url.clone(), false, t0).await;
        assert!(first.reports.iter().all(|(_, report)| report.is_complete()));
        assert_eq!(last_complete_sync_at_ms(state.path()), Some(t0));

        let locked = claude_dir.join("locked");
        std::fs::create_dir(&locked).unwrap();
        let hidden = locked.join("hidden.jsonl");
        std::fs::write(&hidden, CLAUDE).unwrap();
        let hidden_mtime_ms = t0 + 2 * 60 * 60 * 1000;
        std::fs::File::open(&hidden)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_millis(hidden_mtime_ms as u64))
            .unwrap();
        struct RestorePerms(std::path::PathBuf);
        impl Drop for RestorePerms {
            fn drop(&mut self) {
                let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o755));
            }
        }
        let restore = RestorePerms(locked.clone());
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
        if std::fs::read_dir(&locked).is_ok() {
            let uid = std::process::Command::new("id")
                .arg("-u")
                .output()
                .ok()
                .and_then(|out| String::from_utf8(out.stdout).ok());
            if uid.as_deref().map(str::trim) == Some("0") {
                return;
            }
            panic!("chmod 000 did not deny listing on a non-root process");
        }

        let t_later = t0 + 48 * 60 * 60 * 1000;
        let blocked = run_fact_sync(
            home.path(),
            state.path(),
            ingest_url.clone(),
            false,
            t_later,
        )
        .await;
        let claude = blocked
            .reports
            .iter()
            .find(|(source, _)| *source == AgentSource::Claude)
            .unwrap()
            .1
            .clone();
        assert!(claude.discovery_errors >= 1);
        assert!(!claude.is_complete());
        assert_eq!(
            claude.first_error.as_deref(),
            Some(collector_sync::DISCOVERY_INCOMPLETE)
        );
        assert!(!claude.first_error.as_deref().unwrap_or("").contains('/'));
        assert!(!claude
            .first_error
            .as_deref()
            .unwrap_or("")
            .contains("hidden"));
        assert_eq!(last_complete_sync_at_ms(state.path()), Some(t0));
        assert!(cursor_store(state.path())
            .get(AgentSource::Claude, hidden.to_str().unwrap())
            .unwrap()
            .is_none());

        std::fs::set_permissions(&restore.0, std::fs::Permissions::from_mode(0o755)).unwrap();
        drop(restore);

        // If the blocked pass had advanced the watermark to t_later, resume_incremental would cut
        // at t_later - 24h (t0 + 24h) and drop hidden (mtime t0 + 2h). Holding t0 keeps it in scope.
        let recovered = run_fact_sync(home.path(), state.path(), ingest_url, false, t_later).await;
        let claude = recovered
            .reports
            .iter()
            .find(|(source, _)| *source == AgentSource::Claude)
            .unwrap()
            .1
            .clone();
        assert_eq!(claude.discovery_errors, 0);
        assert_eq!(claude.selected, 1);
        assert_eq!(claude.advanced, 1);
        assert!(cursor_store(state.path())
            .get(AgentSource::Claude, hidden.to_str().unwrap())
            .unwrap()
            .is_some());
        assert_eq!(last_complete_sync_at_ms(state.path()), Some(t_later));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unreadable_root_ancestor_holds_the_watermark_so_later_passes_still_see_older_files() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::{Duration, UNIX_EPOCH};

        let home = crate::test_support::private_tempdir();
        let state = crate::test_support::private_tempdir();
        let claude_dir = home.path().join(".claude/projects/p1");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::write(claude_dir.join("visible.jsonl"), CLAUDE).unwrap();

        let ingest_url = spawn_http(|_raw| {
            raw_response(
                202,
                "Accepted",
                r#"{"accepted":true,"sessions":1,"skipped_conflict":0}"#,
            )
        })
        .await;

        let t0 = 1_779_840_000_000;
        let first = run_fact_sync(home.path(), state.path(), ingest_url.clone(), false, t0).await;
        assert!(first.reports.iter().all(|(_, report)| report.is_complete()));
        assert_eq!(last_complete_sync_at_ms(state.path()), Some(t0));

        let delayed = claude_dir.join("delayed.jsonl");
        std::fs::write(&delayed, CLAUDE).unwrap();
        let delayed_mtime_ms = t0 + 2 * 60 * 60 * 1000;
        std::fs::File::open(&delayed)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_millis(delayed_mtime_ms as u64))
            .unwrap();

        struct RestorePerms(std::path::PathBuf);
        impl Drop for RestorePerms {
            fn drop(&mut self) {
                let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o755));
            }
        }
        let ancestor = home.path().join(".claude");
        let restore = RestorePerms(ancestor.clone());
        std::fs::set_permissions(&ancestor, std::fs::Permissions::from_mode(0o000)).unwrap();
        if std::fs::read_dir(&ancestor).is_ok() {
            let uid = std::process::Command::new("id")
                .arg("-u")
                .output()
                .ok()
                .and_then(|out| String::from_utf8(out.stdout).ok());
            if uid.as_deref().map(str::trim) == Some("0") {
                return;
            }
            panic!("chmod 000 did not deny listing on a non-root process");
        }

        let t_later = t0 + 48 * 60 * 60 * 1000;
        let blocked = run_fact_sync(
            home.path(),
            state.path(),
            ingest_url.clone(),
            false,
            t_later,
        )
        .await;
        let claude = blocked
            .reports
            .iter()
            .find(|(source, _)| *source == AgentSource::Claude)
            .unwrap()
            .1
            .clone();
        assert!(claude.discovery_errors >= 1);
        assert!(!claude.is_complete());
        assert_eq!(
            claude.first_error.as_deref(),
            Some(collector_sync::DISCOVERY_INCOMPLETE)
        );
        assert!(!claude.first_error.as_deref().unwrap_or("").contains('/'));
        assert_eq!(last_complete_sync_at_ms(state.path()), Some(t0));

        std::fs::set_permissions(&restore.0, std::fs::Permissions::from_mode(0o755)).unwrap();
        drop(restore);

        // If the blocked pass had treated the unreadable ancestor as a missing root, the watermark
        // would have advanced to t_later and resume_incremental would drop delayed (mtime t0+2h).
        let recovered = run_fact_sync(home.path(), state.path(), ingest_url, false, t_later).await;
        let claude = recovered
            .reports
            .iter()
            .find(|(source, _)| *source == AgentSource::Claude)
            .unwrap()
            .1
            .clone();
        assert_eq!(claude.discovery_errors, 0);
        assert_eq!(claude.selected, 1);
        assert_eq!(claude.advanced, 1);
        assert!(cursor_store(state.path())
            .get(AgentSource::Claude, delayed.to_str().unwrap())
            .unwrap()
            .is_some());
        assert_eq!(last_complete_sync_at_ms(state.path()), Some(t_later));
    }

    #[tokio::test]
    async fn parser_migration_reparses_known_old_transcripts_without_importing_unknown_ones() {
        let home = crate::test_support::private_tempdir();
        let state = crate::test_support::private_tempdir();
        let claude_dir = home.path().join(".claude/projects/p1");
        std::fs::create_dir_all(&claude_dir).unwrap();
        let transcript = r#"{"type":"assistant","timestamp":"2026-05-27T00:00:00Z","sessionId":"known","message":{"id":"m1","role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"APP_LABEL=ci git status"}}]}}"#;
        let first_sync = 1_779_840_000_000;
        let write_transcript = |name: &str, content: &[u8]| {
            let path = claude_dir.join(name);
            std::fs::write(&path, content).unwrap();
            std::fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(UNIX_EPOCH + Duration::from_millis(first_sync as u64))
                .unwrap();
        };
        write_transcript("known.jsonl", transcript.as_bytes());
        let uploads = Arc::new(Mutex::new(
            Vec::<collector_contracts::AgentIngestEnvelope>::new(),
        ));
        let ingest_url = spawn_http({
            let uploads = Arc::clone(&uploads);
            move |raw| {
                let envelope = serde_json::from_str(&request_json(&raw)).unwrap();
                uploads.lock().unwrap().push(envelope);
                raw_response(
                    202,
                    "Accepted",
                    r#"{"accepted":true,"sessions":1,"skipped_conflict":0}"#,
                )
            }
        })
        .await;
        run_fact_sync(
            home.path(),
            state.path(),
            ingest_url.clone(),
            false,
            first_sync,
        )
        .await;
        write_transcript("unknown.jsonl", CLAUDE);
        let mut old_store = cursor_store(state.path());
        old_store.set_active_parser_version("0.3.0");
        // Restore the 0.3.0 fact hash for the same accepted tool invocation.
        let mut prior = uploads.lock().unwrap()[0].facts.clone();
        let tool = &mut prior.tool_events[0];
        tool.command_program = "APP_LABEL=ci".to_string();
        tool.command_family = tool.command_program.clone();
        tool.command_subcommand = "git".to_string();
        let (_, prior_cursors) = old_store
            .filter_unsent_facts(AgentSource::Claude, prior)
            .unwrap();
        old_store
            .advance_facts(AgentSource::Claude, &prior_cursors)
            .unwrap();
        for cursor in old_store.list(AgentSource::Claude).unwrap() {
            old_store.advance(AgentSource::Claude, &cursor).unwrap();
        }
        old_store.mark_parser_version("0.3.0").unwrap();
        let upgrade = first_sync + 7 * 86_400_000;
        old_store
            .mark_complete_sync(upgrade - 60_000, first_sync)
            .unwrap();

        let migrated = run_fact_sync(home.path(), state.path(), ingest_url, false, upgrade).await;
        let claude = migrated
            .reports
            .iter()
            .find(|(source, _)| *source == AgentSource::Claude)
            .unwrap()
            .1
            .clone();
        assert_eq!(claude.source_files_scanned, 2);
        assert_eq!(claude.selected, 1);
        assert_eq!(migrated.files_read, 1);
        assert_eq!(claude.advanced, 1);
        let uploads = uploads.lock().unwrap();
        assert_eq!(uploads.len(), 2);
        let corrected = &uploads[1].facts.tool_events;
        assert_eq!(corrected.len(), 1);
        assert_eq!(corrected[0].tool_use_id.as_deref(), Some("t1"));
        assert_eq!(corrected[0].command_program, "git");
        assert_eq!(corrected[0].command_subcommand, "status");
        assert_eq!(
            cursor_store(state.path())
                .parser_version()
                .unwrap()
                .as_deref(),
            Some(PARSER_VERSION)
        );
    }

    #[tokio::test]
    async fn failed_parser_migration_keeps_the_old_version_for_retry() {
        let home = crate::test_support::private_tempdir();
        let state = crate::test_support::private_tempdir();
        let claude_dir = home.path().join(".claude/projects/p1");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::write(claude_dir.join("known.jsonl"), CLAUDE).unwrap();
        let accepted = spawn_http(|_raw| {
            raw_response(
                202,
                "Accepted",
                r#"{"accepted":true,"sessions":1,"skipped_conflict":0}"#,
            )
        })
        .await;
        run_fact_sync(
            home.path(),
            state.path(),
            accepted,
            false,
            1_779_840_000_000,
        )
        .await;
        let mut old_store = cursor_store(state.path());
        old_store.set_active_parser_version("0.1.0");
        for cursor in old_store.list(AgentSource::Claude).unwrap() {
            old_store.advance(AgentSource::Claude, &cursor).unwrap();
        }
        old_store.mark_parser_version("0.1.0").unwrap();
        let rejected =
            spawn_http(|_raw| raw_response(500, "Error", r#"{"error":"ingest_failed"}"#)).await;

        let outcome = run_fact_sync(
            home.path(),
            state.path(),
            rejected,
            false,
            9_000_000_000_000,
        )
        .await;
        assert!(outcome.reports.iter().any(|(_, report)| report.failed > 0));
        assert_eq!(
            cursor_store(state.path())
                .parser_version()
                .unwrap()
                .as_deref(),
            Some("0.1.0")
        );
    }

    #[tokio::test]
    async fn replay_resends_accepted_facts_without_deleting_cursor_state() {
        let home = crate::test_support::private_tempdir();
        let state = crate::test_support::private_tempdir();
        let claude_dir = home.path().join(".claude/projects/p1");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::write(claude_dir.join("session.jsonl"), CLAUDE).unwrap();
        let hits = Arc::new(Mutex::new(0u32));
        let ingest_url = spawn_http({
            let hits = Arc::clone(&hits);
            move |_raw| {
                *hits.lock().unwrap() += 1;
                raw_response(
                    202,
                    "Accepted",
                    r#"{"accepted":true,"sessions":1,"skipped_conflict":0}"#,
                )
            }
        })
        .await;
        run_fact_sync(
            home.path(),
            state.path(),
            ingest_url.clone(),
            false,
            1_779_840_000_000,
        )
        .await;
        let before = cursor_store(state.path())
            .list(AgentSource::Claude)
            .unwrap();

        let replayed = run_fact_sync(
            home.path(),
            state.path(),
            ingest_url,
            true,
            1_779_840_000_000,
        )
        .await;
        let after = cursor_store(state.path())
            .list(AgentSource::Claude)
            .unwrap();
        let claude = replayed
            .reports
            .iter()
            .find(|(source, _)| *source == AgentSource::Claude)
            .unwrap();
        assert_eq!(claude.1.advanced, 1);
        assert_eq!(*hits.lock().unwrap(), 2);
        assert_eq!(after, before);
    }

    #[tokio::test]
    async fn antigravity_and_muse_transcripts_sync_while_skipping_sidecar_files() {
        const ANTIGRAVITY: &[u8] = br#"{"type":"USER_INPUT","step_index":0,"created_at":"2026-12-10T01:00:00.000Z","content":"hello"}
{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-12-10T01:00:02.000Z","model":"gemini-4-neon-xhigh","input_tokens":100,"cache_read_tokens":500,"output_tokens":40}
"#;
        const MUSE: &[u8] = br#"{"schema_version":1,"seq":1,"recorded_at":1796863843358805,"stream":{"kind":"session","id":"muse-sess-1"},"payload_type":"runtime.session.metadata","payload":{"record":{"workspace_root":"/work/repo","provider_id":"meta","model_id":"muse-wonder-full-1.0"}}}
{"schema_version":1,"seq":2,"recorded_at":1796863844000000,"payload_type":"runtime.user_intent.accepted","payload":{"intent_id":"i1"}}
{"schema_version":1,"seq":3,"recorded_at":1796863845000000,"payload_type":"runtime.session","payload":{"kind":"run","event":{"kind":"model_completed","usage":{"input_tokens":1000,"cached_tokens":600,"output_tokens":80,"reasoning_tokens":20}}}}
"#;

        let home = crate::test_support::private_tempdir();
        let state = crate::test_support::private_tempdir();

        let agy_logs = home
            .path()
            .join(".gemini")
            .join("antigravity-acp")
            .join("brain")
            .join("agy-conv-1")
            .join(".system_generated")
            .join("logs");
        let agy_chunks = agy_logs.join("chunks");
        std::fs::create_dir_all(&agy_chunks).unwrap();
        let agy_path = agy_logs.join("transcript.jsonl");
        std::fs::write(&agy_path, ANTIGRAVITY).unwrap();
        std::fs::write(agy_logs.join("transcript_full.jsonl"), ANTIGRAVITY).unwrap();
        std::fs::write(agy_chunks.join("transcript.jsonl"), ANTIGRAVITY).unwrap();

        let muse_day = home
            .path()
            .join(".muse")
            .join("share")
            .join("muse")
            .join("sessions")
            .join("2026")
            .join("12")
            .join("10");
        let muse_dir = muse_day.join("muse-sess-1");
        let muse_view = muse_day.join(".msp-view-tmp");
        std::fs::create_dir_all(&muse_dir).unwrap();
        std::fs::create_dir_all(&muse_view).unwrap();
        let muse_path = muse_dir.join("session.jsonl");
        std::fs::write(&muse_path, MUSE).unwrap();
        std::fs::write(muse_view.join("session.jsonl"), MUSE).unwrap();

        let uploaded = Arc::new(Mutex::new(Vec::<(AgentSource, usize)>::new()));
        let ingest_url = spawn_http({
            let uploaded = Arc::clone(&uploaded);
            move |raw| {
                let env: collector_contracts::AgentIngestEnvelope =
                    serde_json::from_str(&request_json(&raw)).unwrap();
                uploaded
                    .lock()
                    .unwrap()
                    .push((env.batch.source, env.facts.messages.len()));
                raw_response(
                    202,
                    "Accepted",
                    r#"{"accepted":true,"sessions":1,"skipped_conflict":0}"#,
                )
            }
        })
        .await;

        let outcome = run_fact_sync(
            home.path(),
            state.path(),
            ingest_url,
            false,
            1_796_865_000_000,
        )
        .await;

        let agy = outcome
            .reports
            .iter()
            .find(|(source, _)| *source == AgentSource::Antigravity)
            .unwrap();
        assert_eq!(agy.1.source_files_scanned, 1);
        assert_eq!(agy.1.advanced, 1);

        let muse = outcome
            .reports
            .iter()
            .find(|(source, _)| *source == AgentSource::Muse)
            .unwrap();
        assert_eq!(muse.1.source_files_scanned, 1);
        assert_eq!(muse.1.advanced, 1);

        let uploaded = uploaded.lock().unwrap();
        assert_eq!(
            *uploaded,
            vec![(AgentSource::Antigravity, 2), (AgentSource::Muse, 2)]
        );
        let store = cursor_store(state.path());
        assert!(store
            .get(AgentSource::Antigravity, agy_path.to_str().unwrap())
            .unwrap()
            .is_some());
        assert!(store
            .get(AgentSource::Muse, muse_path.to_str().unwrap())
            .unwrap()
            .is_some());
    }
}
