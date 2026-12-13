use super::tests::{
    cursor_store, raw_response, run_fact_sync, spawn_http, ANTIGRAVITY, CLAUDE, CODEX, MUSE,
};
use super::*;
use std::time::UNIX_EPOCH;

const DAY: i64 = 86_400_000;
const NOW: i64 = 1_796_865_000_000;
const T3: &str = ".t3/userdata/providers/antigravity";
const AGY_FILE: &str = "antigravity-acp/brain/agy-conv-1/.system_generated/logs/transcript.jsonl";
const MUSE_FILE: &str = ".muse/share/muse/sessions/muse-sess-1/session.jsonl";

fn write_at(path: &Path, data: &[u8], mtime: i64) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, data).unwrap();
    std::fs::File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(UNIX_EPOCH + Duration::from_millis(mtime as u64))
        .unwrap();
}

#[test]
fn t3_profiles_are_discovered_after_launch() {
    let home = crate::test_support::private_tempdir();
    let homes = SourceHomes::standard(home.path());
    let count = || {
        crate::sources::detect_configured(&homes, home.path())
            .into_iter()
            .find(|s| s.source == AgentSource::Antigravity)
            .unwrap()
            .file_count
    };
    assert_eq!(count(), 0);
    write_at(
        &home.path().join(T3).join("profile").join(AGY_FILE),
        ANTIGRAVITY,
        NOW,
    );
    assert_eq!(count(), 1);
}

#[tokio::test]
async fn upgrade_recovers_retained_agy_and_muse_once_per_root() {
    let home = crate::test_support::private_tempdir();
    let state = crate::test_support::private_tempdir();
    let store = cursor_store(state.path());
    store.mark_complete_sync(NOW, NOW - DAY).unwrap();
    store.mark_parser_version(PARSER_VERSION).unwrap();
    let profile = home.path().join(T3).join("profile");
    write_at(&profile.join(AGY_FILE), ANTIGRAVITY, NOW - 90 * DAY);
    write_at(&home.path().join(MUSE_FILE), MUSE, NOW - 100 * DAY);
    write_at(
        &home.path().join(".claude/projects/test.jsonl"),
        CLAUDE,
        NOW - 5 * DAY,
    );
    write_at(
        &home.path().join(".codex/sessions/test.jsonl"),
        CODEX,
        NOW - 5 * DAY,
    );
    write_at(
        &profile.join(AGY_FILE.replace("agy-conv-1", "expired")),
        ANTIGRAVITY,
        NOW - 366 * DAY,
    );
    let url = spawn_http(|_| accepted()).await;
    let sync = || run_fact_sync(home.path(), state.path(), url.clone(), false, NOW);
    let first = sync().await;
    assert_eq!(first.files_read, 2, "{first:?}");
    assert_eq!(
        first.reports.iter().map(|(_, r)| r.advanced).sum::<u32>(),
        2
    );
    write_at(
        &profile.join(AGY_FILE.replace("agy-conv-1", "later")),
        ANTIGRAVITY,
        NOW - 10 * DAY,
    );
    assert_eq!(sync().await.files_read, 0);
    write_at(
        &home
            .path()
            .join(T3)
            .join("another")
            .join(AGY_FILE.replace("agy-conv-1", "another")),
        ANTIGRAVITY,
        NOW - 10 * DAY,
    );
    assert_eq!(sync().await.files_read, 1);
}

#[tokio::test]
async fn failed_root_retries_the_original_cutoff_without_replaying_accepted_facts() {
    let home = crate::test_support::private_tempdir();
    let state = crate::test_support::private_tempdir();
    let store = cursor_store(state.path());
    store.mark_complete_sync(NOW - 1, NOW - DAY).unwrap();
    write_at(
        &home.path().join(".gemini").join(AGY_FILE),
        ANTIGRAVITY,
        NOW - 30 * DAY,
    );
    write_at(&home.path().join(MUSE_FILE), MUSE, NOW - 365 * DAY);
    let failed = spawn_http(|raw| {
        let envelope: collector_contracts::AgentIngestEnvelope =
            serde_json::from_str(&super::tests::request_json(&raw)).unwrap();
        if envelope.batch.source == AgentSource::Muse {
            raw_response(401, "Unauthorized", r#"{"error":"unauthorized"}"#)
        } else {
            accepted()
        }
    })
    .await;
    let result = run_fact_sync(home.path(), state.path(), failed, false, NOW).await;
    assert!(result
        .reports
        .iter()
        .any(|(source, r)| *source == AgentSource::Muse && !r.is_complete()));
    assert_eq!(store.last_complete_sync_at_ms().unwrap(), Some(NOW - 1));
    let url = spawn_http(|_| accepted()).await;
    let retry = run_fact_sync(home.path(), state.path(), url.clone(), false, NOW + DAY).await;
    assert_eq!(retry.files_read, 1);
    assert!(retry
        .reports
        .iter()
        .any(|(source, r)| *source == AgentSource::Muse && r.advanced == 1));
    assert_eq!(store.last_complete_sync_at_ms().unwrap(), Some(NOW + DAY));
    let clean = run_fact_sync(home.path(), state.path(), url, false, NOW + DAY).await;
    assert_eq!(clean.files_read, 0);
}

fn accepted() -> String {
    raw_response(
        202,
        "Accepted",
        r#"{"accepted":true,"sessions":1,"skipped_conflict":0}"#,
    )
}

#[tokio::test]
async fn first_run_and_explicit_windows_keep_their_limits() {
    let home = crate::test_support::private_tempdir();
    let state = crate::test_support::private_tempdir();
    let url = spawn_http(|_| accepted()).await;
    write_at(&home.path().join(MUSE_FILE), MUSE, NOW - 60 * DAY);
    let profile = home.path().join(T3).join("empty");
    std::fs::create_dir_all(profile.join("antigravity-acp/brain")).unwrap();
    let run = |window, replay| {
        run_detailed(RunConfig {
            ingest_url: url.clone(),
            credential: "test".into(),
            org_id: "org_1",
            home: home.path(),
            source_homes: None,
            window,
            replay,
            now_ms: NOW,
            batch_id_prefix: "test",
            app_version: super::tests::TEST_APP_VERSION,
            state_dir: Some(state.path()),
        })
    };
    let first = run(Window::History(HistoryPreset::Last7Days), false)
        .await
        .unwrap();
    assert_eq!(first.files_read, 0);
    assert_eq!(run(Window::Incremental, false).await.unwrap().files_read, 0);
    write_at(&profile.join(AGY_FILE), ANTIGRAVITY, NOW - 45 * DAY);
    for since in ["24h", "7d", "30d"] {
        assert_eq!(
            run(window_from_since(since).unwrap(), false)
                .await
                .unwrap()
                .files_read,
            0
        );
    }
    assert_eq!(run(Window::Incremental, true).await.unwrap().files_read, 0);
    let discovered = run(Window::Incremental, false).await.unwrap();
    assert_eq!(discovered.files_read, 1);
    assert!(discovered
        .reports
        .iter()
        .any(|(source, r)| *source == AgentSource::Antigravity && r.advanced == 1));
}
