// SPDX-License-Identifier: Apache-2.0
use super::super::tests::{cursor_store, fact_sync_config, request_json};
use super::super::{CursorBatches, CursorPass, ImportWindow, SourceReport, SyncRunOutcome};
use super::{commit_row, cursor_report, raw_response, spawn_http, CursorHarness, CYCLE_MS, NOW_MS};
use crate::cycle::CycleOutcome;
use collector_contracts::{AgentIngestEnvelope, AgentSource};
use collector_sync::{ComposerCursor, UnitCursor};
use rusqlite::Connection;
use serde_json::json;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

fn accepted() -> String {
    raw_response(
        202,
        "Accepted",
        r#"{"accepted":true,"sessions":1,"skipped_conflict":0}"#,
    )
}

fn sessions(raw: &[u8]) -> Vec<String> {
    let envelope: AgentIngestEnvelope = serde_json::from_str(&request_json(raw)).unwrap();
    envelope
        .facts
        .messages
        .into_iter()
        .map(|m| m.vendor_session_id)
        .collect()
}

fn add(h: &CursorHarness, id: &str, created: i64) {
    commit_row(
        &h.db,
        &format!("composerData:{id}"),
        json!({"createdAt":created}),
    );
    commit_row(
        &h.db,
        &format!("bubbleId:{id}:b"),
        json!({"bubbleId":"b","type":1,"createdAt":created,"text":"synthetic"}),
    );
}

#[tokio::test]
async fn upgrade_resumes_after_a_fatal_batch_without_repeating_the_accepted_prefix() {
    let mut h = CursorHarness::new().await;
    assert_eq!(cursor_report(&h.sync(0, false).await).advanced, 1);
    let mut store = cursor_store(h.state.path());
    let cutoff = store.cursor_db_read_cutoff_ms().unwrap();
    store.set_active_parser_version("0.3.0");
    let old = NOW_MS - 7 * 86_400_000;
    let expected: Vec<_> = (1..=34).map(|i| format!("s{i:02}")).collect();
    for id in &expected {
        add(&h, id, old);
        let cursor = ComposerCursor {
            composer_id: id.clone(),
            bubble_count: 1,
            max_created_at: old,
            content_hash: Some("legacy".into()),
        };
        if id == "s34" {
            store
                .quarantine_unit(AgentSource::Cursor, &UnitCursor::Composer(cursor))
                .unwrap();
        } else {
            store
                .advance_composer(AgentSource::Cursor, &cursor)
                .unwrap();
        }
    }
    add(&h, "unknown", old);

    // A sibling POST can still be queued after the 401 ends the pass. Keep its
    // endpoint's rejection policy fixed even after the retry starts.
    let sent = Arc::new(Mutex::new(Vec::new()));
    h.ingest_url = spawn_http({
        let sent = sent.clone();
        move |raw| {
            let ids = sessions(&raw);
            if ids.iter().any(|id| id.as_str() >= "s16") {
                return raw_response(401, "Unauthorized", r#"{"reason":"credential_revoked"}"#);
            }
            sent.lock().unwrap().extend(ids);
            accepted()
        }
    })
    .await;

    let failed = h.sync(1, false).await;
    let report = cursor_report(&failed);
    assert!(report.aborted_early);
    assert!(report.advanced > 0 && report.selected < expected.len());
    assert_eq!(store.last_complete_sync_at_ms().unwrap(), Some(NOW_MS));
    assert_eq!(store.cursor_db_read_cutoff_ms().unwrap(), cutoff);

    h.ingest_url = spawn_http({
        let sent = sent.clone();
        move |raw| {
            sent.lock().unwrap().extend(sessions(&raw));
            accepted()
        }
    })
    .await;
    let retried = h.sync(2, false).await;
    assert!(cursor_report(&retried).is_complete());
    assert_eq!(
        report.advanced + cursor_report(&retried).advanced,
        expected.len() as u32
    );
    assert!(store
        .get_composer(AgentSource::Cursor, "unknown")
        .unwrap()
        .is_none());
    assert_eq!(cursor_report(&h.sync(3, false).await).selected, 0);
    let mut sent = sent.lock().unwrap();
    sent.sort();
    assert_eq!(*sent, expected);
}

fn change_during_upload(db: &std::path::Path) {
    let conn = Connection::open(db).unwrap();
    conn.busy_timeout(std::time::Duration::ZERO).unwrap();
    conn.execute_batch(
        r#"BEGIN;
        UPDATE cursorDiskKV SET value='{"modelConfig":{"modelName":"updated-model"}}' WHERE key='composerData:updated';
        UPDATE cursorDiskKV SET value='{"bubbleId":"replacement","type":1,"text":"new"}' WHERE key='bubbleId:updated:b';
        DELETE FROM cursorDiskKV WHERE key IN ('composerData:vanished','bubbleId:vanished:b');
        INSERT INTO cursorDiskKV VALUES ('bubbleId:added:b','{"bubbleId":"b","type":1,"createdAt":"2026-05-26T23:00:00Z"}');
        UPDATE cursorDiskKV SET value='{"modelConfig":{"modelName":"changed"}}' WHERE key='composerData:c1';
        COMMIT;"#,
    ).unwrap();
    let busy: i64 = conn
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
        .unwrap();
    assert_eq!(busy, 0, "the HTTP request must not pin a WAL snapshot");
}

#[tokio::test]
async fn a_commit_during_upload_releases_the_wal_and_preserves_the_original_window() {
    let mut h = CursorHarness::new().await;
    for i in 0..15 {
        add(&h, &format!("d{i:02}"), NOW_MS);
    }
    add(&h, "updated", NOW_MS);
    add(&h, "vanished", NOW_MS);
    let writer = Connection::open(&h.db).unwrap();
    writer.execute_batch("PRAGMA journal_mode=WAL;").unwrap();
    let store = cursor_store(h.state.path());
    let requests = Arc::new(Mutex::new(Vec::new()));
    h.ingest_url = spawn_http({
        let db = h.db.clone();
        let requests = requests.clone();
        let mutated = AtomicBool::new(false);
        move |raw| {
            let envelope: AgentIngestEnvelope = serde_json::from_str(&request_json(&raw)).unwrap();
            let mut requests = requests.lock().unwrap();
            if !mutated.swap(true, Ordering::SeqCst) {
                change_during_upload(&db);
            }
            requests.extend(envelope.facts.messages);
            accepted()
        }
    })
    .await;
    let first = h.sync(0, false).await;
    assert!(!cursor_report(&first).is_complete());
    let cycle = CycleOutcome::from_run(&Ok(first));
    assert_eq!(cycle.error(), None);
    assert!(cycle.reached_ingest());
    assert_eq!(store.last_complete_sync_at_ms().unwrap(), None);
    assert_eq!(store.cursor_db_read_cutoff_ms().unwrap(), None);
    assert!(store
        .get_composer(AgentSource::Cursor, "vanished")
        .unwrap()
        .is_none());
    {
        let mut messages = requests.lock().unwrap();
        let updated = messages
            .iter()
            .find(|m| m.vendor_session_id == "updated")
            .unwrap();
        assert_eq!(updated.model, "updated-model");
        assert_eq!(updated.vendor_message_id.as_deref(), Some("replacement"));
        messages.clear();
    }
    let later = 7 * 86_400_000 / CYCLE_MS;
    let retry = h.sync(later, false).await;
    assert!(cursor_report(&retry).is_complete());
    assert_eq!(cursor_report(&retry).advanced, 2);
    let messages = requests.lock().unwrap();
    assert!(messages.iter().any(|m| m.vendor_session_id == "added"));
    assert!(messages
        .iter()
        .any(|m| m.vendor_session_id == "c1" && m.model == "changed"));
}

#[tokio::test]
async fn unrelated_cursor_writes_during_an_idle_pass_retry_quietly() {
    let h = CursorHarness::new().await;
    let store = cursor_store(h.state.path());
    let writer = Connection::open(&h.db).unwrap();
    writer
        .execute_batch("CREATE TABLE ItemTable (key TEXT)")
        .unwrap();
    let mut batches =
        CursorBatches::open(&h.db, ImportWindow::from_cutoff_ms(NOW_MS), false).unwrap();
    assert!(batches.next_batch(&store).unwrap().unwrap().is_empty());
    assert!(batches.next_batch(&store).unwrap().is_none());
    writer
        .execute_batch("INSERT INTO ItemTable VALUES ('ui')")
        .unwrap();
    let mut report = SourceReport::default();
    CursorPass {
        batches,
        read: None,
    }
    .finish(&mut report)
    .unwrap();
    assert!(!report.is_complete());
    let cycle = CycleOutcome::from_run(&Ok(SyncRunOutcome {
        reports: vec![(AgentSource::Cursor, report)],
        discovery_passes: 0,
        files_read: 0,
    }));
    assert_eq!(cycle.error(), None);
    assert!(cycle.reached_ingest());
}

#[tokio::test]
async fn an_unnamed_rejection_is_settled_against_acceptance_in_another_batch() {
    let mut h = CursorHarness::new().await;
    for i in 0..15 {
        add(&h, &format!("d{i:02}"), NOW_MS);
    }
    add(&h, "rejected", NOW_MS);
    h.ingest_url = spawn_http(|raw| {
        if sessions(&raw).iter().any(|id| id == "rejected") {
            raw_response(400, "Bad Request", r#"{"error":"invalid_envelope"}"#)
        } else {
            accepted()
        }
    })
    .await;
    let run = h.sync(0, false).await;
    let report = cursor_report(&run);
    assert_eq!(report.advanced, 16);
    assert_eq!(report.quarantined, ["rejected"]);
    assert!(report.is_complete());
}

#[tokio::test]
async fn a_later_read_failure_preserves_an_attributable_rejection_for_retry() {
    let mut h = CursorHarness::new().await;
    // c1 and d00..d14 fill the accepted batch. Only "rejected" is in scope in the
    // second batch, and the final id forces another read after the rejection.
    for i in 0..15 {
        add(&h, &format!("d{i:02}"), NOW_MS);
        add(&h, &format!("s{i:02}"), NOW_MS - 7 * 86_400_000);
    }
    add(&h, "rejected", NOW_MS);
    add(&h, "z-last", NOW_MS - 7 * 86_400_000);
    let attempts = Arc::new(AtomicU32::new(0));
    h.ingest_url = spawn_http({
        let db = h.db.clone();
        let attempts = attempts.clone();
        move |raw| {
            if !sessions(&raw).iter().any(|id| id == "rejected") {
                return accepted();
            }
            if attempts.fetch_add(1, Ordering::SeqCst) == 0 {
                Connection::open(&db)
                    .unwrap()
                    .execute_batch("ALTER TABLE cursorDiskKV RENAME TO unavailable")
                    .unwrap();
            }
            raw_response(400, "Bad Request", r#"{"error":"invalid_envelope"}"#)
        }
    })
    .await;
    let state = h.state.path();
    let cfg = fact_sync_config(h.home.path(), state, h.ingest_url.clone(), false, NOW_MS);
    let failed = super::super::run_with_cursor_db(cfg, Some(&h.db)).await;
    let cycle = CycleOutcome::from_run(&failed);
    assert_eq!(
        cycle.error(),
        Some("assemble cursor batch: cursor snapshot sqlite error")
    );
    assert!(!cycle.reached_ingest());
    let store = cursor_store(state);
    assert_eq!(store.list_composers(AgentSource::Cursor).unwrap().len(), 16);
    assert_eq!(store.last_complete_sync_at_ms().unwrap(), None);
    assert_eq!(store.cursor_db_read_cutoff_ms().unwrap(), None);
    assert_eq!(store.parser_version().unwrap(), None);

    Connection::open(&h.db)
        .unwrap()
        .execute_batch("ALTER TABLE unavailable RENAME TO cursorDiskKV")
        .unwrap();
    let retry = h.sync(7 * 86_400_000 / CYCLE_MS, false).await;
    let report = cursor_report(&retry);
    assert_eq!(report.selected, 1);
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
    assert_eq!(report.skipped_quarantined, 1);
    assert_eq!(report.advanced, 0);
    assert!(report.is_complete());
}
