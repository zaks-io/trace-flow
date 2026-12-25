//! Wire contract for `POST /v1/provider-quota`, the mirror of `packages/types/src/provider-quota.ts`.
//! Both languages test it against `fixtures/provider-quota.sample.json`.

use serde::de::Error;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

/// The Collector Credential scope that allows saving and reading quota.
pub const PROVIDER_QUOTA_SCOPE: &str = "provider_quota";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaProvider {
    Codex,
}

/// One limit, such as the weekly one.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuotaWindow {
    /// Names the same limit across readings, for example `codex/primary/10080m`.
    pub key: String,
    /// The provider's own name for the limit, when it has one.
    pub label: Option<String>,
    pub length_minutes: Option<i64>,
    /// Can pass 100 when the provider allows overage.
    pub used_percent: f64,
    /// Unix seconds.
    pub resets_at: Option<i64>,
}

/// What one provider account says is left.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuotaReading {
    pub provider: QuotaProvider,
    /// SHA-256 of the provider and its account ID.
    pub account_key: String,
    /// A redacted email such as `u***@example.com`.
    pub account_hint: Option<String>,
    pub plan: Option<String>,
    pub windows: Vec<QuotaWindow>,
}

/// This machine's readings. An empty list only asks for the current accounts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuotaReport {
    pub readings: Vec<QuotaReading>,
}

/// A reading Trace Flow holds, from this machine or another.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuotaAccount {
    #[serde(flatten)]
    pub reading: QuotaReading,
    /// Unix milliseconds.
    pub observed_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuotaResponse {
    #[serde(deserialize_with = "known_accounts")]
    pub accounts: Vec<QuotaAccount>,
}

/// Leaves out accounts of providers this version does not know: a newer Collector on another of the
/// user's machines can save them, and an older one must keep working.
fn known_accounts<'de, D: Deserializer<'de>>(input: D) -> Result<Vec<QuotaAccount>, D::Error> {
    let accounts = Vec::<Value>::deserialize(input)?.into_iter();
    let known = accounts.filter(|account| {
        let provider = &account["provider"];
        !provider.is_string() || QuotaProvider::deserialize(provider).is_ok()
    });
    known
        .map(|account| serde_json::from_value(account).map_err(D::Error::custom))
        .collect()
}
