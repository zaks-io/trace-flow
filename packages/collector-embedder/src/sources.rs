// SPDX-License-Identifier: Apache-2.0
// Trace Flow Collector CLI: detected transcript sources.

//! Transcript roots configured for each supported agent.

use std::collections::HashSet;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use collector_contracts::AgentSource;
use serde::{Deserialize, Serialize};

#[path = "t3_profiles.rs"]
mod t3_profiles;
pub use t3_profiles::{t3_antigravity_homes, T3_ANTIGRAVITY_GLOB};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Support {
    Ready,
}

#[derive(Debug, Clone)]
pub struct DetectedSource {
    pub source: AgentSource,
    pub support: Support,
    pub file_count: usize,
}

impl DetectedSource {
    pub fn display_root(&self) -> &'static str {
        match self.source {
            AgentSource::Claude => "Claude projects",
            AgentSource::Codex => "Codex sessions",
            AgentSource::Cursor => "(Cursor state store)",
            AgentSource::Antigravity => "Antigravity conversations",
            AgentSource::Muse => "Muse sessions",
        }
    }
}

/// Persisted agent homes. Desktop applications often do not inherit a login shell's environment,
/// so resolving these variables on every launch is not enough.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct SourceHomes {
    pub claude_config_dirs: Vec<PathBuf>,
    pub codex_homes: Vec<PathBuf>,
    pub antigravity_homes: Vec<PathBuf>,
    pub muse_homes: Vec<PathBuf>,
    /// Re-evaluate profiles on every pass. Never turn an observed profile into a trusted,
    /// persisted home. Explicit input lists start with no automatic discovery.
    #[serde(skip)]
    pub t3_home: Option<PathBuf>,
}

impl SourceHomes {
    pub fn standard(home: &Path) -> Self {
        let gemini = home.join(".gemini");
        let mut muse_homes = vec![
            home.join(".muse").join("share").join("muse"),
            home.join(".local").join("share").join("muse"),
        ];
        if cfg!(target_os = "macos") {
            muse_homes.push(
                home.join("Library")
                    .join("Application Support")
                    .join("muse"),
            );
        }
        Self {
            claude_config_dirs: vec![home.join(".claude")],
            codex_homes: vec![home.join(".codex")],
            antigravity_homes: vec![
                gemini.join("antigravity"),
                gemini.join("antigravity-cli"),
                gemini.join("antigravity-acp"),
            ],
            muse_homes,
            t3_home: Some(home.to_owned()),
        }
    }

    pub fn resolve(home: &Path) -> Self {
        Self::resolve_with(home, |name| std::env::var_os(name))
    }

    fn resolve_with(home: &Path, mut env: impl FnMut(&str) -> Option<OsString>) -> Self {
        let mut homes = Self::standard(home);
        if let Some(path) = env("CLAUDE_CONFIG_DIR").filter(|path| !path.is_empty()) {
            homes.claude_config_dirs.push(PathBuf::from(path));
        }
        if let Some(path) = env("CODEX_HOME").filter(|path| !path.is_empty()) {
            homes.codex_homes.push(PathBuf::from(path));
        }
        if let Some(path) = env("ANTIGRAVITY_APP_DATA_DIR").filter(|path| !path.is_empty()) {
            homes.antigravity_homes.push(PathBuf::from(path));
        }
        if let Some(path) = env("GEMINI_HOME").filter(|path| !path.is_empty()) {
            let base = PathBuf::from(path);
            homes.antigravity_homes.push(base.join("antigravity"));
            homes.antigravity_homes.push(base.join("antigravity-cli"));
            homes.antigravity_homes.push(base.join("antigravity-acp"));
        }
        if let Some(path) = env("MUSE_DATA_DIR").filter(|path| !path.is_empty()) {
            homes.muse_homes.push(PathBuf::from(path));
        }
        if let Some(path) = env("MUSE_HOME").filter(|path| !path.is_empty()) {
            let base = PathBuf::from(path);
            homes.muse_homes.push(base.join("share").join("muse"));
            homes.muse_homes.push(base);
        }
        if let Some(path) = env("XDG_DATA_HOME").filter(|path| !path.is_empty()) {
            homes.muse_homes.push(PathBuf::from(path).join("muse"));
        }
        homes.normalize();
        homes
    }

    /// Merge newly observed process configuration into the persisted set without dropping roots
    /// learned by an earlier shell-launched process.
    pub fn merge(&mut self, other: &Self) {
        self.claude_config_dirs
            .extend(other.claude_config_dirs.iter().cloned());
        self.codex_homes.extend(other.codex_homes.iter().cloned());
        self.antigravity_homes
            .extend(other.antigravity_homes.iter().cloned());
        self.muse_homes.extend(other.muse_homes.iter().cloned());
        if let Some(home) = &other.t3_home {
            self.t3_home = Some(home.clone());
        }
        self.normalize();
    }

    pub fn roots(&self, source: AgentSource) -> Vec<PathBuf> {
        self.scan_roots(source).0
    }

    pub(crate) fn scan_roots(&self, source: AgentSource) -> (Vec<PathBuf>, usize) {
        let mut errors = 0;
        let roots = match source {
            AgentSource::Claude => self
                .claude_config_dirs
                .iter()
                .map(|dir| dir.join("projects"))
                .collect(),
            AgentSource::Codex => self
                .codex_homes
                .iter()
                .flat_map(|dir| [dir.join("sessions"), dir.join("archived_sessions")])
                .collect(),
            AgentSource::Cursor => Vec::new(),
            AgentSource::Antigravity => {
                let mut homes = self.antigravity_homes.clone();
                if let Some(home) = &self.t3_home {
                    match t3_antigravity_homes(home) {
                        Ok(profiles) => homes.extend(profiles),
                        Err(_) => errors += 1,
                    }
                }
                let mut seen = HashSet::new();
                homes
                    .into_iter()
                    .map(|dir| dir.join("brain"))
                    .filter(|root| {
                        seen.insert(root.canonicalize().unwrap_or_else(|_| root.clone()))
                    })
                    .collect()
            }
            AgentSource::Muse => self
                .muse_homes
                .iter()
                .map(|dir| dir.join("sessions"))
                .collect(),
        };
        (roots, errors)
    }

    fn normalize(&mut self) {
        dedupe_paths(&mut self.claude_config_dirs);
        dedupe_paths(&mut self.codex_homes);
        dedupe_paths(&mut self.antigravity_homes);
        dedupe_paths(&mut self.muse_homes);
    }
}

fn dedupe_paths(paths: &mut Vec<PathBuf>) {
    let mut seen = HashSet::new();
    paths.retain(|path| seen.insert(path.clone()));
}

pub fn source_roots(home: &Path, source: AgentSource) -> Vec<PathBuf> {
    SourceHomes::standard(home).roots(source)
}

pub fn cursor_db_path(home: &Path) -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        Some(
            home.join("Library")
                .join("Application Support")
                .join("Cursor")
                .join("User")
                .join("globalStorage")
                .join("state.vscdb"),
        )
    } else {
        None
    }
}

pub fn ingestable_sources() -> [AgentSource; 5] {
    [
        AgentSource::Claude,
        AgentSource::Codex,
        AgentSource::Cursor,
        AgentSource::Antigravity,
        AgentSource::Muse,
    ]
}

pub fn detect_with<F, G>(
    homes: &SourceHomes,
    home: &Path,
    mut count: F,
    mut db_exists: G,
) -> Vec<DetectedSource>
where
    F: FnMut(AgentSource, &Path) -> usize,
    G: FnMut(&Path) -> bool,
{
    ingestable_sources()
        .into_iter()
        .map(|source| {
            let file_count = if source == AgentSource::Cursor {
                cursor_db_path(home)
                    .map(|db| usize::from(db_exists(&db)))
                    .unwrap_or(0)
            } else {
                homes
                    .roots(source)
                    .iter()
                    .map(|root| count(source, root))
                    .sum()
            };
            DetectedSource {
                source,
                support: Support::Ready,
                file_count,
            }
        })
        .collect()
}

pub fn detect(home: &Path) -> Vec<DetectedSource> {
    let homes = SourceHomes::resolve(home);
    detect_configured(&homes, home)
}

pub fn detect_configured(homes: &SourceHomes, home: &Path) -> Vec<DetectedSource> {
    detect_with(
        homes,
        home,
        |source, root| {
            collector_sync::walk_transcripts_for(root, source)
                .files
                .len()
        },
        |db| db.exists(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn configured_homes_are_added_to_defaults_and_deduplicated() {
        let homes = SourceHomes::resolve_with(Path::new("/home/u"), |name| match name {
            "CLAUDE_CONFIG_DIR" => Some(OsString::from("/agents/claude")),
            "CODEX_HOME" => Some(OsString::from("/agents/codex")),
            "ANTIGRAVITY_APP_DATA_DIR" => Some(OsString::from("/agents/antigravity")),
            "MUSE_DATA_DIR" => Some(OsString::from("/agents/muse")),
            _ => None,
        });
        assert_eq!(
            homes.roots(AgentSource::Claude),
            vec![
                PathBuf::from("/home/u/.claude/projects"),
                PathBuf::from("/agents/claude/projects"),
            ]
        );
        assert_eq!(homes.roots(AgentSource::Codex).len(), 4);
        assert!(homes
            .roots(AgentSource::Antigravity)
            .contains(&PathBuf::from("/agents/antigravity/brain")));
        assert!(homes
            .roots(AgentSource::Antigravity)
            .contains(&PathBuf::from("/home/u/.gemini/antigravity-acp/brain")));
        assert!(homes
            .roots(AgentSource::Muse)
            .contains(&PathBuf::from("/agents/muse/sessions")));
        assert!(homes
            .roots(AgentSource::Muse)
            .contains(&PathBuf::from("/home/u/.muse/share/muse/sessions")));

        let mut persisted = SourceHomes::resolve_with(Path::new("/home/u"), |_| None);
        persisted.merge(&homes);
        persisted.merge(&homes);
        assert_eq!(persisted.claude_config_dirs.len(), 2);
        assert_eq!(persisted.codex_homes.len(), 2);
        assert_eq!(persisted.antigravity_homes.len(), 4);
        assert!(persisted
            .muse_homes
            .contains(&PathBuf::from("/agents/muse")));
    }

    #[test]
    fn detect_counts_every_configured_root() {
        let homes = SourceHomes {
            claude_config_dirs: vec![PathBuf::from("/one"), PathBuf::from("/two")],
            codex_homes: Vec::new(),
            antigravity_homes: vec![PathBuf::from("/agy")],
            muse_homes: vec![PathBuf::from("/muse")],
            t3_home: None,
        };
        let detected = detect_with(&homes, Path::new("/home/u"), |_, _| 2, |_| false);
        let claude = detected
            .iter()
            .find(|source| source.source == AgentSource::Claude)
            .unwrap();
        assert_eq!(claude.file_count, 4);
        let agy = detected
            .iter()
            .find(|source| source.source == AgentSource::Antigravity)
            .unwrap();
        assert_eq!(agy.file_count, 2);
        let muse = detected
            .iter()
            .find(|source| source.source == AgentSource::Muse)
            .unwrap();
        assert_eq!(muse.file_count, 2);
    }
}
