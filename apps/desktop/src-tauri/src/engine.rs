// SPDX-License-Identifier: Apache-2.0
// Trace Flow Desktop: the background sync engine.

//! The desktop's sync loop.
//!
//! `collector-sync` is deliberately headless: it gives the embedder discovery, assembly, the cursor
//! store, and a per-cycle drive loop, but the long-running watcher + drive loop "are seams the embedder
//! wires up" (unlike otto-sync's `spawn_orchestrator`). This module is that seam for the desktop — a
//! single tokio task driven by a command channel and a periodic tick. Each cycle calls the *same*
//! [`collector_embedder::sync::run`] the CLI calls, so redaction, cursor advance-only-on-2xx, and
//! batching are identical across both embedders.
//!
//! **First-egress gate:** on a fresh install the engine starts `paused`. Nothing is
//! read for upload and nothing is POSTed until the user explicitly authorizes it — either
//! `StartSyncing` (resume + one-time backfill) or `SyncNow` (resume + one incremental cycle).
//! Detecting sources (file counts) is read-only and does not require resuming.
//!
//! That authorization is persisted in [`SettingsFile`] and honoured on relaunch: an app that was
//! syncing when it quit (or was restarted by login autostart) comes back syncing and runs a cycle at
//! once. Before this, every relaunch silently reset to paused and weeks of transcripts went unsynced.

use std::sync::mpsc as std_mpsc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use collector_embedder::connection::{Connection, Paths};
use collector_embedder::cycle::{self, CycleOutcome};
use collector_embedder::sources::SourceHomes;
use collector_embedder::sync::{self, Window};
use tokio::sync::{mpsc, oneshot};

use crate::settings::{Settings, SettingsFile};
use crate::state::{AppStateBus, ConnectionState, SourceCounts, SyncStatus};

/// Commands the UI (tray menu or window) sends the engine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineCommand {
    /// "Start syncing": authorize egress and run a pass immediately, then stay resumed in incremental
    /// watch mode. The first pass to reach ingest is the one-time `7d` history backfill (recorded in
    /// settings); every later pass is incremental.
    StartSyncing,
    /// "Sync now": the same as `StartSyncing`, offered from the tray while already syncing. It
    /// unpauses first, so unlike the old run-now path it never silently no-ops on a paused engine.
    /// (Connecting, if not yet connected, happens in the command layer before this is sent, since the
    /// device flow needs a browser + loopback listener.)
    SyncNow,
    /// Resume the loop without forcing a backfill.
    Resume,
    /// Stop all egress; the loop stays alive but does no work until resumed.
    Pause,
}

#[derive(Clone)]
pub struct EngineHandle {
    tx: mpsc::UnboundedSender<EngineCommand>,
}

impl EngineHandle {
    /// Send a command; returns false if the engine task has gone away.
    pub fn send(&self, cmd: EngineCommand) -> bool {
        self.tx.send(cmd).is_ok()
    }
}

/// Spawn the engine task and return a handle to drive it. Refreshes source counts immediately so the
/// first-run window has data before any egress.
///
/// Uses `tauri::async_runtime::spawn`, not bare `tokio::spawn`: this is called from Tauri's `setup`
/// hook, which runs on a thread with no active tokio runtime, so `tokio::spawn` would panic. Tauri's
/// runtime is initialised on demand and lives for the app, and `run_loop`'s `interval`/`select!` run
/// inside it on the tokio reactor.
///
/// `app_version` is the release version every upload reports to the ingest compatibility policy.
pub fn spawn(bus: AppStateBus, settings_file: SettingsFile, app_version: String) -> EngineHandle {
    let (tx, rx) = mpsc::unbounded_channel();
    tauri::async_runtime::spawn(run_loop(rx, bus, settings_file, app_version));
    EngineHandle { tx }
}

async fn run_loop(
    mut rx: mpsc::UnboundedReceiver<EngineCommand>,
    bus: AppStateBus,
    settings_file: SettingsFile,
    app_version: String,
) {
    let mut worker = SyncWorker::new();
    let mut settings = load_settings(&settings_file);
    if let Some(home) = dirs_home() {
        settings.source_homes.merge(&SourceHomes::resolve(&home));
        persist(&settings_file, &settings);
    }
    let mut ticker = tokio::time::interval(cycle::DEFAULT_INTERVAL);
    // The first tick fires immediately; skip it so a paused engine does nothing on startup. A
    // resumed engine runs its own catch-up cycle below instead of waiting a full tick.
    ticker.tick().await;

    bus.update(|s| {
        if settings.syncing {
            s.sync = SyncStatus::Idle;
        }
    });
    refresh_connection(&bus);
    refresh_sources(&bus, Some(&settings.source_homes));

    // Set when the ingest Worker shed load; periodic ticks wait it out. An explicit click still runs.
    let mut backoff_until: Option<Instant> = None;

    if settings.syncing {
        tracing::info!("sync authorized before relaunch; resuming");
        backoff_until = run_authorized_cycle(&mut worker, &bus, &mut settings, &app_version).await;
        persist(&settings_file, &settings);
    }

    loop {
        tokio::select! {
            cmd = rx.recv() => {
                let Some(cmd) = cmd else { break };
                match cmd {
                    EngineCommand::Pause => {
                        settings.syncing = false;
                        bus.update(|s| s.sync = SyncStatus::Paused);
                    }
                    EngineCommand::Resume => {
                        settings.syncing = true;
                        set_idle(&bus);
                    }
                    EngineCommand::StartSyncing | EngineCommand::SyncNow => {
                        settings.syncing = true;
                        // Persist the authorization before the (possibly long) pass so a quit
                        // mid-backfill still comes back syncing.
                        persist(&settings_file, &settings);
                        backoff_until = run_authorized_cycle(&mut worker, &bus, &mut settings, &app_version).await;
                    }
                }
                persist(&settings_file, &settings);
            }
            _ = ticker.tick() => {
                if backoff_until.is_some_and(|until| Instant::now() < until) {
                    tracing::info!("sync tick skipped: ingest asked collectors to back off");
                    continue;
                }
                if settings.syncing {
                    let before = settings.clone();
                    backoff_until = run_authorized_cycle(&mut worker, &bus, &mut settings, &app_version).await;
                    if settings != before {
                        persist(&settings_file, &settings);
                    }
                }
            }
        }
    }
}

/// One authorized pass, in the window [`cycle::authorized_window`] picks. Returns when periodic
/// passes may resume if the ingest Worker shed load.
async fn run_authorized_cycle(
    worker: &mut SyncWorker,
    bus: &AppStateBus,
    settings: &mut Settings,
    app_version: &str,
) -> Option<Instant> {
    let window = window_for_authorized_cycle(settings);
    let outcome = run_cycle(
        worker,
        bus,
        window,
        settings.source_homes.clone(),
        app_version,
    )
    .await?;
    apply_authorized_cycle(settings, &outcome);
    let backoff = outcome.backoff?;
    tracing::warn!(
        backoff_secs = backoff.as_secs(),
        "ingest shed load; pausing periodic sync"
    );
    Some(Instant::now() + backoff)
}

fn window_for_authorized_cycle(settings: &Settings) -> Window {
    let first_backfill =
        sync::window_from_since(cycle::DEFAULT_FIRST_BACKFILL).unwrap_or(Window::Incremental);
    cycle::authorized_window(settings.backfilled, first_backfill)
}

fn apply_authorized_cycle(settings: &mut Settings, outcome: &CycleOutcome) {
    if outcome.reached_ingest() {
        settings.backfilled = true;
    }
}

fn sync_status_from_outcome(outcome: &CycleOutcome) -> SyncStatus {
    match outcome.error() {
        Some(err) => SyncStatus::Error {
            message: err.to_string(),
        },
        None => SyncStatus::Idle,
    }
}

/// Unreadable settings (a corrupt file) fall back to the paused defaults, but loudly: the error lands
/// in the tray's recent-errors list, and the engine stays `Paused` so the tray offers "Start syncing",
/// the click that actually recovers.
fn load_settings(file: &SettingsFile) -> Settings {
    match file.load() {
        Ok(settings) => settings,
        Err(err) => {
            tracing::error!(error = %err, "settings unreadable; starting paused, start syncing again");
            Settings::default()
        }
    }
}

/// A failed write must not stop the current process from syncing; it only means the next relaunch may
/// start paused, so log it where the tray's error list will surface it.
fn persist(file: &SettingsFile, settings: &Settings) {
    if let Err(err) = file.save(settings) {
        tracing::error!(error = %err, "failed to save settings");
    }
}

/// Run one sync pass over all sources, mirroring the result into the state bus. A failed cycle records
/// a stable error class (never a secret) and leaves the engine resumed so the next tick retries.
///
/// The sync engine (`collector-sync`) is deliberately single-task and **not `Send`** — its cycle holds
/// a rusqlite cursor connection across awaits, and `SyncTuning` overlaps upload latency on one task
/// rather than across threads (see the crate's `IngestClient`/`SyncTuning` notes). So the cycle runs on
/// a dedicated blocking thread with its own current-thread runtime — exactly like the CLI's
/// `#[tokio::main]` block-on — and only its `Send` outcome crosses back. This keeps the command loop
/// spawnable on the multi-threaded Tauri runtime without widening the shared crate's contract.
/// Returns the cycle outcome when a pass ran. `None` means the engine skipped (not connected,
/// missing credential) or the blocking task panicked — those must not retire the backfill window.
async fn run_cycle(
    worker: &mut SyncWorker,
    bus: &AppStateBus,
    window: Window,
    source_homes: SourceHomes,
    app_version: &str,
) -> Option<CycleOutcome> {
    let conn = match Paths::resolve().and_then(|p| p.load_connection()) {
        Ok(Some(conn)) => conn,
        Ok(None) => {
            tracing::warn!("sync skipped: not connected");
            publish_disconnected(bus);
            return None;
        }
        Err(err) => {
            tracing::error!(error = %err, "sync skipped: connection read failed");
            bus.update(|s| {
                s.sync = SyncStatus::Error {
                    message: "connection read failed - sign in again".to_string(),
                }
            });
            return None;
        }
    };

    let ingest_url = match conn.sync_ingest_url() {
        Ok(url) => url,
        Err(err) => {
            tracing::warn!(error = %err, "sync skipped: connection missing ingest URL");
            publish_connection(bus, &conn);
            bus.update(|s| {
                s.sync = SyncStatus::Error {
                    message: "connection missing ingest URL - sign in again".to_string(),
                };
            });
            return None;
        }
    };

    let credentials = match Paths::resolve() {
        Ok(paths) => conn.credentials(&paths),
        Err(err) => {
            tracing::error!(error = %err, "sync skipped: state dir unresolved");
            return None;
        }
    };
    let credential = match credentials.load(&conn.org_id) {
        Ok(Some(secret)) => secret,
        Ok(None) => {
            tracing::warn!("sync skipped: no Collector Credential in keychain");
            bus.update(|s| {
                s.sync = SyncStatus::Error {
                    message: "no credential - sign in again".to_string(),
                }
            });
            return None;
        }
        Err(err) => {
            tracing::error!(error = %err, "sync skipped: keychain read failed");
            bus.update(|s| {
                s.sync = SyncStatus::Error {
                    message: "keychain read failed - sign in again".to_string(),
                }
            });
            return None;
        }
    };

    let Some(home) = dirs_home() else {
        tracing::error!("sync skipped: no home directory");
        return None;
    };

    bus.update(|s| s.sync = SyncStatus::Syncing);

    let pass = BlockingPass {
        org_id: conn.org_id,
        credential,
        ingest_url,
        home,
        source_homes: source_homes.clone(),
        window,
        now_ms: now_ms(),
        app_version: app_version.to_string(),
    };
    let result = worker.run(pass).await;

    let outcome = match result {
        Some(outcome) => {
            let first_error = outcome.first_error.as_deref().unwrap_or("");
            let setup_error = outcome.setup_error.as_deref().unwrap_or("");
            if outcome.first_error.is_some() || outcome.setup_error.is_some() {
                tracing::warn!(
                    advanced = outcome.advanced,
                    failed = outcome.failed,
                    first_error = %first_error,
                    setup_error = %setup_error,
                    "sync cycle failed"
                );
            } else {
                tracing::info!(
                    advanced = outcome.advanced,
                    failed = outcome.failed,
                    "sync cycle finished"
                );
            }
            bus.update(|s| {
                s.last_sync_at = Some(SystemTime::now());
                s.sync = sync_status_from_outcome(&outcome);
            });
            Some(outcome)
        }
        None => {
            tracing::error!("sync worker thread exited unexpectedly");
            bus.update(|s| {
                s.sync = SyncStatus::Error {
                    message: "sync task crashed".to_string(),
                }
            });
            None
        }
    };

    refresh_sources(bus, Some(&source_homes));
    outcome
}

type WorkerJob = Box<dyn FnOnce(&tokio::runtime::Runtime) -> CycleOutcome + Send>;

/// One dedicated long-lived OS thread owning a single `current_thread` Tokio runtime for sync
/// passes. Running every pass on the same thread keeps `regex` thread-local DFA caches pinned to
/// one slot instead of multiplying across Tokio's blocking pool, and calls `reclaim_memory()` at
/// the end of each pass. Respawns transparently if a transient thread-creation error, runtime
/// build failure, or panic disconnects the worker.
struct SyncWorker {
    tx: Option<std_mpsc::Sender<(WorkerJob, oneshot::Sender<CycleOutcome>)>>,
}

impl SyncWorker {
    fn new() -> Self {
        Self { tx: None }
    }

    fn spawn_thread() -> Option<std_mpsc::Sender<(WorkerJob, oneshot::Sender<CycleOutcome>)>> {
        let (tx, rx) = std_mpsc::channel::<(WorkerJob, oneshot::Sender<CycleOutcome>)>();
        match std::thread::Builder::new()
            .name("trace-flow-sync".to_string())
            .spawn(move || {
                let mut runtime: Option<tokio::runtime::Runtime> = None;
                while let Ok((job, reply)) = rx.recv() {
                    let outcome = match runtime.as_ref() {
                        Some(rt) => job(rt),
                        None => match tokio::runtime::Builder::new_current_thread()
                            .enable_all()
                            .build()
                        {
                            Ok(rt) => {
                                let out = job(&rt);
                                runtime = Some(rt);
                                out
                            }
                            Err(err) => {
                                CycleOutcome::setup_failure(format!("build runtime: {err}"))
                            }
                        },
                    };
                    collector_embedder::memory::reclaim_memory();
                    let _ = reply.send(outcome);
                }
            }) {
            Ok(_) => Some(tx),
            Err(err) => {
                tracing::error!(error = %err, "failed to spawn sync worker thread");
                None
            }
        }
    }

    async fn run(&mut self, pass: BlockingPass) -> Option<CycleOutcome> {
        self.run_job(Box::new(move |rt| pass.run_on(rt))).await
    }

    async fn run_job(&mut self, job: WorkerJob) -> Option<CycleOutcome> {
        let (reply_tx, reply_rx) = oneshot::channel();
        let mut msg = (job, reply_tx);
        if let Some(tx) = self.tx.as_ref() {
            match tx.send(msg) {
                Ok(()) => {
                    return match reply_rx.await {
                        Ok(outcome) => Some(outcome),
                        Err(_) => {
                            self.tx = None;
                            None
                        }
                    };
                }
                Err(std_mpsc::SendError(unsent)) => {
                    self.tx = None;
                    msg = unsent;
                }
            }
        }
        let tx = Self::spawn_thread()?;
        if tx.send(msg).is_err() {
            return None;
        }
        self.tx = Some(tx);
        match reply_rx.await {
            Ok(outcome) => Some(outcome),
            Err(_) => {
                self.tx = None;
                None
            }
        }
    }
}

/// The owned inputs of one pass, moved onto the dedicated sync thread that runs it.
struct BlockingPass {
    org_id: String,
    credential: String,
    ingest_url: String,
    home: std::path::PathBuf,
    source_homes: SourceHomes,
    window: Window,
    now_ms: i64,
    app_version: String,
}

impl BlockingPass {
    fn run_on(self, runtime: &tokio::runtime::Runtime) -> CycleOutcome {
        let result = runtime.block_on(sync::run_detailed(sync::RunConfig {
            ingest_url: self.ingest_url,
            credential: self.credential,
            org_id: &self.org_id,
            home: &self.home,
            source_homes: Some(&self.source_homes),
            window: self.window,
            replay: false,
            now_ms: self.now_ms,
            batch_id_prefix: "desktop",
            app_version: &self.app_version,
            state_dir: None,
        }));

        if let Ok(outcome) = &result {
            log_report_details(&outcome.reports);
        }
        CycleOutcome::from_run(&result)
    }
}

fn log_report_details(reports: &[(collector_contracts::AgentSource, sync::SourceReport)]) {
    for (source, report) in reports {
        // Each quarantine is reported once; later passes skip the unit silently.
        for vendor_session_id in &report.quarantined {
            tracing::warn!(
                source = ?source,
                vendor_session_id = %vendor_session_id,
                "session quarantined: ingest rejected it; retried when it changes"
            );
        }
        // The tray's recent-errors list shows only the message, so the counts and codes are in it as
        // well as in the structured fields.
        if let Some(cause) = &report.invalid_envelope {
            tracing::warn!(
                source = ?source,
                reason = cause.reason.as_deref().unwrap_or(""),
                category = cause.category.as_deref().unwrap_or(""),
                "{source:?}: ingest rejected an envelope: {cause}"
            );
        }
        if report.skipped_lines > 0 {
            tracing::warn!(
                source = ?source,
                skipped_lines = report.skipped_lines,
                "{source:?}: skipped {} malformed transcript line(s)",
                report.skipped_lines
            );
        }
        if report.skipped_collapsed_archives > 0 {
            tracing::info!(
                source = ?source,
                skipped_collapsed_archives = report.skipped_collapsed_archives,
                "{source:?}: skipped {} rollout(s) collapsed when compressed",
                report.skipped_collapsed_archives
            );
        }
    }
}

fn set_idle(bus: &AppStateBus) {
    bus.update(|s| {
        if matches!(s.sync, SyncStatus::Paused) {
            s.sync = SyncStatus::Idle;
        }
    });
}

/// Reflect the on-disk connection into the bus (read-only; no egress).
pub fn refresh_connection(bus: &AppStateBus) {
    match Paths::resolve().and_then(|p| p.load_connection()) {
        Ok(Some(conn)) => publish_connection(bus, &conn),
        Ok(None) => publish_disconnected(bus),
        Err(err) => tracing::warn!(error = %err, "failed to read connection state"),
    }
}

fn publish_connection(bus: &AppStateBus, connection: &Connection) {
    let next = ConnectionState::Connected {
        org_id: connection.org_id.clone(),
        collector_id: connection.collector_id.clone(),
    };
    bus.update(|state| state.connection = next);
}

fn publish_disconnected(bus: &AppStateBus) {
    bus.update(|state| state.connection = ConnectionState::Disconnected);
}

/// Recount local `.jsonl` files per source (read-only; no egress).
pub fn refresh_sources(bus: &AppStateBus, configured: Option<&SourceHomes>) {
    let Some(home) = dirs_home() else { return };
    let resolved;
    let homes = match configured {
        Some(homes) => homes,
        None => {
            resolved = SourceHomes::resolve(&home);
            &resolved
        }
    };
    let detected = collector_embedder::sources::detect_configured(homes, &home);
    let mut counts = SourceCounts::default();
    for d in detected {
        match d.source {
            collector_contracts::AgentSource::Claude => counts.claude_files = d.file_count as u32,
            collector_contracts::AgentSource::Codex => counts.codex_files = d.file_count as u32,
            collector_contracts::AgentSource::Antigravity => {
                counts.antigravity_files = d.file_count as u32;
            }
            collector_contracts::AgentSource::Muse => counts.muse_files = d.file_count as u32,
            collector_contracts::AgentSource::Cursor => {}
        }
    }
    bus.update(|s| s.sources = counts);
}

pub(crate) fn dirs_home() -> Option<std::path::PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(std::path::PathBuf::from)
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod worker_tests {
    use super::*;

    #[tokio::test]
    async fn sync_worker_respawns_after_disconnected_channel_and_panic() {
        // 1. Disconnected sender recovers transparently on the same call.
        let (dead_tx, dead_rx) = std_mpsc::channel();
        drop(dead_rx);
        let mut worker = SyncWorker { tx: Some(dead_tx) };
        let ok = worker
            .run_job(Box::new(|_| {
                CycleOutcome::setup_failure("ok-1".to_string())
            }))
            .await;
        assert_eq!(
            ok.as_ref().and_then(|o| o.setup_error.as_deref()),
            Some("ok-1")
        );
        assert!(worker.tx.is_some());

        // 2. Worker panic returns None for that pass and clears tx, then the next pass respawns.
        let crashed = worker
            .run_job(Box::new(|_| panic!("simulated crash")))
            .await;
        assert!(crashed.is_none());
        assert!(worker.tx.is_none());

        let recovered = worker
            .run_job(Box::new(|_| {
                CycleOutcome::setup_failure("ok-2".to_string())
            }))
            .await;
        assert_eq!(
            recovered.as_ref().and_then(|o| o.setup_error.as_deref()),
            Some("ok-2")
        );
        assert!(worker.tx.is_some());
    }
}
