// SPDX-License-Identifier: Apache-2.0
// Trace Flow Desktop: the subscription limits submenu.

use parking_lot::Mutex;
use tauri::{
    menu::{
        CheckMenuItem, CheckMenuItemBuilder, MenuItem, MenuItemBuilder, PredefinedMenuItem,
        Submenu, SubmenuBuilder,
    },
    AppHandle, Runtime,
};

use crate::quota::view::QuotaView;

/// Rows come first, then the permission item when it is needed, then the fixed items. Rows are
/// enabled for the same reason as the source rows (see [`crate::menu::MenuHandles`]).
pub struct QuotaMenu<R: Runtime> {
    pub submenu: Submenu<R>,
    app: AppHandle<R>,
    allow: MenuItem<R>,
    track: CheckMenuItem<R>,
    refresh: MenuItem<R>,
    shown: Mutex<Shown<R>>,
}

struct Shown<R: Runtime> {
    view: QuotaView,
    rows: Vec<MenuItem<R>>,
}

impl<R: Runtime> QuotaMenu<R> {
    pub fn build(app: &AppHandle<R>) -> tauri::Result<Self> {
        let allow = MenuItemBuilder::with_id("quota_allow", "Allow saving to Trace Flow\u{2026}")
            .build(app)?;
        let track = CheckMenuItemBuilder::with_id("quota_toggle", "Track subscription limits")
            .build(app)?;
        let refresh = MenuItemBuilder::with_id("quota_refresh", "Refresh now")
            .enabled(false)
            .build(app)?;
        let submenu = SubmenuBuilder::new(app, "Subscription limits")
            .item(&PredefinedMenuItem::separator(app)?)
            .item(&track)
            .item(&refresh)
            .build()?;
        Ok(Self {
            submenu,
            app: app.clone(),
            allow,
            track,
            refresh,
            shown: Mutex::new(Shown {
                view: QuotaView::default(),
                rows: Vec::new(),
            }),
        })
    }

    /// Touches only what changed, so an open menu does not flicker.
    pub fn apply(&self, view: QuotaView) -> tauri::Result<()> {
        // A click flips the check mark before the app decides, so it is set even when nothing changed.
        self.track.set_checked(view.enabled)?;
        let mut shown = self.shown.lock();
        if shown.view == view {
            return Ok(());
        }
        self.submenu.set_text(&view.title)?;
        self.refresh.set_enabled(view.can_refresh)?;

        while shown.rows.len() > view.rows.len() {
            let last = shown.rows.len() - 1;
            self.submenu.remove_at(last)?;
            shown.rows.pop();
        }
        for (index, text) in view.rows.iter().enumerate() {
            if let Some(row) = shown.rows.get(index) {
                row.set_text(text)?;
            } else {
                let row = MenuItemBuilder::with_id("open_window", text).build(&self.app)?;
                self.submenu.insert(&row, index)?;
                shown.rows.push(row);
            }
        }
        if view.ask_permission != shown.view.ask_permission {
            if view.ask_permission {
                self.submenu.insert(&self.allow, shown.rows.len())?;
            } else {
                self.submenu.remove_at(shown.rows.len())?;
            }
        }
        shown.view = view;
        Ok(())
    }
}
