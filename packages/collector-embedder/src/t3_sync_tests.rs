use super::tests::{cursor_store, raw_response, spawn_http, ANTIGRAVITY, MUSE};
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

async fn accepting_ingest() -> String {
    spawn_http(|_| {
        raw_response(
            202,
            "Accepted",
            r#"{"accepted":true,"sessions":1,"skipped_conflict":0}"#,
        )
    })
    .await
}

#[tokio::test]
async fn t3_and_muse_history_require_an_explicit_import_after_upgrade() {
    let home = crate::test_support::private_tempdir();
    let state = crate::test_support::private_tempdir();
    let store = cursor_store(state.path());
    store.mark_complete_sync(NOW - 1, NOW - DAY).unwrap();
    store.mark_parser_version(PARSER_VERSION).unwrap();
    let profile = home.path().join(T3).join("profile");
    write_at(&profile.join(AGY_FILE), ANTIGRAVITY, NOW - 90 * DAY);
    write_at(&home.path().join(MUSE_FILE), MUSE, NOW - 100 * DAY);
    write_at(
        &profile.join(AGY_FILE.replace("agy-conv-1", "expired")),
        ANTIGRAVITY,
        NOW - 366 * DAY,
    );
    let url = accepting_ingest().await;
    let run = |window| {
        run_detailed(RunConfig {
            ingest_url: url.clone(),
            credential: "test".into(),
            org_id: "org_1",
            home: home.path(),
            source_homes: None,
            window,
            replay: false,
            now_ms: NOW,
            batch_id_prefix: "test",
            app_version: super::tests::TEST_APP_VERSION,
            state_dir: Some(state.path()),
        })
    };
    for window in [Window::Incremental, window_from_since("30d").unwrap()] {
        let pass = run(window).await.unwrap();
        assert_eq!(pass.files_read, 0);
        assert!(pass.reports.iter().all(|(_, r)| r.is_complete()));
    }
    let import = run(window_from_since("1y").unwrap()).await.unwrap();
    assert_eq!(import.files_read, 2);
    for source in [AgentSource::Antigravity, AgentSource::Muse] {
        assert!(import
            .reports
            .iter()
            .any(|(s, r)| *s == source && r.advanced == 1));
    }
    assert_eq!(
        run(window_from_since("1y").unwrap())
            .await
            .unwrap()
            .files_read,
        0
    );
}

#[cfg(unix)]
#[tokio::test]
async fn t3_unreadable_profile_keeps_watermark_and_syncs_readable_siblings_and_muse() {
    use std::os::unix::fs::PermissionsExt;
    let home = crate::test_support::private_tempdir();
    let state = crate::test_support::private_tempdir();
    let store = cursor_store(state.path());
    store.mark_complete_sync(NOW, NOW - DAY).unwrap();
    let profiles = home.path().join(T3);
    let locked = profiles.join("locked");
    write_at(
        &locked.join(AGY_FILE.replace("agy-conv-1", "hidden")),
        ANTIGRAVITY,
        NOW + 1,
    );
    write_at(
        &profiles.join("visible").join(AGY_FILE),
        ANTIGRAVITY,
        NOW + 1,
    );
    write_at(&home.path().join(MUSE_FILE), MUSE, NOW + 1);
    let url = accepting_ingest().await;
    let scan = || {
        super::tests::run_fact_sync(home.path(), state.path(), url.clone(), false, NOW + 2 * DAY)
    };
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
    let partial = scan().await;
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o700)).unwrap();
    let report = |source| {
        &partial
            .reports
            .iter()
            .find(|(s, _)| *s == source)
            .unwrap()
            .1
    };
    let agy = report(AgentSource::Antigravity);
    assert_eq!(agy.discovery_errors, 1);
    assert_eq!(
        agy.first_error.as_deref(),
        Some(collector_sync::DISCOVERY_INCOMPLETE)
    );
    assert_eq!(agy.advanced, 1);
    assert_eq!(report(AgentSource::Muse).advanced, 1);
    assert_eq!(store.last_complete_sync_at_ms().unwrap(), Some(NOW));
    let retry = scan().await;
    assert_eq!(retry.files_read, 1);
    assert!(retry
        .reports
        .iter()
        .any(|(s, r)| *s == AgentSource::Antigravity && r.advanced == 1));
    assert_eq!(
        store.last_complete_sync_at_ms().unwrap(),
        Some(NOW + 2 * DAY)
    );
}
