// SPDX-License-Identifier: Apache-2.0
// Trace Flow Desktop: how much of the user's coding subscriptions is left.

//! Keeps subscription limits current in the menu and in Trace Flow
//! (`docs/adr/0016-provider-usage-tracking.md`).
//!
//! Off until the user turns it on, and it runs apart from the sync engine: a slow or broken provider
//! CLI never delays a sync. Pausing the Collector pauses it too.

mod poll;
pub mod view;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use collector_contracts::{QuotaAccount, QuotaReading, QuotaResponse};
use collector_embedder::quota::ReadError;
use serde::{Deserialize, Serialize};
use tokio::sync::Notify;

use crate::settings::{JsonFile, Settings, SettingsFile};
use crate::state::AppStateBus;

/// Kept apart from `settings.json`, which the sync engine rewrites whole from its own copy.
const FILE_NAME: &str = "quota.json";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
struct QuotaSettings {
    enabled: bool,
}

/// Why readings are not reaching Trace Flow.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SaveError {
    /// The user has not allowed this Collector to save limits.
    NeedsPermission,
    Failed(String),
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct QuotaState {
    pub enabled: bool,
    pub refreshing: bool,
    /// This machine's account first, then the most recently read.
    pub accounts: Vec<QuotaAccount>,
    /// The account the CLI on this machine was last signed in to.
    local_account: Option<String>,
    /// Why the last read failed. `accounts` still holds the reading before it.
    pub read_error: Option<ReadError>,
    pub save_error: Option<SaveError>,
}

impl QuotaState {
    /// Take in one refresh. An unsaved reading is still shown, timed by this machine's clock.
    fn record(
        &mut self,
        read: Result<QuotaReading, ReadError>,
        saved: Result<QuotaResponse, SaveError>,
        now_ms: i64,
    ) {
        self.refreshing = false;
        if let Ok(reading) = &read {
            self.local_account = Some(reading.account_key.clone());
        }
        match (saved, &read) {
            (Ok(response), read) => {
                let shown = std::mem::replace(&mut self.accounts, response.accounts);
                self.save_error = None;
                // Nothing newer was read, so a reading that never reached Trace Flow is still the latest.
                if read.is_err() {
                    let mine = shown.into_iter().find(|account| self.is_local(account));
                    let newer = mine.filter(|mine| {
                        let saved = self.accounts.iter().find(|saved| same_account(saved, mine));
                        saved.is_none_or(|saved| saved.observed_at < mine.observed_at)
                    });
                    if let Some(mine) = newer {
                        self.show(mine);
                    }
                }
            }
            (Err(err), read) => {
                if let Ok(reading) = read {
                    self.show(QuotaAccount {
                        reading: reading.clone(),
                        observed_at: now_ms,
                    });
                }
                self.save_error = Some(err);
            }
        }
        self.read_error = read.err();
        let local = self.local_account.as_deref();
        self.accounts.sort_by_key(|account| {
            (
                Some(account.reading.account_key.as_str()) != local,
                std::cmp::Reverse(account.observed_at),
            )
        });
    }

    fn show(&mut self, account: QuotaAccount) {
        self.accounts.retain(|shown| !same_account(shown, &account));
        self.accounts.push(account);
    }

    fn is_local(&self, account: &QuotaAccount) -> bool {
        Some(&account.reading.account_key) == self.local_account.as_ref()
    }
}

fn same_account(a: &QuotaAccount, b: &QuotaAccount) -> bool {
    (a.reading.provider, &a.reading.account_key) == (b.reading.provider, &b.reading.account_key)
}

/// Turns tracking on and off and asks for a fresh reading. Managed in Tauri state for the tray.
#[derive(Clone)]
pub struct QuotaTracker {
    file: JsonFile<QuotaSettings>,
    bus: AppStateBus,
    requests: Arc<Notify>,
}

impl QuotaTracker {
    pub fn start(config_dir: &Path, bus: AppStateBus) -> Self {
        let file = JsonFile::<QuotaSettings>::named(config_dir, FILE_NAME);
        let settings = file.load().unwrap_or_else(|err| {
            tracing::error!(error = %err, "subscription limit settings unreadable; tracking is off");
            QuotaSettings::default()
        });
        bus.update(|s| s.quota.enabled = settings.enabled);
        let requests = Arc::new(Notify::new());
        tauri::async_runtime::spawn(poll::run(
            bus.clone(),
            requests.clone(),
            codex_home(config_dir),
        ));
        Self {
            file,
            bus,
            requests,
        }
    }

    pub fn refresh(&self) {
        self.requests.notify_one();
    }

    /// The choice takes effect only once it is saved, so a relaunch never tracks against it.
    pub fn toggle(&self) {
        let enabled = !self.bus.snapshot().quota.enabled;
        let saved = self.file.save(&QuotaSettings { enabled });
        if let Err(err) = &saved {
            tracing::error!(error = %err, "couldn't save the subscription limits choice");
        }
        // Publishing even an unchanged state puts back the check mark macOS already flipped.
        self.bus.update(|s| {
            if saved.is_ok() {
                s.quota.enabled = enabled;
            }
        });
    }
}

/// The Codex folder to read, or `None` when the CLI finds it by itself. An app opened from Finder does
/// not inherit the user's `CODEX_HOME`, but the sync engine remembers each folder an earlier launch saw.
fn codex_home(config_dir: &Path) -> Option<PathBuf> {
    if std::env::var_os("CODEX_HOME").is_some_and(|dir| !dir.is_empty()) {
        return None;
    }
    let settings = SettingsFile::at(config_dir).load().unwrap_or_else(|err| {
        tracing::error!(error = %err, "settings unreadable; reading limits from Codex's default folder");
        Settings::default()
    });
    chosen_codex_home(settings.source_homes.codex_homes)
}

/// The default folder comes first in the list and the one learned last comes last. A folder that is gone
/// was left behind by an old choice.
fn chosen_codex_home(homes: Vec<PathBuf>) -> Option<PathBuf> {
    homes.into_iter().rev().find(|dir| dir.is_dir())
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
