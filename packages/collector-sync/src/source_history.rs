// SPDX-License-Identifier: Apache-2.0

use super::{source_key, CursorStore, CursorStoreError};
use crate::{HistoryPreset, ImportWindow};
use collector_contracts::AgentSource;
use rusqlite::params;
use sha2::{Digest, Sha256};
use std::path::Path;

/// Roots present on a fresh install keep the authorized first-run window. On
/// upgrade a watermark exists but no root markers do. A later profile gets its
/// own marker even if another profile has already finished.
pub struct SourceHistory {
    pub window: ImportWindow,
    mode: Mode,
    roots: Vec<String>,
}

enum Mode {
    Requested,
    FirstPass,
    CatchUp(i64),
}

impl SourceHistory {
    pub fn requested(window: ImportWindow) -> Self {
        Self {
            window,
            mode: Mode::Requested,
            roots: Vec::new(),
        }
    }

    pub fn new(window: ImportWindow, first_pass: bool, incremental: bool, now_ms: i64) -> Self {
        let mode = if first_pass {
            Mode::FirstPass
        } else if incremental {
            Mode::CatchUp(ImportWindow::history(HistoryPreset::LastYear, now_ms).cutoff_ms())
        } else {
            Mode::Requested
        };
        Self {
            mode,
            ..Self::requested(window)
        }
    }

    /// Only call for nonempty roots. Pin an unfinished root's cutoff independently
    /// of the shared window so retries cannot widen other sources or lose edge files.
    pub fn window_for(
        &mut self,
        store: &CursorStore,
        source: AgentSource,
        root: &Path,
    ) -> Result<ImportWindow, CursorStoreError> {
        let window = self.window;
        if !matches!(source, AgentSource::Antigravity | AgentSource::Muse)
            || matches!(self.mode, Mode::Requested)
        {
            return Ok(window);
        }
        let digest = Sha256::digest(root.as_os_str().as_encoded_bytes());
        let key = format!("source_history_v1:{}:{digest:x}", source_key(source));
        let mut cutoff = window.cutoff_ms();
        if let Mode::CatchUp(start) = self.mode {
            let value = match store.get_meta(&key)? {
                Some(value) => value,
                None => {
                    store.conn.execute(
                        "INSERT OR IGNORE INTO cursor_meta (org_id, key, value) VALUES (?1, ?2, ?3)",
                        params![store.org_id, key, start.to_string()],
                    )?;
                    store.get_meta(&key)?.expect("inserted root history marker")
                }
            };
            if value == "complete" {
                return Ok(window);
            }
            cutoff = cutoff.min(value.parse().map_err(|_| CursorStoreError::CorruptMeta {
                key: "source_history_v1",
                value,
            })?);
        }
        self.roots.push(key);
        Ok(ImportWindow::from_cutoff_ms(cutoff))
    }

    pub(super) fn finish(self, store: &CursorStore) -> Result<(), CursorStoreError> {
        for key in self.roots {
            if matches!(self.mode, Mode::FirstPass) {
                // An overlapping incremental pass may already have pinned a wider cutoff.
                store.conn.execute(
                    "INSERT OR IGNORE INTO cursor_meta (org_id, key, value) VALUES (?1, ?2, 'complete')",
                    params![store.org_id, key],
                )?;
            } else {
                store.set_meta(&key, "complete")?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incomplete_root_survives_a_narrow_pass_and_is_scoped_to_its_organization() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("cursor.sqlite");
        let store = CursorStore::open(&db, "first").unwrap();
        let other = CursorStore::open(&db, "second").unwrap();
        let root = dir.path().join("sessions");
        let window = ImportWindow::from_cutoff_ms(100);
        let scan = |store: &CursorStore, now| {
            let mut history = SourceHistory::new(window, false, true, now);
            let cutoff = history.window_for(store, AgentSource::Muse, &root).unwrap();
            (history, cutoff)
        };
        let (_, original) = scan(&store, 1000);
        assert_ne!(original, window);
        store.mark_complete_sync(2000, 100).unwrap();
        let (retry, resumed) = scan(&store, 3000);
        assert_eq!(resumed, original);
        store.mark_complete_sync_with_history(3000, retry).unwrap();
        assert_eq!(scan(&store, 4000).1, window);
        assert_eq!(
            scan(&other, 4000).1,
            ImportWindow::history(HistoryPreset::LastYear, 4000)
        );
    }
}
