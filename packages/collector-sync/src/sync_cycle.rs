// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. otto-sync ran its upload loop inline in engine.rs (~/src/otto) against
// otto's own wire types and a server-side cursor; this is Trace Flow's own cycle, composed over the
// landed envelope assembler, SQLite cursor store, and orchestrator, behind a client trait so it
// tests with no network. Trace Flow owns the contract, IDs, pricing, redaction, and storage here.

//! One sync cycle: turn a batch of in-scope sessions into POSTs, advancing each file's cursor **only
//! after** every envelope carrying it is accepted (`2xx`).
//!
//! The cycle is the headless core the embedder (Tauri desktop / CLI, Phase 5) and the 3d end-to-end
//! run drive. Discovery — walking the filesystem, reading transcript bytes into [`SyncUnit`]s, and
//! computing each `next_cursor` — happens at 3d; this module assumes the units are prepared and
//! decides only what to POST and when a cursor may move. The [`IngestClient`] trait is the seam that
//! lets it run against scripted responses with no network.
//!
//! Cursor discipline (ADR): a unit's cursor advances only after its whole batch succeeds. Fact send
//! state commits immediately after each envelope is accepted, before the next POST can await. This
//! retains progress even if another batch fails fatally or cancellation drops unfinished uploads.
//! Re-reading the unit next cycle sends only remaining facts plus attribution context, keeping the
//! first occurrence of each identity within the unit before filtering sent facts. A *cycle-fatal*
//! error (bad credential, too-old client, org rate limit, closed delivery gate) is not specific to one
//! envelope and would reject every remaining POST too, so it stops the cycle early. Per-envelope
//! failures only strand their own unit and the cycle continues with the rest. A `400` is isolated to
//! the unit that caused it within the cycle, and that unit is quarantined so it cannot block pass
//! completion.

use std::collections::BTreeMap;
use std::time::Duration;

use collector_api_client::{CollectorApiClient, IngestError, IngestResult, InvalidEnvelopeCause};
use collector_contracts::{AgentIngestEnvelope, AgentIngestFacts, AgentSource};
use collector_parser::assemble::session_facts;
use collector_parser::session_context::SessionContext;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::batches::{BatchPreparer, PreparedBatch};
use crate::cursor::{ComposerCursor, CursorStore, CursorStoreError, FileCursor};
use crate::envelope::BatchMeta;
use crate::orchestrator::{Action, Orchestrator, Trigger};

/// The watermark a [`SyncUnit`] commits on a `2xx`, by source shape. JSONL sources (Claude, Codex)
/// commit a whole-file [`FileCursor`]; the Cursor SQLite source commits a per-composer
/// [`ComposerCursor`]. The cycle never inspects the inner value — it only routes the variant to the
/// matching `advance`, so a new source shape must add a variant here (and the match stays exhaustive).
#[derive(Debug, Clone, PartialEq)]
pub enum UnitCursor {
    File(FileCursor),
    Composer(ComposerCursor),
}

impl UnitCursor {
    /// Commit this unit's progress to the store. Dispatched per variant; **called only after a
    /// `2xx`**, exactly like the inherent `advance` it wraps. An accepted unit is no longer poisoned.
    fn advance(&self, store: &CursorStore, source: AgentSource) -> Result<(), CursorStoreError> {
        match self {
            UnitCursor::File(c) => store.advance(source, c)?,
            UnitCursor::Composer(c) => store.advance_composer(source, c)?,
        }
        store.clear_quarantine(source, self)
    }
}

/// The single API-client capability the cycle needs: POST one envelope. Behind a trait so the cycle
/// tests against scripted responses with no network; the real [`CollectorApiClient`] implements it by
/// delegating to its inherent `ingest`.
// `async fn` in a trait warns that callers can't add a `Send` bound on the returned future. The cycle
// is generic over `C` and awaited on the embedder's own runtime, never spawned across threads at this
// seam, so the missing bound is intended. If a future embedder spawns the cycle on a multi-threaded
// runtime, revisit this (switch to an `impl Future + Send` return) rather than widening it silently.
#[allow(async_fn_in_trait)]
pub trait IngestClient {
    async fn ingest(
        &self,
        envelope: &AgentIngestEnvelope,
        cancel: Option<&CancellationToken>,
    ) -> IngestResult;
}

impl IngestClient for CollectorApiClient {
    async fn ingest(
        &self,
        envelope: &AgentIngestEnvelope,
        cancel: Option<&CancellationToken>,
    ) -> IngestResult {
        CollectorApiClient::ingest(self, envelope, cancel).await
    }
}

/// One session's work for a cycle. The source is the cycle's (carried on [`BatchMeta`]); a unit holds
/// the parsed, redacted session facts to batch, the identity context stamped onto every fact, and the
/// cursor to persist **iff** every POST carrying its facts is accepted.
pub struct SyncUnit {
    pub facts: AgentIngestFacts,
    pub ctx: SessionContext,
    /// The source-shaped watermark *after* this batch — committed only on `Ok`. A file's
    /// mtime/offset/head-hash for JSONL sources, a composer's bubble-count/newest-timestamp for Cursor.
    pub next_cursor: UnitCursor,
}

impl SyncUnit {
    /// Build a [`SyncUnit`] from raw transcript records, dropping the records once facts are emitted.
    pub fn from_records(
        source: AgentSource,
        records: &[Value],
        ctx: SessionContext,
        next_cursor: UnitCursor,
    ) -> Self {
        let facts = session_facts(source, records, &ctx);
        Self {
            facts,
            ctx,
            next_cursor,
        }
    }
}

/// The outcome of one [`run_sync_cycle`].
#[derive(Debug, Default)]
pub struct CycleReport {
    /// Units whose complete upload was accepted and whose cursor advanced.
    pub advanced: u32,
    /// Units whose POST failed; their cursors were left untouched for the next cycle.
    pub failed: u32,
    /// The first ingest error of the cycle, kept for logging and the handoff to the orchestrator.
    /// Errors of [`unconfirmed`](Self::unconfirmed) rejections are carried there instead.
    pub first_error: Option<IngestError>,
    /// Set when cancellation or a cycle-fatal error stopped the cycle before every unit was attempted.
    pub aborted_early: bool,
    /// Vendor session ids of units quarantined this cycle. Each is reported once: later cycles skip
    /// the unit silently until its file or the parser version changes.
    pub quarantined: Vec<String>,
    /// Units skipped because an earlier cycle quarantined them in their current state.
    pub skipped_quarantined: u32,
    /// Units rejected alone by a `400` that named no session while nothing else in this cycle was
    /// accepted. They count in `failed`; the caller may quarantine them once another cycle of the same
    /// pass is accepted, which shows the rejection was about the data, not the client or server.
    pub unconfirmed: Vec<UnconfirmedRejection>,
    /// Set when the server shed load (`429` or `503 enqueue_failed`); the embedder should back off.
    pub throttled: bool,
    /// The server's requested `Retry-After` for that back-off, when it sent one.
    pub retry_after: Option<Duration>,
    /// Reason and category codes of the cycle's first `400 invalid_envelope`, whether its unit was
    /// later quarantined or left failed. Codes only, never session ids or transcript text.
    pub invalid_envelope: Option<InvalidEnvelopeCause>,
}

/// A unit rejected without evidence that the rejection is about the unit; see
/// [`CycleReport::unconfirmed`].
#[derive(Debug)]
pub struct UnconfirmedRejection {
    pub vendor_session_id: String,
    pub cursor: UnitCursor,
    pub error: IngestError,
}

/// Whether an ingest error makes the rest of the cycle futile because it is not specific to one
/// envelope. A bad credential, a too-old client, an exhausted org rate limit, or a closed delivery
/// gate rejects every remaining POST too, so stop now and re-send next cycle.
fn is_cycle_fatal(err: &IngestError) -> bool {
    err.is_backoff()
        || matches!(
            err,
            IngestError::Unauthorized { .. } | IngestError::UpgradeRequired(_)
        )
}

/// How many sessions to pack into one ingest envelope, and how many envelopes to keep in flight.
///
/// The ingest path is built to absorb bursts (the Worker auth-claims-enqueues and a serverless queue
/// fans the heavy work out to the consumer), so the client must not throttle itself to one
/// round-trip per session. Batching collapses an N-session history backfill to ~N/`max_sessions`
/// POSTs; concurrency overlaps their network latency. Defaults are conservative enough to stay well
/// under the Worker's per-POST claim cap (1000 session_pks) and queue-message size, while turning a
/// thousand-session import from thousands of serial requests into tens of overlapped ones.
#[derive(Debug, Clone, Copy)]
pub struct SyncTuning {
    /// Max sessions merged into one envelope. Bounded well under the Worker's 1000-`session_pk` claim
    /// cap so one batch never exceeds it.
    pub max_sessions_per_batch: usize,
    /// Soft cap on an envelope's pre-gzip JSON size; a batch closes once adding the next session would
    /// exceed it, so a few huge sessions don't build a multi-MB request.
    pub max_batch_bytes: usize,
    /// Max envelopes POSTed concurrently. The work is network-wait, so this overlaps latency on the
    /// embedder's single task without needing `Send` futures or extra threads.
    pub max_concurrent_uploads: usize,
}

impl Default for SyncTuning {
    fn default() -> Self {
        Self {
            max_sessions_per_batch: 10,
            max_batch_bytes: 256 * 1024,
            max_concurrent_uploads: 2,
        }
    }
}

/// Run one sync cycle against `units` with default tuning. Advances a unit's cursor only after every
/// envelope carrying it is accepted.
pub async fn run_sync_cycle<C: IngestClient>(
    client: &C,
    store: &CursorStore,
    orchestrator: &mut Orchestrator,
    meta: &BatchMeta,
    units: &[SyncUnit],
    mint_batch_id: &mut dyn FnMut() -> String,
    cancel: Option<&CancellationToken>,
) -> Result<(CycleReport, Vec<Action>), CursorStoreError> {
    run_sync_cycle_tuned(
        client,
        store,
        orchestrator,
        meta,
        units,
        mint_batch_id,
        cancel,
        SyncTuning::default(),
    )
    .await
}

/// A unit the Worker rejected with a `400` when sent on its own, awaiting the end-of-cycle verdict.
struct Rejected {
    unit: usize,
    named: bool,
    error: IngestError,
}

/// Run one sync cycle, batching sessions into multi-session envelopes and POSTing up to
/// `tuning.max_concurrent_uploads` at once.
///
/// Sessions are grouped into batches under the session/byte budget (lazily, via [`BatchPreparer`]);
/// each batch's unit cursors advance together after all its POSTs return `2xx`. Fact cursors commit
/// immediately for each accepted envelope, including in unfinished batches dropped after a fatal
/// error in another batch or cancellation, so oversized units make progress. POSTs run
/// concurrently in a `FuturesUnordered` capped at `max_concurrent_uploads`, but that set is polled on
/// this one task, so cursor writes and report mutation stay single-threaded (the `CursorStore`'s
/// SQLite connection is not shared across tasks).
///
/// A `400` on a multi-unit batch is not that batch's verdict: one poisoned session would otherwise
/// strand every healthy session merged with it. The batch is split and re-sent in the same cycle,
/// sessions the `400` body names on their own and the rest together (or all individually when the
/// body names none). A unit rejected on its own is quarantined when the rejection is evidently about
/// that unit (the body names its session, or another envelope was accepted this cycle), so it stops
/// blocking pass completion; otherwise it counts as failed, because a `400` on every envelope points at
/// the client or server, not at the data.
///
/// A cycle-fatal error (bad credential, too-old client, shed load) stops draining the rest: every
/// remaining batch would hit the same wall. Unfinished batches keep their unit cursors unchanged
/// for the next cycle, while their already accepted fact cursors remain committed.
#[allow(clippy::too_many_arguments)]
pub async fn run_sync_cycle_tuned<C: IngestClient>(
    client: &C,
    store: &CursorStore,
    orchestrator: &mut Orchestrator,
    meta: &BatchMeta,
    units: &[SyncUnit],
    mint_batch_id: &mut dyn FnMut() -> String,
    cancel: Option<&CancellationToken>,
    tuning: SyncTuning,
) -> Result<(CycleReport, Vec<Action>), CursorStoreError> {
    let result = drain(client, store, meta, units, mint_batch_id, cancel, tuning).await;
    let report = match result {
        Ok(report) => report,
        // A cursor-store failure is terminal; drive the orchestrator to its failed state first so it
        // can't stay stuck in `Syncing` when the caller tears down. Un-advanced cursors re-send next
        // cycle.
        Err(err) => {
            orchestrator.apply(Trigger::JobFailed);
            return Err(err);
        }
    };

    // A cancelled cycle has no failures yet did not finish its work, so it must not report success:
    // `JobSucceeded` would return the orchestrator to `Watching` as if the batch were drained. Any
    // failure or early abort (cancellation or a cycle-fatal error) is `JobFailed`; the un-advanced
    // cursors mean those files re-send once watching resumes. A quarantined unit is not a failure.
    let trigger = if report.failed == 0 && !report.aborted_early {
        Trigger::JobSucceeded
    } else {
        Trigger::JobFailed
    };
    let actions = orchestrator.apply(trigger);
    Ok((report, actions))
}

async fn drain<C: IngestClient>(
    client: &C,
    store: &CursorStore,
    meta: &BatchMeta,
    units: &[SyncUnit],
    mint_batch_id: &mut dyn FnMut() -> String,
    cancel: Option<&CancellationToken>,
    tuning: SyncTuning,
) -> Result<CycleReport, CursorStoreError> {
    use futures_util::stream::{FuturesUnordered, StreamExt};

    let mut report = CycleReport::default();
    // A token already cancelled before we start must POST nothing, but still counts as an early abort
    // if there was work to do (so the cycle fails the job rather than reporting a clean drain).
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        report.aborted_early = !units.is_empty();
        return Ok(report);
    }

    let concurrency = tuning.max_concurrent_uploads.max(1);
    let mut inflight = FuturesUnordered::new();
    let mut pending = BatchPreparer::new(meta, units, mint_batch_id, tuning);
    let mut rejected: Vec<Rejected> = Vec::new();
    // Keyed by each batch's oldest unit. Units arrive in file-modification order, so launching the
    // lowest key first sends older copies of a fact before newer ones.
    let mut held: BTreeMap<usize, PreparedBatch> = BTreeMap::new();

    loop {
        // Refill every free slot: a split `400` batch can queue several retry groups at once. Retry
        // groups go first; an ordered batch is held until nothing is in flight and no retry remains,
        // because a retry may carry the older copy it replaces. Nothing new is prepared meanwhile.
        while inflight.len() < concurrency {
            let next = if !held.is_empty() && !pending.has_retries() {
                if !inflight.is_empty() {
                    break;
                }
                held.pop_first().map(|(_, batch)| batch)
            } else {
                pending.next_batch(store)?
            };
            let Some(batch) = next else {
                break;
            };
            if batch.after_inflight && (!inflight.is_empty() || pending.has_retries()) {
                held.insert(batch.oldest_unit(), batch);
                continue;
            }
            inflight.push(post_batch(client, store, meta.source, batch, cancel));
        }
        let Some(completed) = inflight.next().await else {
            break;
        };
        let (batch_units, result) = completed?;
        match result {
            Ok(_) => {
                for &index in &batch_units {
                    units[index].next_cursor.advance(store, meta.source)?;
                }
                report.advanced += batch_units.len() as u32;
            }
            Err(IngestError::InvalidEnvelope(detail)) => {
                report
                    .invalid_envelope
                    .get_or_insert_with(|| detail.cause());
                let named = |index: &usize| {
                    detail
                        .vendor_session_ids
                        .contains(&units[*index].ctx.vendor_session_id)
                };
                if let [unit] = batch_units[..] {
                    rejected.push(Rejected {
                        unit,
                        named: named(&unit),
                        error: IngestError::InvalidEnvelope(detail),
                    });
                } else {
                    let (suspects, rest): (Vec<usize>, Vec<usize>) =
                        batch_units.iter().partition(|index| named(index));
                    if suspects.is_empty() || rest.is_empty() {
                        batch_units.iter().for_each(|&u| pending.requeue(vec![u]));
                    } else {
                        pending.requeue(rest);
                        suspects.into_iter().for_each(|u| pending.requeue(vec![u]));
                    }
                }
            }
            Err(err) => {
                report.failed += batch_units.len() as u32;
                let fatal = is_cycle_fatal(&err);
                if err.is_backoff() {
                    report.throttled = true;
                    report.retry_after = report.retry_after.max(err.retry_after());
                }
                report.first_error.get_or_insert(err);
                if fatal {
                    // Stop launching new POSTs; remaining batches' cursors stay put for next cycle.
                    report.aborted_early = true;
                    break;
                }
            }
        }
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            report.aborted_early = true;
            break;
        }
    }
    // Batches never launched (because a fatal error / cancellation stopped the drain) are simply not
    // counted: their cursors were never advanced, so they re-send next cycle. `aborted_early` already
    // records that the cycle did not finish its work.
    drop(inflight);
    report.skipped_quarantined = pending.skipped_quarantined;

    let endpoint_accepted_this_cycle = report.advanced > 0;
    for rejection in rejected {
        let unit = &units[rejection.unit];
        if rejection.named || endpoint_accepted_this_cycle {
            store.quarantine_unit(meta.source, &unit.next_cursor)?;
            report.quarantined.push(unit.ctx.vendor_session_id.clone());
        } else {
            report.failed += 1;
            report.unconfirmed.push(UnconfirmedRejection {
                vendor_session_id: unit.ctx.vendor_session_id.clone(),
                cursor: unit.next_cursor.clone(),
                error: rejection.error,
            });
        }
    }
    Ok(report)
}

/// These futures are polled only on the cycle task. Commit each acknowledgment before another await
/// so dropping an unfinished upload cannot discard accepted progress. No POSTs run after drop.
/// Consumes each envelope as it completes so serialized facts do not linger across later POSTs.
async fn post_batch<C: IngestClient>(
    client: &C,
    store: &CursorStore,
    source: AgentSource,
    batch: PreparedBatch,
    cancel: Option<&CancellationToken>,
) -> Result<(Vec<usize>, IngestResult), CursorStoreError> {
    let PreparedBatch {
        envelopes, units, ..
    } = batch;
    let mut accepted = None;
    for envelope in envelopes {
        match client.ingest(&envelope.envelope, cancel).await {
            Ok(result) => {
                store.advance_facts(source, &envelope.fact_cursors)?;
                accepted = Some(result);
            }
            Err(error) => return Ok((units, Err(error))),
        }
    }
    Ok((
        units,
        Ok(accepted.expect("a prepared batch always has an envelope")),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fact_batches::serialized_facts_bytes;
    use collector_api_client::error::IngestOk;
    use collector_api_client::InvalidEnvelopeDetail;
    use collector_contracts::AgentSource;
    use serde_json::json;
    use std::cell::{Cell, RefCell};
    use std::collections::{HashSet, VecDeque};

    /// An [`IngestClient`] that returns a scripted sequence of results and counts its calls, so a test
    /// can assert exactly how many POSTs the cycle made.
    struct MockClient {
        scripted: RefCell<VecDeque<IngestResult>>,
        calls: Cell<u32>,
        envelopes: RefCell<Vec<AgentIngestEnvelope>>,
    }

    impl MockClient {
        fn new(results: impl IntoIterator<Item = IngestResult>) -> Self {
            Self {
                scripted: RefCell::new(results.into_iter().collect()),
                calls: Cell::new(0),
                envelopes: RefCell::new(Vec::new()),
            }
        }
    }

    impl IngestClient for MockClient {
        async fn ingest(
            &self,
            envelope: &AgentIngestEnvelope,
            _cancel: Option<&CancellationToken>,
        ) -> IngestResult {
            self.calls.set(self.calls.get() + 1);
            self.envelopes.borrow_mut().push(envelope.clone());
            // The borrow is released before this returns; nothing holds it across an `.await`, so the
            // single-threaded test runtime never sees an overlapping borrow.
            self.scripted
                .borrow_mut()
                .pop_front()
                .expect("mock ingest called more times than scripted")
        }
    }

    fn ok() -> IngestResult {
        Ok(IngestOk {
            sessions: 1,
            skipped_conflict: 0,
        })
    }

    fn meta() -> BatchMeta {
        BatchMeta {
            source: AgentSource::Claude,
            desktop_version: "1.0.0".to_string(),
            parser_version: "0.1.0".to_string(),
        }
    }

    fn unit(path: &str) -> SyncUnit {
        SyncUnit {
            facts: AgentIngestFacts::default(),
            ctx: SessionContext::default(),
            next_cursor: UnitCursor::File(FileCursor {
                file_path: path.to_string(),
                mtime_ms: 1.0,
                byte_offset: 10,
                content_hash_head: "h".to_string(),
            }),
        }
    }

    fn message_unit(path: &str, model: &str) -> SyncUnit {
        let mut ctx = SessionContext {
            parent_vendor_session_id: String::new(),
            vendor_session_id: path.to_string(),
            vendor_started_at: Some(1_778_964_000_000),
            ..SessionContext::default()
        };
        ctx.normalized_git_remote = "github.com/acme/app".to_string();
        let records = vec![json!({
            "type": "assistant",
            "timestamp": "2026-05-25T23:37:23.355Z",
            "message": {
                "id": "msg_1",
                "model": model,
                "role": "assistant",
                "content": [{ "type": "text", "text": "hello" }],
                "usage": {
                    "input_tokens": 10,
                    "output_tokens": 20,
                    "cache_read_input_tokens": 0,
                    "cache_creation_input_tokens": 0
                }
            }
        })];
        SyncUnit::from_records(
            AgentSource::Claude,
            &records,
            ctx,
            UnitCursor::File(FileCursor {
                file_path: path.to_string(),
                mtime_ms: 1.0,
                byte_offset: 10,
                content_hash_head: "h".to_string(),
            }),
        )
    }

    fn multi_message_unit(path: &str, count: usize, model: &str) -> SyncUnit {
        let mut ctx = SessionContext {
            parent_vendor_session_id: String::new(),
            vendor_session_id: path.to_string(),
            vendor_started_at: Some(1_778_964_000_000),
            ..SessionContext::default()
        };
        ctx.normalized_git_remote = "github.com/acme/app".to_string();
        let records: Vec<Value> = (0..count)
            .map(|index| {
                json!({
                    "type": "assistant",
                    "timestamp": "2026-05-25T23:37:23.355Z",
                    "message": {
                        "id": format!("msg_{index}"),
                        "model": model,
                        "role": "assistant",
                        "content": [{ "type": "text", "text": "hello" }],
                        "usage": {
                            "input_tokens": 10,
                            "output_tokens": 20,
                            "cache_read_input_tokens": 0,
                            "cache_creation_input_tokens": 0
                        }
                    }
                })
            })
            .collect();
        SyncUnit::from_records(
            AgentSource::Claude,
            &records,
            ctx,
            UnitCursor::File(FileCursor {
                file_path: path.to_string(),
                mtime_ms: 1.0,
                byte_offset: 10,
                content_hash_head: "h".to_string(),
            }),
        )
    }

    fn tool_unit(path: &str, tool_ids: &[&str]) -> SyncUnit {
        let mut ctx = SessionContext {
            parent_vendor_session_id: String::new(),
            vendor_session_id: path.to_string(),
            vendor_started_at: Some(1_778_964_000_000),
            ..SessionContext::default()
        };
        ctx.normalized_git_remote = "github.com/acme/app".to_string();
        let mut content = vec![json!({ "type": "text", "text": "hello" })];
        content.extend(tool_ids.iter().map(|id| {
            json!({
                "type": "tool_use",
                "id": id,
                "name": "Bash",
                "input": { "command": "git status" }
            })
        }));
        let records = vec![json!({
            "type": "assistant",
            "timestamp": "2026-05-25T23:37:23.355Z",
            "message": {
                "id": "msg_1",
                "model": "claude-opus-4-7",
                "role": "assistant",
                "content": content,
                "usage": {
                    "input_tokens": 10,
                    "output_tokens": 20,
                    "cache_read_input_tokens": 0,
                    "cache_creation_input_tokens": 0
                }
            }
        })];
        SyncUnit::from_records(
            AgentSource::Claude,
            &records,
            ctx,
            UnitCursor::File(FileCursor {
                file_path: path.to_string(),
                mtime_ms: 1.0,
                byte_offset: 10,
                content_hash_head: "h".to_string(),
            }),
        )
    }

    /// A Cursor-source unit committing a per-composer watermark, to exercise the [`UnitCursor::Composer`]
    /// advance path through the same cycle.
    fn composer_unit(composer_id: &str) -> SyncUnit {
        SyncUnit {
            facts: AgentIngestFacts::default(),
            ctx: SessionContext::default(),
            next_cursor: UnitCursor::Composer(ComposerCursor {
                composer_id: composer_id.to_string(),
                bubble_count: 3,
                max_created_at: 1_700_000_000_000,
                content_hash: Some("sha256:composer".to_string()),
            }),
        }
    }

    fn syncing_orchestrator() -> Orchestrator {
        let mut o = Orchestrator::new();
        o.apply(Trigger::Resume);
        o.apply(Trigger::SyncNow);
        assert_eq!(o.state(), OrchestratorState::Syncing);
        o
    }

    use crate::orchestrator::OrchestratorState;

    fn counter() -> impl FnMut() -> String {
        let mut n = 0u32;
        move || {
            n += 1;
            format!("batch-{n}")
        }
    }

    #[tokio::test]
    async fn accepted_unit_advances_its_cursor_and_completes_the_job() {
        let client = MockClient::new([ok()]);
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut orch = syncing_orchestrator();
        let mut mint = counter();

        let (report, actions) = run_sync_cycle(
            &client,
            &store,
            &mut orch,
            &meta(),
            &[unit("/a.jsonl")],
            &mut mint,
            None,
        )
        .await
        .unwrap();

        assert_eq!(report.advanced, 1);
        assert_eq!(report.failed, 0);
        assert!(store
            .get(AgentSource::Claude, "/a.jsonl")
            .unwrap()
            .is_some());
        // JobSucceeded returns Syncing -> Watching with no follow-up actions.
        assert_eq!(orch.state(), OrchestratorState::Watching);
        assert!(actions.is_empty());
    }

    #[tokio::test]
    async fn an_accepted_cursor_composer_unit_advances_its_composer_watermark() {
        // The same cycle drives the Cursor SQLite source: an accepted composer unit commits a
        // ComposerCursor via the UnitCursor::Composer arm, not a FileCursor.
        let client = MockClient::new([ok()]);
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut orch = syncing_orchestrator();
        let mut mint = counter();
        let meta = BatchMeta {
            source: AgentSource::Cursor,
            desktop_version: "1.0.0".to_string(),
            parser_version: "0.1.0".to_string(),
        };

        let (report, _) = run_sync_cycle(
            &client,
            &store,
            &mut orch,
            &meta,
            &[composer_unit("comp-1")],
            &mut mint,
            None,
        )
        .await
        .unwrap();

        assert_eq!(report.advanced, 1);
        let stored = store
            .get_composer(AgentSource::Cursor, "comp-1")
            .unwrap()
            .expect("composer cursor advanced on 2xx");
        assert_eq!(stored.bubble_count, 3);
        assert_eq!(stored.max_created_at, 1_700_000_000_000);
    }

    #[tokio::test]
    async fn failed_unit_leaves_its_cursor_untouched_and_fails_the_job() {
        let client = MockClient::new([Err(IngestError::InternalError)]);
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut orch = syncing_orchestrator();
        let mut mint = counter();

        let (report, actions) = run_sync_cycle(
            &client,
            &store,
            &mut orch,
            &meta(),
            &[unit("/a.jsonl")],
            &mut mint,
            None,
        )
        .await
        .unwrap();

        assert_eq!(report.advanced, 0);
        assert_eq!(report.failed, 1);
        assert!(store
            .get(AgentSource::Claude, "/a.jsonl")
            .unwrap()
            .is_none());
        // JobFailed drives Syncing -> Error and tears the watcher down.
        assert_eq!(orch.state(), OrchestratorState::Error);
        assert_eq!(actions, vec![Action::StopWatching]);
    }

    #[tokio::test]
    async fn a_unit_that_failed_then_succeeds_next_cycle_advances() {
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut mint = counter();

        // Cycle 1: the POST fails, so nothing is committed.
        let c1 = MockClient::new([Err(IngestError::EnqueueFailed { retry_after: None })]);
        let mut o1 = syncing_orchestrator();
        run_sync_cycle(
            &c1,
            &store,
            &mut o1,
            &meta(),
            &[unit("/a.jsonl")],
            &mut mint,
            None,
        )
        .await
        .unwrap();
        assert!(store
            .get(AgentSource::Claude, "/a.jsonl")
            .unwrap()
            .is_none());

        // Cycle 2: the same file is re-sent and accepted, so the cursor moves.
        let c2 = MockClient::new([ok()]);
        let mut o2 = syncing_orchestrator();
        let (report, _) = run_sync_cycle(
            &c2,
            &store,
            &mut o2,
            &meta(),
            &[unit("/a.jsonl")],
            &mut mint,
            None,
        )
        .await
        .unwrap();
        assert_eq!(report.advanced, 1);
        assert!(store
            .get(AgentSource::Claude, "/a.jsonl")
            .unwrap()
            .is_some());
    }

    #[tokio::test]
    async fn accepted_facts_are_not_reposted_from_the_same_local_state() {
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut mint = counter();
        let unit = message_unit("/a.jsonl", "claude-opus-4-7");

        let first = MockClient::new([ok()]);
        let mut o1 = syncing_orchestrator();
        run_sync_cycle(
            &first,
            &store,
            &mut o1,
            &meta(),
            std::slice::from_ref(&unit),
            &mut mint,
            None,
        )
        .await
        .unwrap();
        assert_eq!(first.envelopes.borrow()[0].facts.messages.len(), 1);

        let second = MockClient::new([ok()]);
        let mut o2 = syncing_orchestrator();
        run_sync_cycle(
            &second,
            &store,
            &mut o2,
            &meta(),
            std::slice::from_ref(&unit),
            &mut mint,
            None,
        )
        .await
        .unwrap();
        assert_eq!(second.envelopes.borrow()[0].facts.messages.len(), 0);
    }

    #[tokio::test]
    async fn changed_fact_content_with_the_same_identity_is_reposted() {
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut mint = counter();

        let first = MockClient::new([ok()]);
        let mut o1 = syncing_orchestrator();
        run_sync_cycle(
            &first,
            &store,
            &mut o1,
            &meta(),
            &[message_unit("/a.jsonl", "claude-opus-4-7")],
            &mut mint,
            None,
        )
        .await
        .unwrap();

        let changed = MockClient::new([ok()]);
        let mut o2 = syncing_orchestrator();
        run_sync_cycle(
            &changed,
            &store,
            &mut o2,
            &meta(),
            &[message_unit("/a.jsonl", "claude-haiku-4-5")],
            &mut mint,
            None,
        )
        .await
        .unwrap();
        assert_eq!(changed.envelopes.borrow()[0].facts.messages.len(), 1);
    }

    #[tokio::test]
    async fn incremental_non_message_facts_keep_the_original_attribution() {
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut mint = counter();
        let initial_unit = tool_unit("/a.jsonl", &["tool-1"]);
        let initial = MockClient::new([ok()]);
        let mut first_orchestrator = syncing_orchestrator();
        run_sync_cycle(
            &initial,
            &store,
            &mut first_orchestrator,
            &meta(),
            std::slice::from_ref(&initial_unit),
            &mut mint,
            None,
        )
        .await
        .unwrap();
        let attribution = initial.envelopes.borrow()[0].facts.messages[0].clone();

        let appended_unit = tool_unit("/a.jsonl", &["tool-1", "tool-2"]);
        let appended = MockClient::new([ok()]);
        let mut second_orchestrator = syncing_orchestrator();
        run_sync_cycle(
            &appended,
            &store,
            &mut second_orchestrator,
            &meta(),
            std::slice::from_ref(&appended_unit),
            &mut mint,
            None,
        )
        .await
        .unwrap();
        {
            let appended_envelopes = appended.envelopes.borrow();
            assert_eq!(appended_envelopes[0].facts.messages, vec![attribution]);
            assert_eq!(appended_envelopes[0].facts.tool_events.len(), 1);
            assert_eq!(
                appended_envelopes[0].facts.tool_events[0]
                    .tool_use_id
                    .as_deref(),
                Some("tool-2")
            );

            let initial_envelopes = initial.envelopes.borrow();
            let unique_messages: HashSet<_> = initial_envelopes
                .iter()
                .chain(appended_envelopes.iter())
                .flat_map(|envelope| envelope.facts.messages.iter())
                .map(|message| {
                    (
                        message.vendor_session_id.clone(),
                        message.vendor_message_id.clone(),
                    )
                })
                .collect();
            assert_eq!(unique_messages.len(), 1);
        }

        let unchanged = MockClient::new([ok()]);
        let mut third_orchestrator = syncing_orchestrator();
        run_sync_cycle(
            &unchanged,
            &store,
            &mut third_orchestrator,
            &meta(),
            &[appended_unit],
            &mut mint,
            None,
        )
        .await
        .unwrap();
        assert!(unchanged.envelopes.borrow()[0].facts.messages.is_empty());
        assert!(unchanged.envelopes.borrow()[0].facts.tool_events.is_empty());
    }

    /// One session per envelope, one POST at a time — reproduces the pre-batching contract so the
    /// per-session failure-isolation and fatal-stop semantics can be asserted deterministically.
    fn serial_tuning() -> SyncTuning {
        SyncTuning {
            max_sessions_per_batch: 1,
            max_batch_bytes: usize::MAX,
            max_concurrent_uploads: 1,
        }
    }

    #[tokio::test]
    async fn a_per_envelope_failure_does_not_strand_the_rest_of_the_batch() {
        let client = MockClient::new([ok(), Err(IngestError::InternalError), ok()]);
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut orch = syncing_orchestrator();
        let mut mint = counter();

        let units = [unit("/a.jsonl"), unit("/b.jsonl"), unit("/c.jsonl")];
        // One-session batches so a single envelope's failure isolates to its own cursor.
        let (report, actions) = run_sync_cycle_tuned(
            &client,
            &store,
            &mut orch,
            &meta(),
            &units,
            &mut mint,
            None,
            serial_tuning(),
        )
        .await
        .unwrap();

        assert_eq!(client.calls.get(), 3); // every unit was attempted
        assert_eq!(report.advanced, 2);
        assert_eq!(report.failed, 1);
        assert!(!report.aborted_early);
        assert!(store
            .get(AgentSource::Claude, "/a.jsonl")
            .unwrap()
            .is_some());
        assert!(store
            .get(AgentSource::Claude, "/b.jsonl")
            .unwrap()
            .is_none());
        assert!(store
            .get(AgentSource::Claude, "/c.jsonl")
            .unwrap()
            .is_some());
        // Any failure fails the job: Syncing -> Error, tearing the watcher down.
        assert_eq!(orch.state(), OrchestratorState::Error);
        assert_eq!(actions, vec![Action::StopWatching]);
    }

    #[tokio::test]
    async fn a_cycle_fatal_error_stops_before_attempting_the_rest() {
        let client = MockClient::new([
            Err(IngestError::Unauthorized {
                reason: "revoked".to_string(),
            }),
            ok(),
        ]);
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut orch = syncing_orchestrator();
        let mut mint = counter();

        let units = [unit("/a.jsonl"), unit("/b.jsonl")];
        // Serial tuning (one in flight) so the fatal first POST deterministically stops the second.
        let (report, _) = run_sync_cycle_tuned(
            &client,
            &store,
            &mut orch,
            &meta(),
            &units,
            &mut mint,
            None,
            serial_tuning(),
        )
        .await
        .unwrap();

        assert_eq!(client.calls.get(), 1); // the second unit was never POSTed
        assert_eq!(report.advanced, 0);
        assert_eq!(report.failed, 1);
        assert!(report.aborted_early);
        assert!(store
            .get(AgentSource::Claude, "/b.jsonl")
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn a_cancelled_token_stops_the_cycle_before_any_post() {
        let client = MockClient::new([ok()]);
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut orch = syncing_orchestrator();
        let mut mint = counter();
        let token = CancellationToken::new();
        token.cancel();

        let (report, actions) = run_sync_cycle(
            &client,
            &store,
            &mut orch,
            &meta(),
            &[unit("/a.jsonl")],
            &mut mint,
            Some(&token),
        )
        .await
        .unwrap();

        assert_eq!(client.calls.get(), 0);
        assert!(report.aborted_early);
        assert_eq!(report.advanced, 0);
        // A cancelled cycle is not a success: it fails the job rather than returning to Watching.
        assert_eq!(orch.state(), OrchestratorState::Error);
        assert_eq!(actions, vec![Action::StopWatching]);
    }

    #[tokio::test]
    async fn default_batching_merges_many_sessions_into_one_post_and_advances_all_cursors() {
        // Three sessions, default tuning → one envelope, one POST, all three cursors
        // advanced on the single 2xx. This is the throughput win: N sessions are not N round-trips.
        let client = MockClient::new([ok()]);
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut orch = syncing_orchestrator();
        let mut mint = counter();

        let units = [unit("/a.jsonl"), unit("/b.jsonl"), unit("/c.jsonl")];
        let (report, _) =
            run_sync_cycle(&client, &store, &mut orch, &meta(), &units, &mut mint, None)
                .await
                .unwrap();

        assert_eq!(client.calls.get(), 1, "all sessions rode one batched POST");
        assert_eq!(
            report.advanced, 3,
            "every batched session's cursor advanced"
        );
        assert_eq!(report.failed, 0);
        for p in ["/a.jsonl", "/b.jsonl", "/c.jsonl"] {
            assert!(store.get(AgentSource::Claude, p).unwrap().is_some());
        }
    }

    #[tokio::test]
    async fn batching_uses_serialized_fact_size_to_split_large_sessions() {
        let client = MockClient::new([ok(), ok()]);
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut orch = syncing_orchestrator();
        let mut mint = counter();
        let large_model = "m".repeat(3_000);

        let units = [
            message_unit("/a.jsonl", &large_model),
            message_unit("/b.jsonl", &large_model),
        ];
        let tuning = SyncTuning {
            max_sessions_per_batch: 200,
            max_batch_bytes: 2_000,
            max_concurrent_uploads: 2,
        };
        let (report, _) = run_sync_cycle_tuned(
            &client,
            &store,
            &mut orch,
            &meta(),
            &units,
            &mut mint,
            None,
            tuning,
        )
        .await
        .unwrap();

        assert_eq!(client.calls.get(), 2, "large serialized facts split");
        assert_eq!(report.advanced, 2);
        assert_eq!(report.failed, 0);
    }

    #[tokio::test]
    async fn split_session_commits_accepted_facts_and_retries_only_remaining_facts() {
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut mint = counter();
        let model = "m".repeat(1_000);
        let unit = multi_message_unit("/large.jsonl", 7, &model);
        let sizing_unit = multi_message_unit("/sizing.jsonl", 2, &model);
        let two_message_facts = &sizing_unit.facts;
        let tuning = SyncTuning {
            max_sessions_per_batch: 10,
            max_batch_bytes: serialized_facts_bytes(two_message_facts),
            max_concurrent_uploads: 1,
        };

        let probe_store = CursorStore::open_in_memory("probe-org").unwrap();
        let probe = MockClient::new(std::iter::repeat_with(ok).take(20));
        let mut probe_orchestrator = syncing_orchestrator();
        run_sync_cycle_tuned(
            &probe,
            &probe_store,
            &mut probe_orchestrator,
            &meta(),
            std::slice::from_ref(&unit),
            &mut mint,
            None,
            tuning,
        )
        .await
        .unwrap();
        let part_count = probe.calls.get() as usize;
        assert!(part_count > 2);

        let first = MockClient::new([
            ok(),
            ok(),
            Err(IngestError::EnqueueFailed {
                retry_after: Some(Duration::from_secs(60)),
            }),
        ]);
        let mut first_orchestrator = syncing_orchestrator();
        let (first_report, _) = run_sync_cycle_tuned(
            &first,
            &store,
            &mut first_orchestrator,
            &meta(),
            std::slice::from_ref(&unit),
            &mut mint,
            None,
            tuning,
        )
        .await
        .unwrap();

        assert_eq!(first_report.advanced, 0);
        assert_eq!(first_report.failed, 1);
        assert_eq!(first.calls.get(), 3);
        assert!(first_report.throttled);
        assert_eq!(first_report.retry_after, Some(Duration::from_secs(60)));
        assert!(first_report.aborted_early);
        assert!(matches!(
            first_report.first_error,
            Some(IngestError::EnqueueFailed { .. })
        ));
        assert!(store
            .get(AgentSource::Claude, "/large.jsonl")
            .unwrap()
            .is_none());
        let original_facts = unit.facts.clone();
        let accepted_messages: HashSet<_> = first.envelopes.borrow()[..2]
            .iter()
            .flat_map(|envelope| envelope.facts.messages.iter().cloned())
            .map(|message| message.vendor_message_id.unwrap())
            .collect();
        let remaining_messages: Vec<_> = original_facts
            .messages
            .iter()
            .filter(|message| {
                !accepted_messages.contains(message.vendor_message_id.as_ref().unwrap())
            })
            .cloned()
            .collect();
        assert!(accepted_messages.len() > 1);
        assert!(!remaining_messages.is_empty());
        assert_eq!(
            store
                .filter_unsent_facts(AgentSource::Claude, original_facts.clone())
                .unwrap()
                .0
                .messages,
            remaining_messages,
            "only facts in failed or unsent envelopes remain pending"
        );

        let second = MockClient::new(std::iter::repeat_with(ok).take(20));
        let mut second_orchestrator = syncing_orchestrator();
        let (second_report, _) = run_sync_cycle_tuned(
            &second,
            &store,
            &mut second_orchestrator,
            &meta(),
            std::slice::from_ref(&unit),
            &mut mint,
            None,
            tuning,
        )
        .await
        .unwrap();

        assert_eq!(second_report.advanced, 1);
        assert_eq!(second_report.failed, 0);
        assert!(second.calls.get() > 1);
        assert!(second.calls.get() < part_count as u32);
        assert!(!second_report.throttled);
        assert!(!second_report.aborted_early);
        assert_eq!(
            store.get(AgentSource::Claude, "/large.jsonl").unwrap(),
            match &unit.next_cursor {
                UnitCursor::File(cursor) => Some(cursor.clone()),
                _ => unreachable!(),
            }
        );
        assert!(store
            .filter_unsent_facts(AgentSource::Claude, original_facts.clone())
            .unwrap()
            .0
            .messages
            .is_empty());

        let envelopes = second.envelopes.borrow();
        let batch_ids: HashSet<_> = envelopes
            .iter()
            .map(|envelope| envelope.batch.collector_batch_id.as_str())
            .collect();
        assert_eq!(batch_ids.len(), envelopes.len());
        assert!(envelopes
            .iter()
            .all(|envelope| { serialized_facts_bytes(&envelope.facts) <= tuning.max_batch_bytes }));
        let first_envelopes = first.envelopes.borrow();
        let message_ids: HashSet<_> = first_envelopes[..2]
            .iter()
            .chain(envelopes.iter())
            .flat_map(|envelope| envelope.facts.messages.iter())
            .filter_map(|message| message.vendor_message_id.as_deref())
            .collect();
        assert_eq!(message_ids.len(), 7, "every original fact was preserved");
        assert!(envelopes.iter().all(|envelope| {
            envelope.facts.messages.first() == original_facts.messages.first()
        }));
        let retried_ids: HashSet<_> = envelopes
            .iter()
            .flat_map(|envelope| envelope.facts.messages.iter())
            .filter_map(|message| message.vendor_message_id.clone())
            .collect();
        let expected_retry_ids: HashSet<_> = remaining_messages
            .iter()
            .chain(original_facts.messages.iter().take(1))
            .filter_map(|message| message.vendor_message_id.clone())
            .collect();
        assert_eq!(retried_ids, expected_retry_ids);
    }

    #[tokio::test]
    async fn cancellation_during_a_split_upload_keeps_accepted_facts_and_the_unit_pending() {
        struct CancellingClient(MockClient);

        impl IngestClient for CancellingClient {
            async fn ingest(
                &self,
                envelope: &AgentIngestEnvelope,
                cancel: Option<&CancellationToken>,
            ) -> IngestResult {
                if self.0.calls.get() == 1 {
                    cancel
                        .expect("cycle passes its cancellation token")
                        .cancel();
                }
                self.0.ingest(envelope, cancel).await
            }
        }

        let client = CancellingClient(MockClient::new([
            ok(),
            Err(IngestError::Transport(
                std::io::Error::other("request cancelled").into(),
            )),
        ]));
        let store = CursorStore::open_in_memory("org").unwrap();
        let unit = multi_message_unit("/large.jsonl", 3, "claude-opus-4-7");
        let original = unit.facts.clone();
        let mut orch = syncing_orchestrator();
        let token = CancellationToken::new();
        let (report, _) = run_sync_cycle_tuned(
            &client,
            &store,
            &mut orch,
            &meta(),
            std::slice::from_ref(&unit),
            &mut counter(),
            Some(&token),
            SyncTuning {
                max_batch_bytes: 1,
                ..serial_tuning()
            },
        )
        .await
        .unwrap();

        assert_eq!(client.0.calls.get(), 2);
        assert_eq!(report.advanced, 0);
        assert_eq!(report.failed, 1);
        assert!(report.aborted_early);
        assert!(!report.throttled);
        assert_eq!(orch.state(), OrchestratorState::Error);
        assert!(store
            .get(AgentSource::Claude, "/large.jsonl")
            .unwrap()
            .is_none());
        assert_eq!(
            store
                .filter_unsent_facts(AgentSource::Claude, original.clone())
                .unwrap()
                .0
                .messages,
            original.messages[1..]
        );
    }

    #[tokio::test]
    async fn a_batch_failure_strands_only_that_batch_not_a_concurrent_one() {
        // Two single-session batches, two in flight: the failing one strands only its own cursor; the
        // other still advances. Proves concurrent batches are independent and a non-fatal failure does
        // not abort the cycle.
        let client = MockClient::new([Err(IngestError::InternalError), ok()]);
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut orch = syncing_orchestrator();
        let mut mint = counter();

        let units = [unit("/a.jsonl"), unit("/b.jsonl")];
        let tuning = SyncTuning {
            max_sessions_per_batch: 1,
            max_batch_bytes: usize::MAX,
            max_concurrent_uploads: 2,
        };
        let (report, _) = run_sync_cycle_tuned(
            &client,
            &store,
            &mut orch,
            &meta(),
            &units,
            &mut mint,
            None,
            tuning,
        )
        .await
        .unwrap();

        assert_eq!(report.advanced, 1);
        assert_eq!(report.failed, 1);
        assert!(!report.aborted_early);
    }

    mod concurrent_abort;
    mod duplicate_retry;
    mod http_upload;
    mod isolation;
    mod partial_upload;
}
