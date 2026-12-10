# Trace Flow Desktop (`apps/desktop`)

macOS arm64 and Windows x64 Tauri v2 menu-bar Collector sharing `packages/collector-embedder`
with `apps/cli`. See [README.md](./README.md) for architecture and release details.

## Commands and dev overrides

- Rust checks: `bun run --filter @trace-flow/desktop rust:fmt`, `rust:check`, `rust:clippy`,
  and `rust:test` (or `cargo test --workspace --locked` from the repo root).
- Collectors embed production defaults. Set `TRACE_FLOW_INGEST_URL`,
  `TRACE_FLOW_CONVEX_SITE_URL`, and `TRACE_FLOW_WEB_URL` to dev endpoints before launching
  `bun run desktop:dev`.

## macOS and persistence constraints

- **Exit handling (`src-tauri/src/lib.rs`):** Only call `api.prevent_exit()` on
  `RunEvent::ExitRequested` when `code` is `None` (window close). Tray Quit calls
  `app.exit(0)` (`code: Some(_)`), so blocking all `ExitRequested` events breaks Quit.
- **macOS Login Items (`src-tauri/src/autostart.rs`):** The LaunchAgent plist must include
  `AssociatedBundleIdentifiers`, or macOS hides the agent from System Settings → Login
  Items. Verify registration with `sfltool dumpbtm`, not `osascript` (which only inspects
  legacy login items).
- **Logging (`src-tauri/src/logging.rs`):** Log level reads `TRACE_FLOW_LOG`, not
  `RUST_LOG`.
- **Sync persistence and catch-up (`src-tauri/src/settings.rs`, `packages/collector-sync`):**
  Persist sync and backfill authorization in `settings.json` rather than memory, because
  login-autostart relaunches otherwise silently reset syncing to paused. Incremental scans
  resume from the cursor DB's `last_complete_sync_at_ms` (not `now - 24h`) so edits made
  while the app was closed are picked up.
- **Releases:** CI signs, notarizes, and publishes release bundles via
  `.github/workflows/desktop-release.yml` — do not run `tauri build` to ship.
