// SPDX-License-Identifier: Apache-2.0
// Trace Flow Desktop: the subscription limits submenu.

use parking_lot::Mutex;
use tauri::{
    menu::{Menu, MenuItem, MenuItemBuilder, PredefinedMenuItem, Submenu, SubmenuBuilder},
    AppHandle, Runtime,
};

use crate::quota::view::QuotaView;

/// In the tray menu only while the user tracks limits. Rows come first, then the permission item when
/// it is needed, then the fixed items. Rows are enabled for the same reason as the source rows (see
/// [`crate::menu::MenuHandles`]).
pub struct QuotaMenu<R: Runtime> {
    app: AppHandle<R>,
    tray_menu: Menu<R>,
    /// Where in `tray_menu` the submenu goes, followed by `separator`.
    position: usize,
    submenu: Submenu<R>,
    separator: PredefinedMenuItem<R>,
    allow: MenuItem<R>,
    refresh: MenuItem<R>,
    shown: Mutex<Shown<R>>,
}

struct Shown<R: Runtime> {
    in_tray: bool,
    view: QuotaView,
    rows: Vec<MenuItem<R>>,
}

impl<R: Runtime> QuotaMenu<R> {
    pub fn build(app: &AppHandle<R>, tray_menu: Menu<R>, position: usize) -> tauri::Result<Self> {
        let allow = MenuItemBuilder::with_id("quota_allow", "Allow saving to Trace Flow\u{2026}")
            .build(app)?;
        let refresh = MenuItemBuilder::with_id("quota_refresh", "Refresh now")
            .enabled(false)
            .build(app)?;
        let submenu = SubmenuBuilder::new(app, "Subscription limits")
            .item(&PredefinedMenuItem::separator(app)?)
            .item(&refresh)
            .build()?;
        Ok(Self {
            app: app.clone(),
            tray_menu,
            position,
            submenu,
            separator: PredefinedMenuItem::separator(app)?,
            allow,
            refresh,
            shown: Mutex::new(Shown {
                in_tray: false,
                view: QuotaView::default(),
                rows: Vec::new(),
            }),
        })
    }

    /// `None` takes limits out of the tray menu.
    pub fn apply(&self, view: Option<QuotaView>) -> tauri::Result<()> {
        let mut shown = self.shown.lock();
        let in_tray = view.is_some();
        if let Some(view) = view {
            self.show(&mut shown, view)?;
        }
        if in_tray == shown.in_tray {
            return Ok(());
        }
        if in_tray {
            self.tray_menu
                .insert_items(&[&self.submenu, &self.separator], self.position)?;
        } else {
            self.tray_menu.remove(&self.submenu)?;
            self.tray_menu.remove(&self.separator)?;
        }
        shown.in_tray = in_tray;
        Ok(())
    }

    /// Touches only what changed, so an open menu does not flicker.
    fn show(&self, shown: &mut Shown<R>, view: QuotaView) -> tauri::Result<()> {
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
