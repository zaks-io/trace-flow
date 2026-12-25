// SPDX-License-Identifier: Apache-2.0
// Trace Flow Desktop: the subscription limits loop.

use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use collector_api_client::{CollectorApiClient, CollectorApiClientConfig, QuotaError};
use collector_contracts::{QuotaReport, QuotaResponse};
use collector_embedder::connection::Paths;
use collector_embedder::cycle;
use collector_embedder::quota::{codex, ReadError};
use tokio::sync::Notify;
use tokio::time::Instant;

use super::{QuotaState, SaveError};
use crate::engine::{dirs_home, now_ms};
use crate::state::{AppState, AppStateBus, ConnectionState, SyncStatus};

const SAVE_TIMEOUT: Duration = Duration::from_secs(20);
/// A new credential reaches Agent Ingest a moment after sign-in, and Workers KV remembers for about a
/// minute that a key was missing, so asking too early costs more than waiting
/// (<https://developers.cloudflare.com/kv/concepts/how-kv-works/>).
const SIGN_IN_DELAY: Duration = Duration::from_secs(5);

/// What decides whether limits are read, and for whom.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Inputs {
    enabled: bool,
    paused: bool,
    connection: ConnectionState,
}

impl Inputs {
    pub(super) fn of(state: &AppState) -> Self {
        Self {
            enabled: state.quota.enabled,
            paused: matches!(state.sync, SyncStatus::Paused),
            connection: state.connection.clone(),
        }
    }

    pub(super) fn active(&self) -> bool {
        self.enabled && !self.paused && self.connection != ConnectionState::Disconnected
    }

    /// How long to wait before the first read after `previous` became these inputs.
    pub(super) fn delay_after(&self, previous: &Self) -> Duration {
        if self.connection == previous.connection {
            Duration::ZERO
        } else {
            SIGN_IN_DELAY
        }
    }
}

/// Polls while tracking is active. Any change to the inputs drops a read or save in progress, so
/// turning tracking off, pausing or signing in as someone else takes effect at once.
pub(super) async fn run(bus: AppStateBus, requests: Arc<Notify>, codex_home: Option<PathBuf>) {
    let mut states = bus.subscribe();
    let mut inputs = Inputs::of(&states.borrow());
    let mut delay = Duration::ZERO;
    loop {
        let changed = async {
            let state = states.wait_for(|state| Inputs::of(state) != inputs).await;
            state.map(|state| Inputs::of(&state))
        };
        let next = if inputs.active() {
            tokio::select! {
                next = changed => next,
                never = poll(&bus, &requests, codex_home.as_deref(), delay) => match never {},
            }
        } else {
            changed.await
        };
        let Ok(next) = next else { return };
        bus.update(|s| {
            s.quota.refreshing = false;
            if !next.enabled || next.connection != inputs.connection {
                s.quota = QuotaState {
                    enabled: s.quota.enabled,
                    ..QuotaState::default()
                };
            }
        });
        delay = next.delay_after(&inputs);
        inputs = next;
    }
}

async fn poll(
    bus: &AppStateBus,
    requests: &Notify,
    codex_home: Option<&Path>,
    delay: Duration,
) -> Infallible {
    let mut ticker = tokio::time::interval_at(Instant::now() + delay, cycle::DEFAULT_INTERVAL);
    loop {
        tokio::select! {
            _ = ticker.tick() => {}
            () = requests.notified() => ticker.reset(),
        }
        refresh(bus, codex_home).await;
    }
}

async fn refresh(bus: &AppStateBus, codex_home: Option<&Path>) {
    bus.update(|s| s.quota.refreshing = true);
    let read = match dirs_home() {
        Some(home) => codex::read(&home, codex_home).await,
        None => Err(ReadError::Unexpected("no home directory".to_string())),
    };
    // Sent even without a reading: the answer brings the accounts other machines read.
    let report = QuotaReport {
        readings: read.iter().cloned().collect(),
    };
    let saved = save(&report).await;

    // A failure that lasts is logged once, not every five minutes.
    let before = bus.snapshot().quota;
    if let Err(err) = &read {
        if before.read_error.as_ref() != Some(err) {
            tracing::warn!(error = %err, "couldn't read Codex limits");
        }
    }
    if let Err(err) = &saved {
        if before.save_error.as_ref() != Some(err) {
            match err {
                SaveError::NeedsPermission => {
                    tracing::info!("saving subscription limits needs the user's permission");
                }
                SaveError::Failed(cause) => {
                    tracing::warn!(error = %cause, "couldn't save subscription limits");
                }
            }
        }
    }
    bus.update(|s| s.quota.record(read, saved, now_ms()));
}

async fn save(report: &QuotaReport) -> Result<QuotaResponse, SaveError> {
    let client = client()
        .await
        .map_err(|err| SaveError::Failed(format!("{err:#}")))?;
    client.report_quota(report).await.map_err(|err| match err {
        QuotaError::ScopeRequired => SaveError::NeedsPermission,
        other => SaveError::Failed(other.to_string()),
    })
}

async fn client() -> anyhow::Result<CollectorApiClient> {
    // The keychain can block on an unlock prompt.
    let connected =
        tauri::async_runtime::spawn_blocking(|| Paths::resolve()?.load_connected()).await??;
    let (connection, credential) = connected.context("not connected")?;
    let mut config = CollectorApiClientConfig::new(
        connection.sync_ingest_url()?,
        credential.context("no Collector Credential")?,
    );
    config.timeout = SAVE_TIMEOUT;
    CollectorApiClient::new(config)
}
