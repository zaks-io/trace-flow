// SPDX-License-Identifier: Apache-2.0
// Trace Flow Desktop: the menu-bar Collector. Adapted from otto-desktop's lib.rs.

//! The desktop Collector.
//!
//! A macOS menu-bar app that runs the same Collector path as the CLI through the shared
//! `collector-embedder` crate: sign in via the browser device flow, store the Collector Credential in
//! the OS keychain, and sync local Claude/Codex transcripts to production ingest. A small first-run
//! window hosts source detection and the explicit "Start syncing" egress gate; the tray menu
//! mirrors status and drives the engine thereafter.

mod autostart;
mod commands;
mod connector;
mod engine;
mod error;
mod logging;
mod menu;
mod paths;
mod quota;
mod settings;
mod state;
mod tray;
mod updater;

use std::sync::Arc;

use tauri::{Manager, Runtime, WebviewUrl, WebviewWindowBuilder};

use crate::engine::EngineHandle;
use crate::menu::refresh::spawn_menu_refresh;
use crate::menu::{build_menu, MenuHandles};
use crate::state::AppStateBus;

/// Reflect the OS autostart state into the bus on launch (the LaunchAgent plist is the source of truth).
fn refresh_autostart<R: Runtime>(app: &tauri::AppHandle<R>, bus: &AppStateBus) {
    match autostart::is_enabled(app) {
        Ok(enabled) => bus.update(|s| s.autostart = enabled),
        Err(err) => tracing::warn!(error = %err, "failed to read autostart state"),
    }
}

/// Serializes lazy creation/focus of the `"main"` WebView so rapid tray clicks or concurrent
/// single-instance launches cannot race two `WebviewWindowBuilder::build()` calls.
static MAIN_WINDOW_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Synchronously surface or create the settings/first-run window. Safe inside `.setup()` and from
/// a background thread; callers inside tray or single-instance callbacks must use
/// [`show_or_create_main_window`] to avoid Tauri's documented Windows WebView2 deadlock.
fn open_or_focus_main_window_sync<R: Runtime>(app: &tauri::AppHandle<R>) {
    let _guard = MAIN_WINDOW_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    match WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Trace Flow Desktop")
        .inner_size(460.0, 620.0)
        .resizable(false)
        .center()
        .visible(true)
        .build()
    {
        Ok(window) => {
            let _ = window.set_focus();
        }
        Err(err) => {
            tracing::error!(error = %err, "failed to create settings window");
        }
    }
}

/// Surface the settings/first-run window, creating it lazily on a background thread so background
/// menu-bar operation carries no idle WebView memory and event handlers never deadlock WebView2 on
/// Windows. Closing the window destroys the WebView and reclaims memory.
pub(crate) fn show_or_create_main_window<R: Runtime>(app: &tauri::AppHandle<R>) {
    let handle = app.clone();
    if let Err(err) = std::thread::Builder::new()
        .name("trace-flow-window".to_string())
        .spawn(move || open_or_focus_main_window_sync(&handle))
    {
        tracing::error!(error = %err, "failed to spawn settings window thread");
    }
}

pub fn run() {
    collector_embedder::memory::configure_allocator();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // A second launch just surfaces the settings window instead of starting a duplicate.
            show_or_create_main_window(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Cross-platform autostart. The plugin owns the Windows registry path; on macOS the
        // `autostart` module overrides it with a LaunchAgent that surfaces in Login Items. The plugin
        // must still be registered so its managed state (`app.autolaunch()`) exists on every platform.
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .invoke_handler(tauri::generate_handler![
            commands::detect_sources,
            commands::connection_status,
            commands::start_login,
            commands::start_syncing,
            commands::pause,
            commands::resume,
            commands::run_sync,
            commands::track_limits,
            commands::disconnect,
            commands::recent_errors,
            commands::clear_errors,
            commands::open_dashboard,
            updater::update_to_latest,
        ])
        .setup(|app| {
            let error_ring = logging::init_tracing(app.handle());
            app.manage(error_ring);

            // Menu-bar app: no Dock icon, no app-switcher entry.
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let bus = AppStateBus::new();
            app.manage(bus.clone());
            refresh_autostart(app.handle(), &bus);

            // The background sync engine. On a fresh install it starts paused — nothing leaves the
            // machine until the user clicks "Start syncing" in the window or the tray. That choice is
            // persisted, so a relaunch resumes syncing without another click.
            let config_dir = paths::app_config_dir(app.handle())?;
            let settings_file = crate::settings::SettingsFile::at(&config_dir);
            app.manage(settings_file.clone());
            let engine_handle: EngineHandle = engine::spawn(
                bus.clone(),
                settings_file,
                app.package_info().version.to_string(),
            );
            app.manage(engine_handle);
            app.manage(quota::QuotaTracker::start(&config_dir, bus.clone()));

            // The single login seam, shared by every command and the tray (one in-flight guard).
            app.manage(crate::connector::Connector::default());
            app.manage(updater::UpdateState::default());

            let (menu, handles) = build_menu(app.handle()).map_err(|err| {
                Box::new(std::io::Error::other(err.to_string())) as Box<dyn std::error::Error>
            })?;
            let handles = Arc::new(handles);
            spawn_menu_refresh(handles, bus.subscribe());

            tray::build_tray(app.handle(), menu).map_err(|err| {
                Box::new(std::io::Error::other(err.to_string())) as Box<dyn std::error::Error>
            })?;

            // Show the window on first run (no connection yet); otherwise stay in the tray with
            // no WebView allocated until the user opens it.
            if !commands::is_connected() {
                open_or_focus_main_window_sync(app.handle());
            }

            tracing::info!("trace flow desktop tray initialised");
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Trace Flow Desktop")
        .run(|_app, event| {
            // Keep running when the *window* is closed — it is a tray app, not a windowed one.
            // `code: None` is a user/window-close request (the case we want to swallow); `code: Some(_)`
            // is a programmatic `app.exit()` (the tray "Quit" item). Preventing the latter too would
            // make Quit a no-op, so only block the window-close case.
            match event {
                tauri::RunEvent::ExitRequested {
                    code: None, api, ..
                } => {
                    api.prevent_exit();
                }
                tauri::RunEvent::WindowEvent {
                    event: tauri::WindowEvent::Destroyed,
                    ..
                } => {
                    collector_embedder::memory::reclaim_memory();
                }
                _ => {}
            }
        });
}

#[allow(dead_code)]
fn _menu_handles_type<R: Runtime>(h: Arc<MenuHandles<R>>) -> Arc<MenuHandles<R>> {
    h
}
