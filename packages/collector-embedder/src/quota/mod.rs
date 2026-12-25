// SPDX-License-Identifier: Apache-2.0
// Trace Flow Collector embedder: how much of the user's coding subscriptions is left.

//! Quota readings from each provider's own signed-in CLI (`docs/adr/0016-provider-usage-tracking.md`).
//!
//! The Collector never touches a provider token or calls a provider itself: it asks the CLI the user
//! already signed in to. Account IDs are hashed and emails redacted here, before anything is shown or
//! uploaded.

mod app_server;
pub mod codex;
mod find_cli;

use collector_contracts::QuotaProvider;
use sha2::{Digest, Sha256};
use thiserror::Error;

/// Why a provider's limits could not be read. The desktop turns each into a sentence.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ReadError {
    #[error("CLI not found")]
    NotInstalled,
    #[error("CLI is signed out")]
    SignedOut,
    /// Signed in with an API key or a cloud provider, which have no subscription.
    #[error("signed in without a subscription")]
    NoSubscription,
    #[error("provider reports no limits for this account")]
    NoLimits,
    /// The CLI predates what the reader needs.
    #[error("CLI is too old")]
    Outdated,
    #[error("CLI did not answer in time")]
    TimedOut,
    /// Anything the reader does not understand. The detail never quotes the CLI's own text.
    #[error("unexpected response: {0}")]
    Unexpected(String),
}

/// Identifies an account across machines without revealing its ID.
fn account_key(provider: QuotaProvider, account_id: &str) -> String {
    let name = match provider {
        QuotaProvider::Codex => "codex",
    };
    let id = account_id.trim().to_lowercase();
    Sha256::digest(format!("{name}:{id}"))
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// `user@example.com` as `u***@example.com`, or `None` for anything that is not an email.
fn redact_email(email: &str) -> Option<String> {
    let (local, domain) = email.trim().rsplit_once('@')?;
    let first = local.chars().next()?;
    let plain = |c: char| !c.is_whitespace() && c != '@' && c != '*';
    (plain(first) && !domain.is_empty() && domain.chars().all(plain))
        .then(|| format!("{first}***@{domain}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accounts_are_hashed_with_their_provider_and_ignore_case() {
        let key = account_key(QuotaProvider::Codex, " ACCT-1 ");
        assert_eq!(key, account_key(QuotaProvider::Codex, "acct-1"));
        assert_ne!(key, account_key(QuotaProvider::Codex, "acct-2"));
        assert_eq!(key.len(), 64);
        assert!(!key.contains("acct"));
    }

    #[test]
    fn emails_keep_only_one_letter_and_the_domain() {
        assert_eq!(
            redact_email("user@example.com").as_deref(),
            Some("u***@example.com")
        );
        for bad in ["", "user", "@example.com", "user@", "user@exa mple.com"] {
            assert_eq!(redact_email(bad), None, "{bad}");
        }
    }
}
