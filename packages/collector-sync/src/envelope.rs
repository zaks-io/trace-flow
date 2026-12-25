// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code: otto-sync assembled its upload payload inline against otto's own wire
// types (engine.rs, ~/src/otto); the `AgentIngestEnvelope` contract is Trace Flow's own. Trace Flow
// owns the contract, IDs, pricing, redaction, and storage around this code.

//! Wrap one session's assembled facts into the POST [`AgentIngestEnvelope`].
//!
//! [`BatchMeta`] is the part of the batch header that is constant across a sync cycle — the client
//! identity. The `collector_batch_id` is *not* in it: the drive loop (next 3b leaf) mints a fresh
//! id per POST and passes it to [`build_envelope`], so this stays a pure function with nothing to
//! generate.

use collector_contracts::{AgentIngestBatch, AgentIngestEnvelope, AgentIngestFacts, AgentSource};

/// The batch-header fields fixed for a sync cycle. Cloned into every envelope the cycle POSTs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchMeta {
    pub source: AgentSource,
    pub desktop_version: String,
    pub parser_version: String,
}

/// Build the POST envelope for one session's `facts` under `meta`, stamped with `collector_batch_id`.
pub fn build_envelope(
    meta: &BatchMeta,
    collector_batch_id: impl Into<String>,
    facts: AgentIngestFacts,
) -> AgentIngestEnvelope {
    AgentIngestEnvelope {
        batch: AgentIngestBatch {
            source: meta.source,
            collector_batch_id: collector_batch_id.into(),
            desktop_version: meta.desktop_version.clone(),
            parser_version: meta.parser_version.clone(),
        },
        facts,
    }
}
