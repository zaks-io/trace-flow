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

pub fn t3_antigravity_homes(home: &Path) -> io::Result<Vec<PathBuf>> {
    if !directory(home)? {
        return Ok(Vec::new());
    }
    let mut providers = home.to_path_buf();
    for component in [".t3", "userdata", "providers", "antigravity"] {
        providers.push(component);
        if !directory(&providers)? {
            return Ok(Vec::new());
        }
    }
    let mut homes = Vec::new();
    for entry in providers.read_dir()? {
        let profile = entry?.path();
        let app = profile.join("antigravity-acp");
        if directory(&profile)? && directory(&app)? && directory(&app.join("brain"))? {
            homes.push(app);
        }
    }
    homes.sort();
    Ok(homes)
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
        assert!(saved.t3_home.is_none());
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
