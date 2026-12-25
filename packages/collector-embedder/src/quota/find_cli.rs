// SPDX-License-Identifier: Apache-2.0

//! Finds a provider CLI. A desktop app launched from Finder or a login item gets a bare `PATH` that
//! omits every place these CLIs install to, so the usual directories are searched after it.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// The first `name` on `path`, then in the usual install directories under `home`, then at one of
/// `bundled`, the copies that ship inside other apps.
pub(super) fn find_cli(
    name: &str,
    path: Option<&OsString>,
    home: &Path,
    bundled: &[&str],
) -> Option<PathBuf> {
    let on_path = path.map(|path| std::env::split_paths(path).collect::<Vec<_>>());
    on_path
        .unwrap_or_default()
        .into_iter()
        .filter(|dir| dir.is_absolute())
        .chain(usual_dirs(home))
        .flat_map(|dir| file_names(name).map(move |file| dir.join(file)))
        .chain(bundled.iter().map(PathBuf::from))
        .find(|candidate| is_executable(candidate))
}

/// `path` with the CLI's own directory first, so an npm-installed CLI finds the `node` beside it.
pub(super) fn path_for(cli: &Path, path: Option<&OsString>) -> OsString {
    let dirs = cli.parent().map(Path::to_path_buf).into_iter();
    let rest = path.map(|path| std::env::split_paths(path).collect::<Vec<_>>());
    // Only a directory holding the separator fails to join, and then the CLI needs no help.
    std::env::join_paths(dirs.chain(rest.unwrap_or_default()))
        .unwrap_or_else(|_| path.cloned().unwrap_or_default())
}

#[cfg(unix)]
fn usual_dirs(home: &Path) -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".local/bin"),
        home.join(".bun/bin"),
        home.join(".volta/bin"),
    ];
    dirs.extend(nvm_dirs(&home.join(".nvm/versions/node")));
    dirs
}

/// npm's global directory is on every Windows user's `PATH`, which desktop apps inherit.
#[cfg(not(unix))]
fn usual_dirs(_home: &Path) -> Vec<PathBuf> {
    Vec::new()
}

/// nvm keeps one global directory per Node version. The newest comes first.
#[cfg(unix)]
fn nvm_dirs(versions: &Path) -> Vec<PathBuf> {
    let mut found: Vec<(Vec<u32>, PathBuf)> = std::fs::read_dir(versions)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let version: Result<_, _> =
                name.strip_prefix('v')?.split('.').map(str::parse).collect();
            Some((version.ok()?, entry.path().join("bin")))
        })
        .collect();
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found.into_iter().map(|(_, dir)| dir).collect()
}

#[cfg(unix)]
fn file_names(name: &str) -> impl Iterator<Item = String> {
    std::iter::once(name.to_string())
}

#[cfg(not(unix))]
fn file_names(name: &str) -> impl Iterator<Item = String> {
    [format!("{name}.exe"), format!("{name}.cmd")].into_iter()
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn is_executable(path: &Path) -> bool {
    path.is_file()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn install(path: &Path, mode: u32) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    fn prefers_path_then_the_newest_nvm_version_then_a_bundled_copy() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let bundled = dir.path().join("App/tf-test-cli");
        let bundled_list = [bundled.to_str().unwrap()];
        let on_path = dir.path().join("bin/tf-test-cli");
        let path = OsString::from(on_path.parent().unwrap());
        let find = || find_cli("tf-test-cli", Some(&path), &home, &bundled_list);

        assert_eq!(find(), None);
        install(&bundled, 0o755);
        assert_eq!(find(), Some(bundled.clone()));

        let nvm =
            |version: &str| home.join(format!(".nvm/versions/node/{version}/bin/tf-test-cli"));
        install(&nvm("v9.9.0"), 0o755);
        install(&nvm("v24.2.0"), 0o755);
        assert_eq!(find(), Some(nvm("v24.2.0")));

        install(&on_path, 0o644);
        assert_eq!(
            find(),
            Some(nvm("v24.2.0")),
            "a file that cannot run is skipped"
        );
        install(&on_path, 0o755);
        assert_eq!(find(), Some(on_path.clone()));
    }

    #[test]
    fn puts_the_cli_directory_first_on_its_path() {
        let path = OsString::from("/usr/bin:/bin");
        assert_eq!(
            path_for(Path::new("/opt/tool/bin/codex"), Some(&path)),
            OsString::from("/opt/tool/bin:/usr/bin:/bin")
        );
    }
}
