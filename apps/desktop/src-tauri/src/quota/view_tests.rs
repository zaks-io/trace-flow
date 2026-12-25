// SPDX-License-Identifier: Apache-2.0

use collector_contracts::QuotaReading;

use super::*;
use crate::quota::QuotaState;

const NOW: i64 = 1_800_000_000;

fn window(label: Option<&str>, minutes: Option<i64>, used: f64, resets_in: i64) -> QuotaWindow {
    QuotaWindow {
        key: "key".to_string(),
        label: label.map(str::to_string),
        length_minutes: minutes,
        used_percent: used,
        resets_at: Some(NOW + resets_in),
    }
}

fn account(age: i64, windows: Vec<QuotaWindow>) -> QuotaAccount {
    QuotaAccount {
        reading: QuotaReading {
            provider: QuotaProvider::Codex,
            account_key: "a".repeat(64),
            account_hint: Some("u***@example.com".to_string()),
            plan: Some("promax".to_string()),
            windows,
        },
        observed_at: (NOW - age) * 1000,
    }
}

fn tracking(quota: QuotaState) -> AppState {
    AppState {
        connection: ConnectionState::Connected {
            org_id: "org_1".to_string(),
            collector_id: "collector_1".to_string(),
        },
        sync: SyncStatus::Idle,
        quota: QuotaState {
            enabled: true,
            ..quota
        },
        ..AppState::default()
    }
}

fn shown(quota: QuotaState) -> QuotaView {
    render(&tracking(quota), NOW * 1000)
}

#[test]
fn off_says_what_turning_it_on_does() {
    let view = render(&AppState::default(), NOW * 1000);
    assert_eq!(view.title, "Subscription limits");
    assert_eq!(view.rows, ["See how much of your Codex plan is left"]);
    assert!(!view.enabled && !view.can_refresh && !view.ask_permission);
}

#[test]
fn the_title_shows_the_tightest_plan_limit_and_rows_show_each_one() {
    let view = shown(QuotaState {
        accounts: vec![account(
            60,
            vec![
                window(None, Some(300), 10.0, 2 * HOUR + 14 * MINUTE),
                window(None, Some(10_080), 72.4, DAY + 5 * HOUR),
                window(Some("Codex Spark"), Some(10_080), 95.0, 3 * DAY),
            ],
        )],
        ..QuotaState::default()
    });
    assert_eq!(view.title, "Limits · Codex 27% left");
    assert_eq!(
        view.rows,
        [
            "Codex ProMax · u***@example.com",
            "\u{2003}5-hour · 90% left · resets in 2h 14m",
            "\u{2003}Weekly · 27% left · resets in 1d 5h",
            "\u{2003}Codex Spark, weekly · 5% left · resets in 3d",
        ]
    );
    assert!(view.can_refresh);
}

#[test]
fn an_old_reading_says_how_old_it_is() {
    let view = shown(QuotaState {
        accounts: vec![account(
            2 * HOUR,
            vec![window(None, Some(10_080), 72.0, DAY)],
        )],
        read_error: Some(ReadError::SignedOut),
        ..QuotaState::default()
    });
    assert_eq!(view.title, "Limits · Codex 28% left, read 2h ago");
    assert_eq!(
        view.rows,
        [
            "Codex ProMax · u***@example.com · read 2h ago",
            "\u{2003}Weekly · 28% left · resets in 1d",
            "Codex is signed out",
        ]
    );
}

#[test]
fn nothing_is_guessed_after_a_reset_or_without_a_reset_time() {
    let unreported = QuotaWindow {
        resets_at: None,
        ..window(None, None, 40.0, 0)
    };
    let view = shown(QuotaState {
        accounts: vec![account(
            60,
            vec![window(None, Some(300), 99.0, -5), unreported],
        )],
        ..QuotaState::default()
    });
    assert_eq!(view.title, "Limits · Codex 60% left");
    assert_eq!(
        view.rows[1..],
        [
            "\u{2003}5-hour · reset, waiting for a new reading",
            "\u{2003}Limit · 60% left · reset time not reported",
        ]
    );

    let all_reset = shown(QuotaState {
        accounts: vec![account(60, vec![window(None, Some(300), 99.0, -5)])],
        ..QuotaState::default()
    });
    assert_eq!(all_reset.title, "Subscription limits");
}

#[test]
fn overage_is_nothing_left() {
    assert_eq!(percent_left(&window(None, None, 104.0, DAY)), 0);
    assert_eq!(percent_left(&window(None, None, 0.0, DAY)), 100);
}

#[test]
fn before_the_first_reading_it_says_it_is_reading() {
    let view = shown(QuotaState {
        refreshing: true,
        ..QuotaState::default()
    });
    assert_eq!(view.rows, ["Reading limits…"]);
    assert!(!view.can_refresh);
}

#[test]
fn a_missing_permission_offers_the_fix_and_other_failures_say_so() {
    let needs_permission = shown(QuotaState {
        save_error: Some(SaveError::NeedsPermission),
        ..QuotaState::default()
    });
    assert!(needs_permission.ask_permission);

    let failed = shown(QuotaState {
        save_error: Some(SaveError::Failed("503".to_string())),
        read_error: Some(ReadError::NotInstalled),
        ..QuotaState::default()
    });
    assert!(!failed.ask_permission);
    assert_eq!(
        failed.rows,
        ["Codex isn't installed", "Couldn't save to Trace Flow"]
    );
}

#[test]
fn a_paused_or_disconnected_collector_says_why_nothing_updates() {
    let mut state = tracking(QuotaState::default());
    state.sync = SyncStatus::Paused;
    let paused = render(&state, NOW * 1000);
    assert_eq!(paused.rows, ["Paused along with syncing"]);
    assert!(!paused.can_refresh);

    state.connection = ConnectionState::Disconnected;
    let view = render(&state, NOW * 1000);
    assert_eq!(view.rows, ["Connect to Trace Flow to track limits"]);
}

#[test]
fn times_and_lengths_read_naturally() {
    for (seconds, text) in [
        (20, "under a minute"),
        (12 * MINUTE, "12m"),
        (5 * HOUR, "5h"),
        (DAY - 1, "23h 59m"),
        (DAY + 59 * MINUTE, "1d"),
    ] {
        assert_eq!(duration(seconds), text);
    }
    for (minutes, name) in [
        (1_440, "Daily"),
        (43_200, "30-day"),
        (300, "5-hour"),
        (45, "45-minute"),
    ] {
        assert_eq!(length_name(minutes), name);
    }
    assert_eq!(plan_name("self_serve_business"), "Self Serve Business");
}
