// SPDX-License-Identifier: Apache-2.0
// Trace Flow Desktop: the user's persisted choices.

//! The user's sync choices, persisted across relaunches.
//!
//! The first-egress gate asks the user once whether the app may upload. Before this
//! file existed that answer lived only in process memory, so every relaunch (login autostart, an
//! update, a crash) silently reset the engine to paused and nothing synced until the user noticed the
//! tray. Now the answer is written here and a relaunch resumes where the user left it.
//!
//! Only non-secret choices live here. The Collector Credential stays in the keychain and the
//! connection in `collector-embedder`'s state dir.

use std::fs;
use std::io;
use std::marker::PhantomData;
use std::path::{Path, PathBuf};

use collector_embedder::sources::SourceHomes;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::error::Result;

const FILE_NAME: &str = "settings.json";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    /// Whether the user has authorized egress and not since paused.
    pub syncing: bool,
    /// Whether the one-time first-run history backfill has reached ingest.
    pub backfilled: bool,
    /// Agent homes observed from explicit configuration. GUI launches may not inherit these values.
    pub source_homes: SourceHomes,
}

/// The sync engine's choices.
pub type SettingsFile = JsonFile<Settings>;

impl SettingsFile {
    pub fn at(dir: &Path) -> Self {
        Self::named(dir, FILE_NAME)
    }
}

/// One JSON file of choices in the app config dir.
#[derive(Debug, Clone)]
pub struct JsonFile<T> {
    path: PathBuf,
    contents: PhantomData<T>,
}

impl<T: Default + Serialize + DeserializeOwned> JsonFile<T> {
    pub fn named(dir: &Path, name: &str) -> Self {
        Self {
            path: dir.join(name),
            contents: PhantomData,
        }
    }

    /// A missing file means the user has not chosen yet: the defaults. Any other failure is an
    /// error, so a corrupt file is surfaced rather than silently treated as the defaults.
    pub fn load(&self) -> Result<T> {
        match fs::read(&self.path) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(T::default()),
            Err(err) => Err(err.into()),
        }
    }

    /// Write via a sibling temp file and rename so a crash mid-write never leaves a half-written file
    /// that would fail `load` on the next launch.
    pub fn save(&self, settings: &T) -> Result<()> {
        let tmp = self.path.with_extension("json.tmp");
        fs::write(&tmp, serde_json::to_vec_pretty(settings)?)?;
        fs::rename(&tmp, &self.path)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_file_means_never_authorized() {
        let dir = tempfile::tempdir().unwrap();
        let file = SettingsFile::at(dir.path());
        assert_eq!(file.load().unwrap(), Settings::default());
        assert!(!Settings::default().syncing);
    }

    #[test]
    fn saved_settings_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let file = SettingsFile::at(dir.path());
        let settings = Settings {
            syncing: true,
            backfilled: true,
            source_homes: SourceHomes {
                claude_config_dirs: vec![PathBuf::from("/agents/claude")],
                codex_homes: vec![PathBuf::from("/agents/codex")],
                antigravity_homes: vec![PathBuf::from("/agents/antigravity")],
                muse_homes: vec![PathBuf::from("/agents/muse")],
                t3_homes: Vec::new(),
            },
        };
        file.save(&settings).unwrap();
        assert_eq!(file.load().unwrap(), settings);
        assert!(!dir.path().join("settings.json.tmp").exists());
    }

    #[test]
    fn a_corrupt_file_is_an_error_not_a_default() {
        let dir = tempfile::tempdir().unwrap();
        let file = SettingsFile::at(dir.path());
        fs::write(dir.path().join(FILE_NAME), b"{not json").unwrap();
        assert!(file.load().is_err());
    }
}
