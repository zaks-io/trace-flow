// SPDX-License-Identifier: Apache-2.0

use super::{raw_response, spawn_server, test_client};
use crate::QuotaError;
use collector_contracts::{QuotaProvider, QuotaReading, QuotaReport, QuotaWindow};
use std::sync::{Arc, Mutex};

fn report() -> QuotaReport {
    QuotaReport {
        readings: vec![QuotaReading {
            provider: QuotaProvider::Codex,
            account_key: "a".repeat(64),
            account_hint: None,
            plan: None,
            windows: vec![QuotaWindow {
                key: "codex/primary/10080m".into(),
                label: None,
                length_minutes: Some(10_080),
                used_percent: 72.0,
                resets_at: None,
            }],
        }],
    }
}

#[tokio::test]
async fn posts_the_report_with_the_credential_and_reads_the_accounts_back() {
    let seen = Arc::new(Mutex::new(String::new()));
    let (base_url, _server) = spawn_server({
        let seen = Arc::clone(&seen);
        move |raw| {
            *seen.lock().unwrap() = String::from_utf8(raw).unwrap();
            let mut account = serde_json::to_value(&report().readings[0]).unwrap();
            account["observed_at"] = 1_798_200_000_000_i64.into();
            raw_response(
                200,
                "OK",
                &serde_json::json!({ "accounts": [account] }).to_string(),
            )
        }
    })
    .await;

    let response = test_client(base_url, 0)
        .report_quota(&report())
        .await
        .unwrap();

    assert_eq!(response.accounts[0].reading, report().readings[0]);
    assert_eq!(response.accounts[0].observed_at, 1_798_200_000_000);
    let request = seen.lock().unwrap().clone();
    assert!(request.starts_with("POST /v1/provider-quota "), "{request}");
    assert!(request
        .to_lowercase()
        .contains("x-trace-flow-collector-secret: test-secret"));
    let body = request.split("\r\n\r\n").nth(1).unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(body).unwrap(),
        serde_json::to_value(report()).unwrap()
    );
}

#[tokio::test]
async fn tells_a_missing_permission_from_other_refusals() {
    for (status, expected) in [
        (401, "Unauthorized"),
        (403, "ScopeRequired"),
        (429, "Status(429)"),
        (503, "Status(503)"),
    ] {
        let (base_url, _server) =
            spawn_server(move |_| raw_response(status, "Refused", r#"{"error":"x"}"#)).await;
        let err: QuotaError = test_client(base_url, 0)
            .report_quota(&report())
            .await
            .unwrap_err();
        assert_eq!(format!("{err:?}"), expected);
    }
}
