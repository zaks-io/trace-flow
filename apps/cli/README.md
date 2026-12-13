# Trace Flow Collector CLI (`trace-flow`)

The command-line collector reads local coding-agent stores, converts them into redacted typed facts,
and syncs those facts to Agent Ingest with a Collector Credential. It runs once per command or as a
long-lived Linux systemd service, per user or for the whole host.

Supported sources:

- Claude Code: `~/.claude/projects`
- Codex CLI: `~/.codex/sessions`
- Cursor on macOS: the global `state.vscdb` store, read in place and read-only
- Antigravity in `~/.gemini/antigravity*` and `~/.t3/userdata/providers/antigravity/*/antigravity-acp`
  (`brain/<conversation_id>/.system_generated/logs/transcript.jsonl`)
- Muse Code: `~/.muse/share/muse/sessions` and `~/.local/share/muse/sessions` (`session.jsonl`)

Raw transcripts do not leave the machine through the fact-ingest path.

## Install

Prebuilt binaries and a shell installer for macOS (Apple Silicon and Intel) and Linux (x86_64 and
ARM64, glibc 2.39+) are published on
[GitHub Releases](https://github.com/zaks-io/trace-flow/releases) (latest release:
`trace-flow-cli-v0.2.0`). The old `/install.sh` web route is not published; use the GitHub Release
asset or build from source. For a desktop menu-bar installer, see
[`apps/desktop/README.md`](../desktop/README.md).

```sh
curl --proto '=https' --tlsv1.2 -LsSf \
  https://github.com/zaks-io/trace-flow/releases/download/trace-flow-cli-v0.2.0/trace-flow-cli-installer.sh | sh
```

### Build from source

Build from source to pick up unreleased changes on `main` (including Antigravity and Muse Code
support). On Linux the build needs `pkg-config` and the D-Bus headers for the optional Secret
Service store (`sudo apt install pkg-config libdbus-1-dev` on Debian and Ubuntu).

```sh
cargo install --path apps/cli --locked   # installs `trace-flow` into ~/.cargo/bin
trace-flow sources list
```

The service runs the binary that installed it, so install one at a stable path rather than running
the service from `cargo run`. After upgrading the binary, run `service install` again to restart the
service on it.

## Commands

```text
trace-flow [--system] [--config <path>] login [--no-browser]
trace-flow [--system] [--config <path>] sources list
trace-flow [--system] [--config <path>] sync [--since 24h|7d|30d|1y] [--replay]
trace-flow [--system] [--config <path>] sync --watch
trace-flow [--system] [--config <path>] service install [--yes]
trace-flow [--system] [--config <path>] service uninstall
trace-flow [--system] [--config <path>] status
trace-flow [--system] [--config <path>] disconnect
```

- `login` opens the browser sign-in and stores the resulting Collector Credential in the credential
  store. `--no-browser` signs in from a browser on another machine (see below). The account needs an
  organization first; create or join one in the web app. Logging in to another organization deletes
  the previous one's local credential, warning if it cannot (the server does not revoke it), and a running service switches to the new login on its next cycle.
- `sources list` reports supported stores, or the configured inputs, and their counts without
  printing absolute home paths.
- `sync` parses, redacts, and uploads facts. Its default `24h` incremental window resumes from the
  last complete sync watermark so time spent offline is not silently skipped. `--watch` keeps
  syncing every few minutes until stopped. The service runs this command.
- Upgrading or discovering a new T3 profile keeps the usual sync window. To import older
  Antigravity and Muse sessions, run `trace-flow sync --since 1y`. This imports up to a year
  across all selected sources. See [ADR 0012](../../docs/adr/0012-agent-conversation-analytics.md).
- Codex compresses idle rollouts to `.jsonl.zst` about a week after their last write and keeps their
  modification time, so routine incremental passes do not reach them; `--since 30d` or `--since 1y` imports them.
  Codex also collapses some subagent and review rollouts as it compresses them, re-stamping every
  record to one time. Their turns no longer match the live rollout's, so `sync` skips them and
  reports the count rather than inflate facts already captured.
- `service install` shows the agent homes the service will read, asks, then writes the config (only
  if none exists) and the systemd unit and starts it. `service uninstall` stops and removes the unit.
- `status` prints connection, source, and service state without secrets.
- `disconnect` removes the local credential, cursors, and service state.

`--system` selects the host-wide layout described below. Without it, commands use the per-user
layout.

Production URLs are embedded as defaults:

```sh
trace-flow login
trace-flow sync --since 7d
```

Agent Conversation Analytics is still private-alpha software. A working binary and production
defaults do not establish that the complete normal-user production flow has passed every gate in the
[roadmap](../../docs/guides/agent-conversation-analytics/ROADMAP.md).

## Run as a Linux service

Two layouts, chosen per host:

|                      | Per-user (default)                          | Host-wide (`--system`, as root)              |
| -------------------- | ------------------------------------------- | -------------------------------------------- |
| Reads                | this user's agent homes                     | the homes listed in the config, for any user |
| Config               | `~/.config/trace-flow/collector.toml`       | `/etc/trace-flow/collector.toml`             |
| State and credential | `~/.config/trace-flow/`                     | `/var/lib/trace-flow/`                       |
| Unit                 | `~/.config/systemd/user/trace-flow.service` | `/etc/systemd/system/trace-flow.service`     |
| Logs                 | `journalctl --user -u trace-flow`           | `journalctl -u trace-flow`                   |

Per-user:

```sh
trace-flow login --no-browser   # or plain `login` when a browser runs on this machine
trace-flow service install
```

On a host without a desktop session, enable lingering once so the service keeps running while you
are logged out: `loginctl enable-linger "$USER"` (some hosts require an administrator for this).

Host-wide:

```sh
sudo install -m 0755 ~/.cargo/bin/trace-flow /usr/local/bin/trace-flow
sudo trace-flow --system login --no-browser
sudo trace-flow --system service install
```

The host-wide unit runs the binary as root, so `service install` refuses a binary that a non-root
user could replace, such as one in a home or build directory.

Claude writes transcripts `0600`, so the host-wide unit runs as root but keeps only
`CAP_DAC_READ_SEARCH` under systemd sandboxing: it can read the configured homes, but it can write only to
`/var/lib/trace-flow` and a private `/tmp`, a syscall filter applies, and it cannot regain privileges. It
marks repositories safe for its read-only git calls, since they belong to other users. The units
live in [`systemd/`](./systemd).

### Configuration

New per-user service configs include a T3 glob that checks for profiles on every cycle.
Existing configs stay authoritative. To include T3, add the following input and restart the
service. For host-wide collection, replace `~` with `/home/*`. The host-wide template omits T3.

```toml
[[inputs]]
name = "antigravity-t3"
source = "antigravity"
path = "~/.t3/userdata/providers/antigravity/*/antigravity-acp"
```

A config can also set the interval, first pass and credential store along with other inputs.

```toml
interval_minutes = 5        # optional, default 5
first_backfill = "7d"       # optional: 24h, 7d, 30d, or 1y for the first pass
# credential_store = "file" # optional, read by login: "file" (Linux default) or "keyring"

[[inputs]]
name = "claude"             # shown in status and logs instead of the path
source = "claude"           # claude, codex, antigravity, or muse
path = "~/.claude"          # the agent home, what CLAUDE_CONFIG_DIR would name

[[inputs]]
name = "agents-codex"
source = "codex"
path = "/srv/agents/*/.codex" # globs are expanded again every cycle
```

Without a config, one-shot per-user commands read standard agent homes (`~/.claude`, `~/.codex`,
`~/.gemini/antigravity*`, T3 Antigravity profiles, `~/.muse/share/muse`, `~/.local/share/muse`, plus Cursor
on macOS) and their environment overrides (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `ANTIGRAVITY_APP_DATA_DIR`,
`GEMINI_HOME`, `MUSE_DATA_DIR`, `MUSE_HOME`, `XDG_DATA_HOME`). `sync --watch` and host-wide mode
read only a config's inputs, and commands that read
inputs need a `--config` file to exist. `status` shows a config problem instead of failing, and
`service uninstall` and `disconnect` never read the config. An unknown key, an invalid value, a
missing config, or a missing login exits with status 78 (`EX_CONFIG`), and the units do not restart
on it; fix it and restart.

`*`, `?`, and `[...]` match within one directory level. Recursive `**` is unsupported.
Missing paths are skipped. A directory that cannot be listed during glob expansion fails
the cycle before uploads. The T3 glob above checks profiles during sync. If a profile is
unreadable, readable siblings and other sources still sync, and the watermark stays in place
for a retry. A per-user scan accepts a symlinked home. Wildcard user matches and directories
beneath the home must be real directories.

### Credential storage and headless sign-in

On Linux the Collector Credential is an owner-only (`0600`) file in the state directory, because
headless hosts and services have no Secret Service keyring. The CLI refuses a credential file other
users can read. Set `credential_store = "keyring"` before `login` to use the Secret Service instead;
`login` records the store it used, and later commands read the credential from there. macOS and
Windows default to the OS keychain.

Like ssh's `StrictModes`, the CLI reaches its config and its state directory only through paths
that only you or root can change: every directory on the way must belong to you or root and be
writable by no one else (sticky directories such as `/tmp` are fine for entries you or root own),
and symlinks are followed only from such directories. The config must belong to you or root and be
writable by no one else. An invalid config is reported by line and column, never quoted.

The state directory must belong to you and is kept `0700`. The CLI makes one that others can only
read private, but refuses one they can write to, or one holding a file another user owns, because
such files may have been planted or swapped. It also refuses a connection or state file that is a
symlink or that other users can change, because the connection decides where the credential is
sent. When the CLI names a directory others can write to, check that what it holds is yours and as
you left it, then run the `chmod` it suggests. A umask such as `002` leaves new directories
group-writable, so the first run may name one of yours.

Every sign-in starts on a Trace Flow page that asks you to approve connecting a Collector; continue
only if you just started one. Plain `login` opens a browser on this machine and never prints its
sign-in address, because that address only works here. On a host without a browser, use
`login --no-browser`: it prints an address to open in a browser on any device, and after sign-in
that page shows a one-time code to paste at the prompt. The CLI redeems the code with a PKCE
verifier that never leaves the CLI, and the credential arrives in that response, never in the
browser. The prompt needs an interactive terminal.

## Environment overrides

| Variable                      | Default                                  | Purpose                                            |
| ----------------------------- | ---------------------------------------- | -------------------------------------------------- |
| `TRACE_FLOW_CONVEX_SITE_URL`  | `https://laudable-bison-427.convex.site` | Convex site origin for the browser device flow     |
| `TRACE_FLOW_INGEST_URL`       | `https://collector.trace-flow.dev`       | Agent Ingest origin a new `login` saves for `sync` |
| `TRACE_FLOW_COLLECTOR_SECRET` | Credential store                         | CI credential override                             |
| `TRACE_FLOW_STATE_DIR`        | OS application config directory          | Per-user state location (not used by `--system`)   |
| `TRACE_FLOW_CONFIG`           | Layout's `collector.toml`                | Same as `--config`                                 |

For dev, override both endpoint variables with the deployed `-dev` Agent Ingest origin and the
Convex dev **site** origin. A bare collector launch targets production. Use `127.0.0.1:8787` only
for the explicitly self-contained local Worker stack; it is not the dev environment.

Copy `.env.example` only as a development starting point. Never commit a Collector Credential.

## Verification

From the repository root:

```sh
cargo fmt --all -- --check
cargo check --workspace --locked
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo run -p trace-flow-cli -- sources list
```

The same Cargo checks are required by `.github/workflows/ci.yml` and the production deploy gate.

## Release workflow

`.github/workflows/cli-release.yml` builds versioned release artifacts from a matching
`trace-flow-cli-v*` tag and publishes them to GitHub Releases (`trace-flow-cli-v0.2.0` is the
current published release; the old `/install.sh` web route is not used).

When publishing a new release, tag a commit reachable from `main`, push the tag, then dispatch the workflow from `main`:

```sh
git tag trace-flow-cli-v0.3.0 origin/main
git push origin trace-flow-cli-v0.3.0
gh workflow run cli-release.yml --ref main -f tag=trace-flow-cli-v0.3.0
```

The `build-local-artifacts` and `host` jobs run in the [GitHub `Production` environment](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments#deployment-branches-and-tags),
which permits dispatches from `main` only. Release jobs check out the resolved tag commit SHA.
Use `tag=dry-run` to build the dispatched `main` commit without creating a GitHub Release.
macOS signing requires `CODESIGN_CERTIFICATE`, `CODESIGN_CERTIFICATE_PASSWORD`, and
`CODESIGN_IDENTITY`, currently inherited from repository secrets until migration into `Production`.
