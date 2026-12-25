// SPDX-License-Identifier: Apache-2.0

//! `POST /v1/provider-quota`: save this machine's quota readings and get the user's current accounts.

use collector_contracts::{QuotaReport, QuotaResponse};
use thiserror::Error;

use crate::client::{describe_send_error, CollectorApiClient, COLLECTOR_SECRET_HEADER};

#[derive(Debug, Error)]
pub enum QuotaError {
    /// `401`: the credential is missing, invalid, expired or revoked.
    #[error("unauthorized")]
    Unauthorized,
    /// `403`: the user has not let this Collector save quota.
    #[error("the Collector Credential lacks the provider_quota scope")]
    ScopeRequired,
    /// Any other refusal, by status.
    #[error("provider quota returned {0}")]
    Status(u16),
    #[error("transport error: {0}")]
    Transport(String),
}

impl CollectorApiClient {
    /// Sends one request with no retry: the next poll sends a fresher reading anyway.
    pub async fn report_quota(&self, report: &QuotaReport) -> Result<QuotaResponse, QuotaError> {
        let url = format!(
            "{}/v1/provider-quota",
            self.config.ingest_url.trim_end_matches('/')
        );
        let response = self
            .client
            .post(&url)
            .header(COLLECTOR_SECRET_HEADER, self.config.credential.as_str())
            .json(report)
            .send()
            .await
            .map_err(|err| QuotaError::Transport(describe_send_error(&err)))?;
        match response.status().as_u16() {
            200 => response
                .json()
                .await
                .map_err(|err| QuotaError::Transport(describe_send_error(&err))),
            401 => Err(QuotaError::Unauthorized),
            403 => Err(QuotaError::ScopeRequired),
            status => Err(QuotaError::Status(status)),
        }
    }
}
