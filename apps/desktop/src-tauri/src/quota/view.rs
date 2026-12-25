// SPDX-License-Identifier: Apache-2.0
// Trace Flow Desktop: subscription limits as menu text.

use collector_contracts::{QuotaAccount, QuotaProvider, QuotaWindow};
use collector_embedder::quota::ReadError;

use super::{poll::Inputs, SaveError};
use crate::state::{AppState, ConnectionState, SyncStatus};

const MINUTE: i64 = 60;
const HOUR: i64 = 60 * MINUTE;
const DAY: i64 = 24 * HOUR;
/// Three missed reads. Newer readings carry no age.
const STALE_AFTER: i64 = 15 * MINUTE;

/// Everything the submenu shows.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct QuotaView {
    pub title: String,
    pub rows: Vec<String>,
    pub enabled: bool,
    pub ask_permission: bool,
    pub can_refresh: bool,
}

pub fn render(state: &AppState, now_ms: i64) -> QuotaView {
    let quota = &state.quota;
    let now = now_ms / 1000;
    if !quota.enabled {
        return QuotaView {
            title: "Subscription limits".to_string(),
            rows: vec!["See how much of your Codex plan is left".to_string()],
            ..QuotaView::default()
        };
    }
    let mut rows: Vec<String> = quota
        .accounts
        .iter()
        .flat_map(|account| account_rows(account, now))
        .collect();
    if state.connection == ConnectionState::Disconnected {
        rows.push("Connect to Trace Flow to track limits".to_string());
    } else if matches!(state.sync, SyncStatus::Paused) {
        rows.push("Paused along with syncing".to_string());
    } else if let Some(err) = &quota.read_error {
        rows.push(read_error_text(err).to_string());
    } else if rows.is_empty() {
        rows.push("Reading limits\u{2026}".to_string());
    }
    if matches!(quota.save_error, Some(SaveError::Failed(_))) {
        rows.push("Couldn't save to Trace Flow".to_string());
    }
    QuotaView {
        title: title(quota.accounts.first(), now),
        rows,
        enabled: true,
        ask_permission: quota.save_error == Some(SaveError::NeedsPermission),
        can_refresh: Inputs::of(state).active() && !quota.refreshing,
    }
}

/// The tightest limit that covers the whole plan, so the menu answers without opening the submenu.
fn title(account: Option<&QuotaAccount>, now: i64) -> String {
    let left = account.and_then(|account| {
        let current = |window: &&QuotaWindow| !has_reset(window, now);
        let windows = &account.reading.windows;
        let whole_plan = windows.iter().filter(|window| window.label.is_none());
        let left = whole_plan.filter(current).map(percent_left).min()?;
        let name = provider_name(account.reading.provider);
        Some(format!(
            "{name} {left}% left{}",
            age_suffix(account, now, ", ")
        ))
    });
    match left {
        Some(left) => format!("Limits \u{00B7} {left}"),
        None => "Subscription limits".to_string(),
    }
}

fn account_rows(account: &QuotaAccount, now: i64) -> Vec<String> {
    let reading = &account.reading;
    let mut header = provider_name(reading.provider).to_string();
    if let Some(plan) = &reading.plan {
        header.push_str(&format!(" {}", plan_name(plan)));
    }
    if let Some(hint) = &reading.account_hint {
        header.push_str(&format!(" \u{00B7} {hint}"));
    }
    header.push_str(&age_suffix(account, now, " \u{00B7} "));
    // Native menus have no nesting without another submenu, so the limits are indented as text.
    let windows = reading.windows.iter();
    let windows = windows.map(|window| format!("\u{2003}{}", window_row(window, now)));
    std::iter::once(header).chain(windows).collect()
}

fn window_row(window: &QuotaWindow, now: i64) -> String {
    let length = window.length_minutes.map(length_name);
    let name = match (&window.label, length) {
        (Some(label), Some(length)) => format!("{label}, {}", length.to_lowercase()),
        (Some(label), None) => label.clone(),
        (None, Some(length)) => length,
        (None, None) => "Limit".to_string(),
    };
    if has_reset(window, now) {
        return format!("{name} \u{00B7} reset, waiting for a new reading");
    }
    let reset = match window.resets_at {
        Some(at) => format!("resets in {}", duration(at - now)),
        None => "reset time not reported".to_string(),
    };
    format!(
        "{name} \u{00B7} {}% left \u{00B7} {reset}",
        percent_left(window)
    )
}

/// The percentage belongs to a period that is over, and nothing says how the new one stands.
fn has_reset(window: &QuotaWindow, now: i64) -> bool {
    window.resets_at.is_some_and(|at| at <= now)
}

/// Rounded down, so the menu never promises more than is there.
fn percent_left(window: &QuotaWindow) -> i64 {
    (100.0 - window.used_percent).max(0.0).floor() as i64
}

fn age_suffix(account: &QuotaAccount, now: i64, separator: &str) -> String {
    let age = now - account.observed_at / 1000;
    if age < STALE_AFTER {
        return String::new();
    }
    format!("{separator}read {} ago", duration(age))
}

fn length_name(minutes: i64) -> String {
    match minutes {
        1_440 => "Daily".to_string(),
        10_080 => "Weekly".to_string(),
        m if m % 1_440 == 0 => format!("{}-day", m / 1_440),
        m if m % 60 == 0 => format!("{}-hour", m / 60),
        m => format!("{m}-minute"),
    }
}

/// The two largest units, such as `1d 5h`.
fn duration(seconds: i64) -> String {
    let (days, hours, minutes) = (seconds / DAY, seconds % DAY / HOUR, seconds % HOUR / MINUTE);
    match (days, hours, minutes) {
        (0, 0, 0) => "under a minute".to_string(),
        (0, 0, m) => format!("{m}m"),
        (0, h, 0) => format!("{h}h"),
        (0, h, m) => format!("{h}h {m}m"),
        (d, 0, _) => format!("{d}d"),
        (d, h, _) => format!("{d}d {h}h"),
    }
}

fn provider_name(provider: QuotaProvider) -> &'static str {
    match provider {
        QuotaProvider::Codex => "Codex",
    }
}

/// `self_serve_business` as `Self Serve Business`.
fn plan_name(plan: &str) -> String {
    if plan == "promax" {
        return "ProMax".to_string();
    }
    let capitalized = plan.split('_').map(|word| {
        let mut chars = word.chars();
        chars.next().map_or_else(String::new, |first| {
            first.to_uppercase().chain(chars).collect()
        })
    });
    capitalized.collect::<Vec<_>>().join(" ")
}

fn read_error_text(err: &ReadError) -> &'static str {
    match err {
        ReadError::NotInstalled => "Codex isn't installed",
        ReadError::SignedOut => "Codex is signed out",
        ReadError::NoSubscription => "Codex isn't signed in with a subscription",
        ReadError::NoLimits => "Codex reports no limits for this account",
        ReadError::Outdated => "Update Codex to read its limits",
        ReadError::TimedOut => "Codex took too long to answer",
        ReadError::Unexpected(_) => "Couldn't read Codex limits",
    }
}

#[cfg(test)]
#[path = "view_tests.rs"]
mod tests;
