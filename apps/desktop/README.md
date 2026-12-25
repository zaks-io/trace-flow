# Trace Flow Desktop

The menu-bar Collector (TRA-115). A Tauri v2 app that runs the same fact-ingest path as the
`trace-flow` CLI: sign in through the browser device flow, store a Collector Credential in the OS
keychain, and sync local Claude Code, Codex CLI, Antigravity, Muse Code, and macOS Cursor activity
for `/app/agents`.

macOS arm64 and Windows x64 builds are published, but Agent Conversation Analytics is still
launch-gated by `docs/guides/agent-conversation-analytics/ROADMAP.md`. Distribution does not replace
the remaining normal-user production sync, dashboard, and observability verification.

It links the shared **`collector-embedder`** crate (login, keychain, connection state, source
detection, the sync drive loop, prod endpoint defaults), so the CLI and the desktop are one code path.

## Architecture

- **Tray menu** - status, per-source file counts, subscription limits, Sync now / Pause, autostart, open
  dashboard/logs.
- **First-run and settings window** (`ui/`, static HTML + the global Tauri bridge) - source detection,
  the explicit **Start syncing** egress gate and the **Track subscription limits** setting.
- **`src-tauri/src/engine.rs`** - the background sync loop. `collector-sync` is deliberately
  single-task and **not `Send`** (its cursor connection + upload concurrency live on one task), so each
  cycle runs on a dedicated blocking thread with a current-thread runtime, exactly like the CLI's
  `block_on`. Only the `Send` outcome crosses back to the command loop.
- **First-egress gate** - on a fresh install the engine starts **paused**. Nothing is read for upload
  or POSTed until the user clicks _Start syncing_. Source detection (file counts) is read-only and runs
  without resuming. The choice is persisted in the app config dir (`settings.json`), so a relaunch
  (login autostart, an update) comes back syncing and runs a catch-up cycle immediately.
- **Catch-up after downtime** - the incremental window is measured back from the last complete sync
  recorded in the cursor DB, not from now, so files edited while the app was closed are still picked
  up (up to the 1-year retention horizon).
- **Credential storage** - the OS keychain (via `collector-embedder::keychain`, service
  `trace-flow-collector`). Never argv, config, or logs.
- **Subscription limits** (`src-tauri/src/quota/`,
  [ADR 0016](../../docs/adr/0016-provider-usage-tracking.md)) - shows how much of the user's Codex plan
  is left in the tray menu and saves it to Trace Flow. Off until the user checks _Track subscription
  limits_ in the window; that choice lives in `quota.json`, and while it is off the tray menu does not
  mention limits. It asks the signed-in `codex` CLI through `codex app-server` every 5 minutes, on
  its own loop, and stops while syncing is paused. Saving needs a permission the user approves in the
  browser: _Allow saving to Trace Flow_ signs in again to ask for it, and until then the limits show only
  on this machine. `trace-flow login` in the CLI shares the credential and does not ask for the
  permission, so the menu asks again after one.
- **Sources** - Claude Code, Codex CLI, Antigravity, and Muse Code use their local JSONL stores.
  Each scan checks `~/.t3/userdata/providers/antigravity/*/antigravity-acp/brain` alongside
  the standard Gemini homes and any saved overrides. New T3 profiles appear without a restart.
  The Collector skips linked profile directories and counts duplicate roots once.
  If a profile is unreadable, the Collector syncs readable sources and holds the watermark for retry.
  Upgrades and newly discovered profiles keep the existing sync window. For older transcripts,
  use the [CLI history import](../cli/README.md) with `trace-flow sync --since 1y`.
  Cursor is supported on macOS through a read-only snapshot of its global `state.vscdb`; Windows
  Cursor support is not implemented.

## Develop

```sh
cd apps/desktop
bun install
bun run desktop:dev      # launch the menu-bar app
```

Endpoints default to production; override per environment:

- `TRACE_FLOW_CONVEX_SITE_URL` — Convex site origin for the login device flow.
- `TRACE_FLOW_INGEST_URL` — ingest Worker base URL.
- `TRACE_FLOW_WEB_URL` — dashboard URL the tray "Open dashboard" item opens.

Rust gates (run by the workspace `rust` CI job): `bun run rust:fmt`, `rust:check`, `rust:clippy`,
`rust:test`.

## Release

Desktop releases run automatically when changes to the release workflow, Desktop code, or shared
Collector code land on `main`. CI signs and notarizes the macOS arm64 app, builds the Windows x64
installer, signs both platforms' updater artifacts with Tauri, and publishes them to the public R2
download channel. The manifest is written last, so a partial upload never becomes the current release.

The version is generated as `{configured major}.{configured minor}.{GitHub run number}`. This keeps
every published build newer than the previous one without a version-bump commit. CI rejects a release
whose generated version is not newer than the published manifest.

Use a manual run for a rebuild or a platform-only test:

```sh
gh workflow run desktop-release.yml --ref main -f platform=both -f release_notes='Release notes'
```

Both `build` and `publish` use the `Production` GitHub Actions environment, which allows only
`main`. Only a `both` run publishes. Single-platform runs build signed CI artifacts without
changing the public update channel.

Published paths:

- updater manifest: `https://downloads.zaks.sh/trace-flow/desktop/latest.json`
- current macOS installer: `https://downloads.zaks.sh/trace-flow/desktop/latest/trace-flow-desktop.dmg`
- current Windows installer: `https://downloads.zaks.sh/trace-flow/desktop/latest/trace-flow-desktop-setup.exe`
- immutable updater artifacts: `https://downloads.zaks.sh/trace-flow/desktop/{version}/...`

Builds installed before the updater plugin shipped need one manual install from the current installer
link. After that, **Update to latest** in the window or tray installs signed updates and restarts the
app.

Before merging the `build` environment gate into `main`, a repository administrator must configure
the ten Apple and Tauri secrets below in `Production`. Remove the repository copies and verify
that all ten names appear only in `Production` (TRA-547).
See [GitHub's environment secret setup](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments#creating-an-environment).

| Secret                               | Purpose                                     |
| ------------------------------------ | ------------------------------------------- |
| `APPLE_CERTIFICATE`                  | Base64 Developer ID `.p12`                  |
| `APPLE_CERTIFICATE_PASSWORD`         | Password for the `.p12`                     |
| `APPLE_SIGNING_IDENTITY`             | Developer ID Application identity           |
| `KEYCHAIN_PASSWORD`                  | Temporary CI keychain password              |
| `APPLE_API_ISSUER`                   | App Store Connect issuer ID                 |
| `APPLE_API_KEY`                      | App Store Connect key ID                    |
| `APPLE_API_KEY_BASE64`               | Base64 App Store Connect private key `.p8`  |
| `TAURI_UPDATER_PUBLIC_KEY`           | Public key embedded in release Tauri config |
| `TAURI_SIGNING_PRIVATE_KEY`          | Private key for Tauri updater artifacts     |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Password for the Tauri updater private key  |

The `Production` GitHub environment must also provide `CLOUDFLARE_ACCOUNT_ID` and
`CLOUDFLARE_API_TOKEN`. The token needs write access to the existing `static` R2 bucket.

## Follow-up work

These remaining TRA-115 acceptance criteria are tracked as separate PRs:

- **Connected Desktops web surface** — `/app/collectors` listing devices (name, platform, last seen,
  status) with revoke, over the existing `api.collectorCredentials.list` / `revoke`. Revoke does not
  change Agent Session identity (ownership is pinned to `userId` in `agentSessionOwners`,
  independent of `collectorId`).
- **Linux desktop target** and **Cursor on Windows/Linux** remain out of scope for the current
  macOS/Windows distribution. Linux hosts run the CLI as a systemd service instead; see
  [`apps/cli/README.md`](../cli/README.md#run-as-a-linux-service). Cursor fact ingestion is implemented on macOS.
