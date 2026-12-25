// SPDX-License-Identifier: Apache-2.0

//! Codex subscription limits, from `account/read` and `account/rateLimits/read` on
//! `codex app-server`. Neither spends a model turn.
//!
//! The response shapes come from `codex app-server generate-json-schema` (0.156.0).

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use collector_contracts::{QuotaProvider, QuotaReading, QuotaWindow};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};

use super::app_server::AppServer;
use super::find_cli::find_cli;
use super::{account_key, redact_email, ReadError};
use crate::connection::sanitize;

/// A read takes one to two seconds; a first start after an update can take several more.
const READ_TIMEOUT: Duration = Duration::from_secs(20);
/// The copy the ChatGPT app installs, for users who never installed the CLI themselves.
const BUNDLED: [&str; 1] = ["/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"];
/// The limit every plan has. Others cover single models.
const MAIN_LIMIT: &str = "codex";
const MAX_LABEL_CHARS: usize = 64;
const MAX_WINDOW_MINUTES: i64 = 366 * 24 * 60;
/// Ingest refuses a whole report over one reset time that is not in Unix seconds.
const RESET_SECONDS: std::ops::RangeInclusive<i64> = 1_000_000_000..=100_000_000_000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountResponse {
    account: Option<Account>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    r#type: String,
    email: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RateLimitsResponse {
    account_id: Option<String>,
    rate_limits: Limit,
    rate_limits_by_limit_id: Option<BTreeMap<String, Limit>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Limit {
    limit_name: Option<String>,
    plan_type: Option<String>,
    primary: Option<Window>,
    secondary: Option<Window>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Window {
    used_percent: f64,
    window_duration_mins: Option<i64>,
    resets_at: Option<i64>,
}

/// Reads the limits of the account the user's Codex CLI is signed in to, in `codex_home` when the
/// user keeps Codex somewhere other than its default folder.
pub async fn read(home: &Path, codex_home: Option<&Path>) -> Result<QuotaReading, ReadError> {
    let path = std::env::var_os("PATH");
    let cli = find_cli("codex", path.as_ref(), home, &BUNDLED).ok_or(ReadError::NotInstalled)?;
    read_from(&cli, home, codex_home, READ_TIMEOUT).await
}

async fn read_from(
    cli: &Path,
    home: &Path,
    codex_home: Option<&Path>,
    timeout: Duration,
) -> Result<QuotaReading, ReadError> {
    let conversation = async {
        let mut server = AppServer::start(cli, home, codex_home).await?;
        let reading = ask(&mut server).await;
        server.finish().await;
        reading
    };
    tokio::time::timeout(timeout, conversation)
        .await
        .unwrap_or(Err(ReadError::TimedOut))
}

async fn ask(server: &mut AppServer) -> Result<QuotaReading, ReadError> {
    let account: AccountResponse = parse(
        "account/read",
        server
            .request("account/read", json!({ "refreshToken": false }))
            .await?,
    )?;
    let account = account.account.ok_or(ReadError::SignedOut)?;
    if account.r#type != "chatgpt" {
        return Err(ReadError::NoSubscription);
    }
    let limits: RateLimitsResponse = parse(
        "account/rateLimits/read",
        server
            .request("account/rateLimits/read", Value::Null)
            .await?,
    )?;
    to_reading(account.email.as_deref(), limits)
}

fn parse<T: DeserializeOwned>(method: &str, value: Value) -> Result<T, ReadError> {
    serde_json::from_value(value)
        .map_err(|_| ReadError::Unexpected(format!("{method} has a new shape")))
}

fn to_reading(
    email: Option<&str>,
    response: RateLimitsResponse,
) -> Result<QuotaReading, ReadError> {
    // Without an account the reading could be filed under someone else's, so older CLIs that do not
    // name one are refused.
    let account_id = response
        .account_id
        .filter(|id| !id.trim().is_empty())
        .ok_or(ReadError::Outdated)?;
    let plan = response
        .rate_limits
        .plan_type
        .clone()
        .filter(|plan| is_plan(plan));

    let mut limits: Vec<(String, Limit)> = match response.rate_limits_by_limit_id {
        Some(by_id) if !by_id.is_empty() => by_id.into_iter().collect(),
        _ => vec![(MAIN_LIMIT.to_string(), response.rate_limits)],
    };
    limits.sort_by_key(|(id, _)| id != MAIN_LIMIT);

    let mut windows = Vec::new();
    for (id, limit) in limits {
        let id = sanitize(&id);
        let label = limit.limit_name.as_deref().and_then(clean_label);
        for (slot, window) in [("primary", limit.primary), ("secondary", limit.secondary)] {
            let Some(window) = window else { continue };
            windows.push(to_window(&id, slot, label.clone(), window)?);
        }
    }
    if windows.is_empty() {
        return Err(ReadError::NoLimits);
    }
    Ok(QuotaReading {
        provider: QuotaProvider::Codex,
        account_key: account_key(QuotaProvider::Codex, &account_id),
        account_hint: email.and_then(redact_email),
        plan,
        windows,
    })
}

fn to_window(
    id: &str,
    slot: &str,
    label: Option<String>,
    window: Window,
) -> Result<QuotaWindow, ReadError> {
    let used = window.used_percent;
    let length = window.window_duration_mins;
    if !(0.0..=1000.0).contains(&used)
        || length.is_some_and(|minutes| !(1..=MAX_WINDOW_MINUTES).contains(&minutes))
        || window
            .resets_at
            .is_some_and(|at| !RESET_SECONDS.contains(&at))
    {
        return Err(ReadError::Unexpected(format!(
            "limit {id} is out of range: {used}% of {length:?} minutes, reset at {:?}",
            window.resets_at
        )));
    }
    // A slot can change length, for example from five hours to a week, and that is a different limit.
    let key = match length {
        Some(minutes) => format!("{id}/{slot}/{minutes}m"),
        None => format!("{id}/{slot}"),
    };
    Ok(QuotaWindow {
        key,
        label,
        length_minutes: length,
        used_percent: used,
        resets_at: window.resets_at,
    })
}

/// Whether ingest accepts this plan. A name it would refuse is left out rather than losing the reading.
fn is_plan(plan: &str) -> bool {
    let allowed = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_';
    plan != "unknown" && (1..=64).contains(&plan.len()) && plan.chars().all(allowed)
}

/// The provider's name for a limit, kept to what ingest accepts.
fn clean_label(name: &str) -> Option<String> {
    let label: String = name
        .trim()
        .chars()
        .filter(|c| !c.is_control() && *c != '@')
        .take(MAX_LABEL_CHARS)
        .collect();
    (!label.is_empty()).then_some(label)
}

#[cfg(all(test, unix))]
#[path = "codex_tests.rs"]
mod tests;
