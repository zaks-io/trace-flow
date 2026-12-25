// SPDX-License-Identifier: Apache-2.0
// Trace Flow Desktop: drive tray-menu updates off the state bus.

use std::sync::Arc;
use std::time::Duration;

use tauri::Runtime;
use tokio::sync::watch;

use crate::menu::{apply::apply_state, MenuHandles};
use crate::state::AppState;

/// How often "resets in 5h 12m" is worked out again.
const CLOCK_INTERVAL: Duration = Duration::from_secs(60);

/// Watch the state bus and re-render the menu on every change, and every minute for relative times.
/// Renders once up front so the menu is correct before the first state update.
pub fn spawn_menu_refresh<R: Runtime>(
    handles: Arc<MenuHandles<R>>,
    mut rx: watch::Receiver<AppState>,
) {
    tauri::async_runtime::spawn(async move {
        apply_state(&handles, &rx.borrow().clone());
        while let Ok(Ok(())) | Err(_) = tokio::time::timeout(CLOCK_INTERVAL, rx.changed()).await {
            let snapshot = rx.borrow_and_update().clone();
            apply_state(&handles, &snapshot);
        }
    });
}
