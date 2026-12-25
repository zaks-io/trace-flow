// SPDX-License-Identifier: Apache-2.0

//! The reader against a scripted `codex app-server`: a shell script that answers each request line.

use super::*;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;

const ACCOUNT: &str = r#"{"account":{"type":"chatgpt","email":"user@example.com","planType":"pro"},"requiresOpenaiAuth":true}"#;

struct FakeCodex {
    dir: tempfile::TempDir,
}

impl FakeCodex {
    /// Answers `account/read` and `account/rateLimits/read` with these JSON-RPC members.
    fn answering(account: &str, limits: &str) -> Self {
        Self::running(&format!(
            r#"while read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) echo '{{"id":'"$id"',"result":{{}}}}' ;;
    *'"method":"account/read"'*)
      echo '{{"method":"account/updated","params":{{}}}}'
      echo '{{"id":'"$id"',{account}}}' ;;
    *'"method":"account/rateLimits/read"'*) echo '{{"id":'"$id"',{limits}}}' ;;
  esac
done"#
        ))
    }

    fn running(body: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let fake = Self { dir };
        std::fs::write(fake.cli(), format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(fake.cli(), std::fs::Permissions::from_mode(0o755)).unwrap();
        fake
    }

    fn cli(&self) -> PathBuf {
        self.dir.path().join("codex")
    }

    async fn read(&self) -> Result<QuotaReading, ReadError> {
        read_from(&self.cli(), self.dir.path(), None, Duration::from_secs(10)).await
    }
}

fn result(value: &str) -> String {
    format!(r#""result":{value}"#)
}

fn limits(value: Value) -> Result<QuotaReading, ReadError> {
    to_reading(
        Some("user@example.com"),
        parse("account/rateLimits/read", value)?,
    )
}

#[tokio::test]
async fn reads_every_limit_of_the_signed_in_account_with_the_main_one_first() {
    let codex = FakeCodex::answering(
        &result(ACCOUNT),
        &result(
            r#"{"accountId":"acct-1","rateLimits":{"planType":"pro"},"rateLimitsByLimitId":{
              "a_model":{"limitName":"A model","primary":{"usedPercent":3,"windowDurationMins":300,"resetsAt":null}},
              "codex":{"limitName":null,
                "primary":{"usedPercent":72,"windowDurationMins":10080,"resetsAt":1798322338},
                "secondary":{"usedPercent":0}}}}"#
                .replace('\n', "")
                .as_str(),
        ),
    );

    let reading = codex.read().await.unwrap();

    assert_eq!(reading.account_hint.as_deref(), Some("u***@example.com"));
    assert_eq!(
        reading.account_key,
        account_key(QuotaProvider::Codex, "acct-1")
    );
    assert_eq!(reading.plan.as_deref(), Some("pro"));
    let windows: Vec<_> = reading
        .windows
        .iter()
        .map(|w| {
            (
                w.key.as_str(),
                w.label.as_deref(),
                w.used_percent,
                w.resets_at,
            )
        })
        .collect();
    assert_eq!(
        windows,
        [
            ("codex/primary/10080m", None, 72.0, Some(1_798_322_338)),
            ("codex/secondary", None, 0.0, None),
            ("a_model/primary/300m", Some("A model"), 3.0, None),
        ]
    );
}

#[tokio::test]
async fn says_why_there_are_no_limits_to_read() {
    let cases = [
        (r#"{"account":null}"#, ReadError::SignedOut),
        (
            r#"{"account":{"type":"apiKey"}}"#,
            ReadError::NoSubscription,
        ),
        (
            r#"{"account":{"type":"amazonBedrock"}}"#,
            ReadError::NoSubscription,
        ),
    ];
    for (account, expected) in cases {
        let codex = FakeCodex::answering(&result(account), &result("{}"));
        assert_eq!(codex.read().await, Err(expected), "{account}");
    }

    let old = FakeCodex::answering(
        &result(ACCOUNT),
        r#""error":{"code":-32601,"message":"no such method"}"#,
    );
    assert_eq!(old.read().await, Err(ReadError::Outdated));
}

#[tokio::test]
async fn an_error_never_carries_the_text_codex_sent() {
    let failing = FakeCodex::answering(
        &result(ACCOUNT),
        r#""error":{"code":-32603,"message":"401 for user@example.com"}"#,
    );
    let error = failing.read().await.unwrap_err();
    assert!(matches!(error, ReadError::Unexpected(_)), "{error}");
    assert!(!error.to_string().contains("example.com"), "{error}");

    let chatty = FakeCodex::running("echo 'user@example.com is not JSON'; cat >/dev/null");
    let error = chatty.read().await.unwrap_err();
    assert!(!error.to_string().contains("example.com"), "{error}");

    let gone = FakeCodex::running("exit 1");
    assert!(matches!(
        gone.read().await.unwrap_err(),
        ReadError::Unexpected(_)
    ));
}

#[tokio::test]
async fn codex_runs_in_the_folder_the_user_chose() {
    let codex = FakeCodex::running(r#"printf %s "$CODEX_HOME" > "$(dirname "$0")/chosen""#);
    let home = codex.dir.path();
    let chosen = home.join("agents/codex");
    let read = read_from(&codex.cli(), home, Some(&chosen), Duration::from_secs(10)).await;
    assert!(read.is_err(), "the script answers nothing");
    let seen = std::fs::read_to_string(home.join("chosen")).unwrap();
    assert_eq!(PathBuf::from(seen), chosen);
}

#[tokio::test]
async fn a_silent_codex_times_out_and_leaves_nothing_running() {
    // Like the npm launcher, which starts the real program as its own child.
    let codex = FakeCodex::running(r#"sleep 300 & echo $! > "$(dirname "$0")/child"; wait"#);
    let cli = codex.cli();
    let read = read_from(&cli, codex.dir.path(), None, Duration::from_secs(1));
    assert_eq!(read.await, Err(ReadError::TimedOut));

    let child = std::fs::read_to_string(codex.dir.path().join("child")).unwrap();
    let child = rustix::process::Pid::from_raw(child.trim().parse().unwrap()).unwrap();
    for _ in 0..50 {
        if rustix::process::test_kill_process(child).is_err() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("the launcher's child is still running");
}

#[test]
fn refuses_a_reading_it_cannot_attribute_or_believe() {
    let weekly = json!({ "usedPercent": 1, "windowDurationMins": 10080 });
    assert_eq!(
        limits(json!({ "rateLimits": { "primary": weekly.clone() } })),
        Err(ReadError::Outdated)
    );
    assert_eq!(
        limits(json!({ "accountId": " ", "rateLimits": { "primary": weekly } })),
        Err(ReadError::Outdated)
    );
    assert_eq!(
        limits(json!({ "accountId": "a", "rateLimits": {} })),
        Err(ReadError::NoLimits)
    );
    for window in [
        json!({ "usedPercent": -1 }),
        json!({ "usedPercent": 1, "windowDurationMins": 0 }),
        json!({ "usedPercent": 1, "resetsAt": 0 }),
        json!({ "usedPercent": 1, "resetsAt": 1_798_322_338_000_i64 }),
        json!({ "windowDurationMins": 300 }),
    ] {
        assert!(matches!(
            limits(json!({ "accountId": "a", "rateLimits": { "primary": window } })),
            Err(ReadError::Unexpected(_))
        ));
    }
}

#[test]
fn reads_the_single_limit_view_and_leaves_out_an_unknown_plan() {
    let reading = limits(json!({
        "accountId": "a",
        "rateLimits": { "planType": "unknown", "primary": { "usedPercent": 5, "windowDurationMins": 300 } },
        "rateLimitsByLimitId": null,
    }))
    .unwrap();
    assert_eq!(reading.plan, None);
    assert_eq!(reading.windows[0].key, "codex/primary/300m");
}

#[test]
fn limit_names_and_plans_are_kept_to_what_ingest_accepts() {
    assert!(is_plan("self_serve_business"));
    for refused in ["", "unknown", "pro-lite", "Pro"] {
        assert!(!is_plan(refused), "{refused}");
    }
    assert_eq!(
        clean_label(" GPT\u{7} Spark ").as_deref(),
        Some("GPT Spark")
    );
    assert_eq!(clean_label("a@b").as_deref(), Some("ab"));
    assert_eq!(clean_label(&"x".repeat(80)).unwrap().len(), 64);
    assert_eq!(clean_label(" "), None);
}
