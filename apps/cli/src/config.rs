// SPDX-License-Identifier: Apache-2.0
// Trace Flow Collector CLI: the `collector.toml` service configuration.

//! Which agent homes the Collector reads, and how often.
//!
//! Without a config file the per-user CLI reads the standard homes (plus `CLAUDE_CONFIG_DIR` and
//! `CODEX_HOME`). A config file replaces that with an explicit list of inputs, which a systemd
//! service needs because it does not inherit a login shell's environment, and which a host-wide
//! service needs to name other users' homes. Inputs may be globs, re-expanded on every cycle, so
//! homes created later are picked up without a restart.
//!
//! A config that does not parse, names an unknown key, or holds an invalid value is a
//! [`ConfigError`], which exits with `EX_CONFIG` so systemd stops restarting the service.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;
use std::{fmt, fs, io};

use collector_contracts::AgentSource;
use collector_embedder::config_file;
use collector_embedder::cycle;
use collector_embedder::keychain::CredentialStoreKind;
use collector_embedder::sources::{SourceHomes, T3Home, T3_ANTIGRAVITY_GLOB};
use collector_embedder::sync::{self, Window};
use serde::{Deserialize, Serialize};

/// A configuration or setup problem only a person can fix. Exits with status 78 (`EX_CONFIG`).
#[derive(Debug)]
pub struct ConfigError(pub String);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ConfigError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    #[serde(default = "default_interval_minutes")]
    pub interval_minutes: u64,
    /// History the first service pass imports: `24h`, `7d`, `30d`, or `1y`.
    #[serde(default = "default_first_backfill")]
    pub first_backfill: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_store: Option<CredentialStoreKind>,
    pub inputs: Vec<Input>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    /// The label status and logs show instead of the path.
    pub name: String,
    pub source: InputSource,
    /// The agent home: what `CLAUDE_CONFIG_DIR` or `CODEX_HOME` would name. Absolute or `~/`, and
    /// may contain glob patterns.
    pub path: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InputSource {
    Claude,
    Codex,
    Antigravity,
    Muse,
}

impl InputSource {
    pub fn label(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
            Self::Muse => "muse",
        }
    }

    pub fn agent_source(self) -> AgentSource {
        match self {
            Self::Claude => AgentSource::Claude,
            Self::Codex => AgentSource::Codex,
            Self::Antigravity => AgentSource::Antigravity,
            Self::Muse => AgentSource::Muse,
        }
    }
}

fn default_interval_minutes() -> u64 {
    cycle::DEFAULT_INTERVAL.as_secs() / 60
}

fn default_first_backfill() -> String {
    cycle::DEFAULT_FIRST_BACKFILL.to_string()
}

const HEADER: &str = "\
# Trace Flow Collector configuration, read by `trace-flow sync --watch` and the other commands.
#
# Each [[inputs]] entry is one agent home: the directory CLAUDE_CONFIG_DIR, CODEX_HOME,
# ANTIGRAVITY_APP_DATA_DIR, or MUSE_DATA_DIR would name. Paths are absolute or start with ~/, and
# may contain * globs. Globs are expanded again on every cycle, so homes created later are picked
# up without a restart. `name` is the label status and logs show instead of the path.
#
# Restart the service after editing: systemctl [--user] restart trace-flow.service
";

impl Config {
    pub fn parse(text: &str) -> Result<Self, ConfigError> {
        let config: Self = toml::from_str(text).map_err(|err| parse_error(text, &err))?;
        config.validate()?;
        Ok(config)
    }

    /// Read `path`, or `None` when it does not exist. The config decides which homes are uploaded,
    /// so only you or root may be able to change it or which file its path selects (see
    /// [`config_file::read`]).
    pub fn load(path: &Path) -> anyhow::Result<Option<Self>> {
        // A config it may not trust or read needs a person, like one that does not parse.
        let text = config_file::read(path).map_err(|err| ConfigError(format!("{err:#}")))?;
        let Some(text) = text else {
            return Ok(None);
        };
        Self::parse(&text)
            .map(Some)
            .map_err(|err| ConfigError(format!("{}: {err}", path.display())).into())
    }

    pub fn render(&self) -> anyhow::Result<String> {
        Ok(format!("{HEADER}\n{}", toml::to_string(self)?))
    }

    /// The per-user starting point: the homes this shell resolves today, written down so the service
    /// keeps reading them without this shell's environment.
    pub fn for_user(home: &Path, homes: &SourceHomes) -> Self {
        let mut inputs = Vec::new();
        for (source, dirs) in [
            (InputSource::Claude, &homes.claude_config_dirs),
            (InputSource::Codex, &homes.codex_homes),
            (InputSource::Antigravity, &homes.antigravity_homes),
            (InputSource::Muse, &homes.muse_homes),
        ] {
            for (index, dir) in dirs.iter().enumerate() {
                let label = source.label();
                inputs.push(Input {
                    name: if index == 0 {
                        label.to_string()
                    } else {
                        format!("{label}-{}", index + 1)
                    },
                    source,
                    path: collapse_home(home, dir),
                });
            }
        }
        if !homes.t3_homes.is_empty() {
            inputs.push(Input {
                name: "antigravity-t3".to_string(),
                source: InputSource::Antigravity,
                path: format!("~/{T3_ANTIGRAVITY_GLOB}"),
            });
        }
        Self::with_inputs(inputs)
    }

    /// The host-wide starting point: every local user's standard homes.
    pub fn for_host() -> Self {
        Self::with_inputs(vec![
            Input {
                name: "claude".to_string(),
                source: InputSource::Claude,
                path: "/home/*/.claude".to_string(),
            },
            Input {
                name: "codex".to_string(),
                source: InputSource::Codex,
                path: "/home/*/.codex".to_string(),
            },
            Input {
                name: "antigravity".to_string(),
                source: InputSource::Antigravity,
                path: "/home/*/.gemini/antigravity*".to_string(),
            },
            Input {
                name: "muse".to_string(),
                source: InputSource::Muse,
                path: "/home/*/.muse/share/muse".to_string(),
            },
            Input {
                name: "muse-local".to_string(),
                source: InputSource::Muse,
                path: "/home/*/.local/share/muse".to_string(),
            },
        ])
    }

    fn with_inputs(inputs: Vec<Input>) -> Self {
        Self {
            interval_minutes: default_interval_minutes(),
            first_backfill: default_first_backfill(),
            credential_store: None,
            inputs,
        }
    }

    pub fn interval(&self) -> Duration {
        Duration::from_secs(self.interval_minutes * 60)
    }

    pub fn first_backfill(&self) -> Window {
        sync::window_from_since(&self.first_backfill)
            .expect("first_backfill is checked when the config is parsed")
    }

    /// Every input's current homes, merged into the shape the sync loop reads. Fails when a glob
    /// cannot list a directory it must search: syncing without those homes would let the pass
    /// complete and advance the watermark past transcripts it never saw.
    pub fn source_homes(&self, home: &Path) -> anyhow::Result<SourceHomes> {
        let mut merged = SourceHomes::default();
        for input in &self.inputs {
            merged.merge(&input.source_homes(home)?);
        }
        Ok(merged)
    }

    fn validate(&self) -> Result<(), ConfigError> {
        if self.interval_minutes == 0 {
            return Err(ConfigError(
                "interval_minutes must be at least 1".to_string(),
            ));
        }
        sync::window_from_since(&self.first_backfill).map_err(|_| {
            ConfigError("first_backfill must be one of 24h, 7d, 30d, 1y".to_string())
        })?;
        if self.inputs.is_empty() {
            return Err(ConfigError(
                "at least one [[inputs]] entry is required".to_string(),
            ));
        }
        let mut names = HashSet::new();
        for input in &self.inputs {
            if input.name.trim().is_empty() {
                return Err(ConfigError(
                    "every input needs a non-empty name".to_string(),
                ));
            }
            if !names.insert(input.name.as_str()) {
                return Err(ConfigError(format!(
                    "input name {:?} is used twice",
                    input.name
                )));
            }
            if !(input.path.starts_with('/') || input.path.starts_with("~/")) {
                return Err(ConfigError(format!(
                    "input {:?}: path must be absolute or start with ~/",
                    input.name
                )));
            }
            glob::Pattern::new(&input.path).map_err(|err| {
                ConfigError(format!("input {:?}: invalid glob: {err}", input.name))
            })?;
            if input.path.contains("**") {
                return Err(ConfigError(format!(
                    "input {:?}: ** is not supported; use * once per directory level",
                    input.name
                )));
            }
        }
        Ok(())
    }
}

impl Input {
    /// The agent homes this input names right now. A literal path is kept even before it exists, so
    /// it starts syncing as soon as the agent creates it; the transcript walk reports one that
    /// exists but cannot be read as incomplete.
    ///
    /// A glob lists only the directories it currently matches. It expands one component at a time
    /// so it can tell a path that is not there, which matches nothing, from one it may not read,
    /// which is an error for every component including literal ones after a wildcard: skipping
    /// `/home/alice/.claude` because `/home/alice` is unreadable would let the pass complete without
    /// it. (The `glob` crate reports only directories it fails to list and treats the rest as
    /// missing.)
    pub fn source_homes(&self, home: &Path) -> anyhow::Result<SourceHomes> {
        let path = match self.path.strip_prefix("~/") {
            Some(rest) => home.join(rest),
            None => PathBuf::from(&self.path),
        };
        if self.source == InputSource::Antigravity && path.ends_with(T3_ANTIGRAVITY_GLOB) {
            let mut base = path;
            for _ in Path::new(T3_ANTIGRAVITY_GLOB).components() {
                base.pop();
            }
            // Expand user wildcards here, then check individual profiles during
            // sync so one unreadable profile cannot abort the entire pass.
            let t3_homes = if base == home {
                vec![T3Home::Current(base)]
            } else {
                self.candidates(&base)?
                    .into_iter()
                    .map(T3Home::Matched)
                    .collect()
            };
            return Ok(SourceHomes {
                t3_homes,
                ..Default::default()
            });
        }
        let homes = self.expand(path)?;
        let mut source_homes = SourceHomes::default();
        match self.source {
            InputSource::Claude => source_homes.claude_config_dirs = homes,
            InputSource::Codex => source_homes.codex_homes = homes,
            InputSource::Antigravity => source_homes.antigravity_homes = homes,
            InputSource::Muse => source_homes.muse_homes = homes,
        }
        Ok(source_homes)
    }

    fn expand(&self, path: PathBuf) -> anyhow::Result<Vec<PathBuf>> {
        if !is_glob(&path.to_string_lossy()) {
            return Ok(vec![path]);
        }
        let mut homes = Vec::new();
        for candidate in self.candidates(&path)? {
            match fs::metadata(&candidate) {
                Ok(meta) if meta.is_dir() => homes.push(candidate),
                Ok(_) => {}
                Err(err) if is_absent(&err) => {}
                Err(err) => return Err(self.search_error(&candidate, err)),
            }
        }
        Ok(homes)
    }

    // T3 user matches need a no-follow directory check, so leave the final
    // metadata lookup to the caller.
    fn candidates(&self, path: &Path) -> anyhow::Result<Vec<PathBuf>> {
        let mut candidates = vec![PathBuf::new()];
        for component in path.components() {
            let text = component.as_os_str().to_string_lossy();
            if !is_glob(&text) {
                for candidate in &mut candidates {
                    candidate.push(component);
                }
                continue;
            }
            let pattern = glob::Pattern::new(&text)?;
            let mut matched = Vec::new();
            for dir in &candidates {
                let entries = match fs::read_dir(dir) {
                    Ok(entries) => entries,
                    Err(err) if is_absent(&err) => continue,
                    Err(err) => return Err(self.search_error(dir, err)),
                };
                for entry in entries {
                    let entry = entry.map_err(|err| self.search_error(dir, err))?;
                    if pattern.matches(&entry.file_name().to_string_lossy()) {
                        matched.push(entry.path());
                    }
                }
            }
            candidates = matched;
        }
        candidates.sort();
        Ok(candidates)
    }

    fn search_error(&self, path: &Path, err: io::Error) -> anyhow::Error {
        anyhow::anyhow!(
            "input {:?}: cannot search {}: {err}",
            self.name,
            path.display()
        )
    }
}

/// Where the text fails to parse, but not the parser's message: that quotes the input, and a file
/// that does not parse may not be a config at all. Validation errors come only after the text has
/// parsed as a config, so those may name its values.
fn parse_error(text: &str, err: &toml::de::Error) -> ConfigError {
    const FORMAT: &str = "see apps/cli/README.md for the format";
    let Some(span) = err.span() else {
        return ConfigError(format!(
            "not a valid collector.toml (bad TOML, or a missing or unknown key); {FORMAT}"
        ));
    };
    let before = text.get(..span.start).unwrap_or(text);
    let line = before.matches('\n').count() + 1;
    let column = before
        .rsplit('\n')
        .next()
        .map_or(0, |last| last.chars().count())
        + 1;
    ConfigError(format!(
        "not a valid collector.toml at line {line}, column {column} (bad TOML, or an unknown key or \
         invalid value); {FORMAT}"
    ))
}

fn is_glob(text: &str) -> bool {
    text.contains(['*', '?', '['])
}

/// Nothing is there: the path, or a directory on the way to it, does not exist or is a file.
fn is_absent(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
    )
}

fn collapse_home(home: &Path, dir: &Path) -> String {
    match dir.strip_prefix(home) {
        Ok(rest) if rest.as_os_str().is_empty() => "~".to_string(),
        Ok(rest) => format!("~/{}", rest.display()),
        Err(_) => dir.display().to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINIMAL: &str = r#"
        [[inputs]]
        name = "claude"
        source = "claude"
        path = "~/.claude"
    "#;

    #[test]
    fn minimal_config_takes_the_desktop_defaults() {
        let config = Config::parse(MINIMAL).unwrap();
        assert_eq!(config.interval(), cycle::DEFAULT_INTERVAL);
        assert!(matches!(config.first_backfill(), Window::History(_)));
        assert_eq!(config.credential_store, None);
    }

    #[test]
    fn invalid_configs_name_the_problem() {
        let cases = [
            ("interval_minutes = 0\n", "interval_minutes"),
            ("first_backfill = \"2w\"\n", "first_backfill"),
            ("credential_store = \"vault\"\n", "line 1, column"),
            ("colour = \"blue\"\n", "line 1, column 1"),
        ];
        for (prefix, expected) in cases {
            let err = Config::parse(&format!("{prefix}{MINIMAL}"))
                .unwrap_err()
                .to_string();
            assert!(err.contains(expected), "{prefix}: {err}");
        }

        let relative = MINIMAL.replace("~/.claude", ".claude");
        assert!(Config::parse(&relative).unwrap_err().0.contains("absolute"));
        let unknown_source = MINIMAL.replace("source = \"claude\"", "source = \"cursor\"");
        assert!(Config::parse(&unknown_source).is_err());
        let duplicate = format!("{MINIMAL}{MINIMAL}");
        assert!(Config::parse(&duplicate).unwrap_err().0.contains("twice"));
        assert!(Config::parse("interval_minutes = 5\ninputs = []\n").is_err());
    }

    #[test]
    fn parse_errors_never_quote_the_file() {
        // What a config path pointed at a credential or other private file could contain.
        for text in [
            "tfc_marker_value\n",
            "tfc_marker_key = 1\n",
            "interval_minutes = \"tfc_marker_value\"\n",
        ] {
            let err = Config::parse(text).unwrap_err().to_string();
            assert!(!err.contains("tfc_marker"), "{err}");
            assert!(err.contains("line 1"), "{err}");
        }
    }

    #[test]
    fn globs_expand_to_existing_directories_on_every_call() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("alice/.claude")).unwrap();
        std::fs::write(root.path().join("not-a-home"), b"").unwrap();
        let input = Input {
            name: "users".to_string(),
            source: InputSource::Claude,
            path: format!("{}/*/.claude", root.path().display()),
        };
        assert_eq!(
            input
                .source_homes(Path::new("/unused"))
                .unwrap()
                .claude_config_dirs,
            vec![root.path().join("alice/.claude")]
        );

        std::fs::create_dir_all(root.path().join("bob/.claude")).unwrap();
        assert_eq!(
            input
                .source_homes(Path::new("/unused"))
                .unwrap()
                .claude_config_dirs
                .len(),
            2
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_glob_that_cannot_search_a_directory_is_an_error_not_zero_homes() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let locked = root.path().join("locked");
        std::fs::create_dir_all(locked.join("alice/.claude")).unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
        let config = Config::parse(&format!(
            "[[inputs]]\nname = \"users\"\nsource = \"claude\"\npath = \"{}/*/.claude\"\n",
            locked.display()
        ))
        .unwrap();

        let result = config.source_homes(Path::new("/unused"));
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o700)).unwrap();
        let err = result.unwrap_err().to_string();
        assert!(err.contains("cannot search"), "{err}");
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_home_behind_a_glob_is_an_error_not_a_missing_one() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("alice/.claude")).unwrap();
        std::fs::create_dir_all(root.path().join("bob")).unwrap();
        let input = Input {
            name: "users".to_string(),
            source: InputSource::Claude,
            path: format!("{}/*/.claude", root.path().display()),
        };
        assert_eq!(
            input
                .source_homes(Path::new("/unused"))
                .unwrap()
                .claude_config_dirs,
            vec![root.path().join("alice/.claude")],
            "bob has no .claude yet"
        );

        let alice = root.path().join("alice");
        std::fs::set_permissions(&alice, std::fs::Permissions::from_mode(0o000)).unwrap();
        let result = input.source_homes(Path::new("/unused"));
        std::fs::set_permissions(&alice, std::fs::Permissions::from_mode(0o700)).unwrap();
        let err = result.unwrap_err().to_string();
        assert!(err.contains("cannot search"), "{err}");
        assert!(err.contains("alice"), "{err}");
    }

    #[test]
    fn recursive_globs_are_rejected() {
        let recursive = MINIMAL.replace("~/.claude", "/srv/**/.claude");
        assert!(Config::parse(&recursive).unwrap_err().0.contains("**"));
    }

    #[test]
    fn literal_and_home_relative_paths_are_kept_before_they_exist() {
        let input = Input {
            name: "codex".to_string(),
            source: InputSource::Codex,
            path: "~/agents/codex".to_string(),
        };
        let homes = input.source_homes(Path::new("/home/u")).unwrap();
        assert_eq!(
            homes.codex_homes,
            vec![PathBuf::from("/home/u/agents/codex")]
        );
        assert!(homes.claude_config_dirs.is_empty());
    }

    #[test]
    fn only_the_generated_user_config_adds_live_t3_profiles() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("alice");
        fs::create_dir(&home).unwrap();
        let user = Config::for_user(&home, &SourceHomes::standard(&home));
        let config = Config::parse(&user.render().unwrap()).unwrap();
        let profile = home.join(".t3/userdata/providers/antigravity/work/antigravity-acp");
        let includes_profile = |config: &Config| {
            config
                .source_homes(&home)
                .unwrap()
                .roots(AgentSource::Antigravity)
                .contains(&profile.join("brain"))
        };
        assert!(!includes_profile(&config));
        fs::create_dir_all(profile.join("brain")).unwrap();
        assert!(includes_profile(&config));
        assert!(!includes_profile(&Config::parse(MINIMAL).unwrap()));
        assert!(Config::for_host()
            .inputs
            .iter()
            .all(|input| !input.path.contains(".t3")));
    }

    #[cfg(unix)]
    #[test]
    fn t3_globs_scan_readable_siblings_and_trust_only_the_current_home_link() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("alice");
        let alias = dir.path().join("alias");
        let profiles = home.join(".t3/userdata/providers/antigravity");
        let visible = profiles.join("visible/antigravity-acp/brain");
        let locked = profiles.join("locked");
        fs::create_dir_all(&visible).unwrap();
        fs::create_dir_all(locked.join("antigravity-acp/brain")).unwrap();
        symlink(&home, &alias).unwrap();
        symlink("loop", dir.path().join("loop")).unwrap();
        let user = Config::for_user(&alias, &SourceHomes::standard(&alias));
        let defaults = SourceHomes::standard(&alias);
        assert!(defaults
            .roots(AgentSource::Antigravity)
            .contains(&visible.canonicalize().unwrap()));
        let system = Config::with_inputs(vec![Input {
            name: "system-t3".into(),
            source: InputSource::Antigravity,
            path: format!("{}/*/{T3_ANTIGRAVITY_GLOB}", dir.path().display()),
        }]);
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let configured = system.source_homes(&alias).unwrap();
        let (partial, errors) = configured.scan_roots(AgentSource::Antigravity);
        let (user_roots, user_errors) = user
            .source_homes(&alias)
            .unwrap()
            .scan_roots(AgentSource::Antigravity);
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(partial, vec![visible.clone()]);
        assert_eq!(
            errors, 1,
            "skip the wildcard alias even when it is the current home"
        );
        assert_eq!(user_errors, 1);
        assert!(user_roots.contains(&visible.canonicalize().unwrap()));
        let (all, errors) = configured.scan_roots(AgentSource::Antigravity);
        assert_eq!((all.len(), errors), (2, 0));
    }

    #[test]
    fn user_template_round_trips_and_names_extra_homes() {
        let home = Path::new("/home/u");
        let homes = SourceHomes {
            claude_config_dirs: vec![home.join(".claude"), PathBuf::from("/srv/claude")],
            codex_homes: vec![home.join(".codex")],
            antigravity_homes: vec![home.join(".gemini/antigravity-acp")],
            muse_homes: vec![home.join(".muse/share/muse")],
            t3_homes: Vec::new(),
        };
        let config = Config::for_user(home, &homes);
        let names: Vec<_> = config.inputs.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(
            names,
            ["claude", "claude-2", "codex", "antigravity", "muse"]
        );
        assert_eq!(config.inputs[0].path, "~/.claude");
        assert_eq!(config.inputs[1].path, "/srv/claude");
        assert_eq!(config.source_homes(home).unwrap(), homes);

        let rendered = config.render().unwrap();
        assert!(rendered.starts_with("# Trace Flow Collector configuration"));
        assert_eq!(Config::parse(&rendered).unwrap(), config);
        assert_eq!(
            Config::parse(&Config::for_host().render().unwrap()).unwrap(),
            Config::for_host()
        );
    }
}
