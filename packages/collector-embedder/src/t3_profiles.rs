// SPDX-License-Identifier: Apache-2.0
//! T3 keeps a separate Antigravity data directory under each provider profile.

use std::io;
use std::path::{Path, PathBuf};

pub const T3_ANTIGRAVITY_GLOB: &str = ".t3/userdata/providers/antigravity/*/antigravity-acp";

/// Check each component before descending. WalkDir skips links below a transcript
/// root, but follows links in the path to that root by default.
fn directory(path: &Path) -> io::Result<bool> {
    match path.symlink_metadata() {
        Ok(meta) => {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
                if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                    return Ok(false);
                }
            }
            Ok(meta.is_dir())
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err),
    }
}

/// Only the current user's home may itself be a link. Never promote a path
/// matched by a wildcard to that trust level, even if it points to the same user.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum T3Home {
    Current(PathBuf),
    Matched(PathBuf),
}

impl T3Home {
    pub(super) fn collect(&self, homes: &mut Vec<PathBuf>) -> usize {
        self.scan(homes).unwrap_or(1)
    }

    fn scan(&self, homes: &mut Vec<PathBuf>) -> io::Result<usize> {
        let mut providers = match self {
            Self::Current(home) if home.is_symlink() => home.canonicalize()?,
            Self::Current(home) => home.clone(),
            Self::Matched(home) if directory(home)? => home.clone(),
            Self::Matched(_) => return Ok(0),
        };
        for component in [".t3", "userdata", "providers", "antigravity"] {
            providers.push(component);
            if !directory(&providers)? {
                return Ok(0);
            }
        }
        let mut errors = 0;
        let mut profiles = Vec::new();
        for entry in providers.read_dir()? {
            match entry.and_then(|e| profile_home(&e.path())) {
                Ok(Some(app)) => profiles.push(app),
                Ok(None) => {}
                Err(_) => errors += 1,
            }
        }
        profiles.sort();
        homes.extend(profiles);
        Ok(errors)
    }
}

fn profile_home(profile: &Path) -> io::Result<Option<PathBuf>> {
    let app = profile.join("antigravity-acp");
    if directory(profile)? && directory(&app)? && directory(&app.join("brain"))? {
        return Ok(Some(app));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use crate::sources::SourceHomes;
    use collector_contracts::AgentSource;
    use std::fs;

    #[test]
    fn merged_homes_keep_explicit_roots_and_never_persist_profiles() {
        let home = tempfile::tempdir().unwrap();
        let app = home
            .path()
            .join(".t3/userdata/providers/antigravity/one/antigravity-acp");
        let explicit = home.path().join("custom");
        let mut homes = SourceHomes {
            antigravity_homes: vec![explicit.clone(), app.clone()],
            ..Default::default()
        };
        homes.merge(&SourceHomes::standard(home.path()));
        fs::create_dir_all(app.join("brain")).unwrap();
        let second = home
            .path()
            .join(".t3/userdata/providers/antigravity/two/antigravity-acp");
        fs::create_dir_all(second.join("brain")).unwrap();
        let roots = homes.roots(AgentSource::Antigravity);
        assert!(roots.contains(&explicit.join("brain")));
        assert!(roots.contains(&second.join("brain")));
        assert_eq!(roots.iter().filter(|r| **r == app.join("brain")).count(), 1);
        let saved: SourceHomes =
            serde_json::from_str(&serde_json::to_string(&homes).unwrap()).unwrap();
        assert!(saved.t3_homes.is_empty());
        assert!(!saved.antigravity_homes.contains(&second));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_links_at_every_level_even_after_successful_discovery() {
        let home = tempfile::tempdir().unwrap();
        let homes = SourceHomes::standard(home.path());
        let app = home
            .path()
            .join(".t3/userdata/providers/antigravity/profile/antigravity-acp");
        let brain = app.join("brain");
        fs::create_dir_all(&brain).unwrap();
        let discovered = || homes.roots(AgentSource::Antigravity).contains(&brain);
        for path in brain.ancestors().take_while(|p| *p != home.path()) {
            assert!(discovered());
            let moved = home.path().join("target");
            fs::rename(path, &moved).unwrap();
            std::os::unix::fs::symlink(&moved, path).unwrap();
            assert!(!discovered(), "followed {}", path.display());
            fs::remove_file(path).unwrap();
            fs::rename(moved, path).unwrap();
        }
    }
}
