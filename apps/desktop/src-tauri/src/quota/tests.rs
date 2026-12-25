// SPDX-License-Identifier: Apache-2.0

use collector_contracts::{QuotaProvider, QuotaWindow};

use super::poll::Inputs;
use super::*;
use crate::state::{AppState, ConnectionState, SyncStatus};

fn reading(account_key: &str, used_percent: f64) -> QuotaReading {
    QuotaReading {
        provider: QuotaProvider::Codex,
        account_key: account_key.to_string(),
        account_hint: None,
        plan: None,
        windows: vec![QuotaWindow {
            key: "codex/primary/10080m".to_string(),
            label: None,
            length_minutes: Some(10_080),
            used_percent,
            resets_at: None,
        }],
    }
}

fn account(account_key: &str, used_percent: f64, observed_at: i64) -> QuotaAccount {
    QuotaAccount {
        reading: reading(account_key, used_percent),
        observed_at,
    }
}

fn keys(state: &QuotaState) -> Vec<&str> {
    let accounts = state.accounts.iter();
    accounts
        .map(|account| account.reading.account_key.as_str())
        .collect()
}

#[test]
fn a_saved_refresh_shows_what_trace_flow_holds_with_this_machine_first() {
    let mut state = QuotaState {
        refreshing: true,
        save_error: Some(SaveError::NeedsPermission),
        ..QuotaState::default()
    };
    let response = QuotaResponse {
        accounts: vec![
            account("other-old", 1.0, 10),
            account("other-new", 2.0, 90),
            account("mine", 72.0, 50),
        ],
    };
    state.record(Ok(reading("mine", 72.0)), Ok(response), 100);
    assert_eq!(keys(&state), ["mine", "other-new", "other-old"]);
    assert_eq!(state.save_error, None);
    assert!(!state.refreshing);
}

#[test]
fn an_unsaved_reading_replaces_the_shown_one_and_keeps_other_accounts() {
    let mut state = QuotaState {
        accounts: vec![account("mine", 72.0, 50), account("other", 2.0, 60)],
        ..QuotaState::default()
    };
    let failed = SaveError::Failed("offline".to_string());
    state.record(Ok(reading("mine", 80.0)), Err(failed.clone()), 100);
    assert_eq!(
        state.accounts,
        [account("mine", 80.0, 100), account("other", 2.0, 60)]
    );
    assert_eq!(state.save_error, Some(failed));
}

#[test]
fn a_failed_read_keeps_the_last_reading_and_its_time() {
    let mut state = QuotaState::default();
    let offline = || Err(SaveError::Failed("offline".to_string()));
    state.record(Ok(reading("mine", 72.0)), offline(), 100);
    state.record(Err(ReadError::SignedOut), offline(), 900);
    assert_eq!(state.accounts, [account("mine", 72.0, 100)]);
    assert_eq!(state.read_error, Some(ReadError::SignedOut));

    state.record(Ok(reading("mine", 73.0)), offline(), 1_000);
    assert_eq!(state.read_error, None);
}

#[test]
fn a_failed_read_keeps_a_reading_newer_than_the_one_trace_flow_holds() {
    let unsaved = || {
        let mut state = QuotaState::default();
        let offline = Err(SaveError::Failed("offline".to_string()));
        state.record(Ok(reading("mine", 72.0)), offline, 100);
        state
    };
    let answer = |accounts| Ok(QuotaResponse { accounts });

    let mut state = unsaved();
    let older = vec![account("other", 2.0, 60), account("mine", 50.0, 40)];
    state.record(Err(ReadError::TimedOut), answer(older), 900);
    assert_eq!(
        state.accounts,
        [account("mine", 72.0, 100), account("other", 2.0, 60)]
    );

    let mut state = unsaved();
    state.record(Err(ReadError::TimedOut), answer(Vec::new()), 900);
    assert_eq!(state.accounts, [account("mine", 72.0, 100)]);

    // Another machine on the same account has read it since.
    let mut state = unsaved();
    let newer = vec![account("mine", 80.0, 500)];
    state.record(Err(ReadError::TimedOut), answer(newer.clone()), 900);
    assert_eq!(state.accounts, newer);
}

#[test]
fn limits_come_from_the_codex_folder_the_user_chose_last() {
    let dir = tempfile::tempdir().unwrap();
    let default = dir.path().join(".codex");
    let chosen = dir.path().join("agents/codex");
    let homes = || vec![default.clone(), chosen.clone()];
    assert_eq!(chosen_codex_home(homes()), None, "neither exists");
    std::fs::create_dir_all(&default).unwrap();
    assert_eq!(chosen_codex_home(homes()), Some(default.clone()));
    std::fs::create_dir_all(&chosen).unwrap();
    assert_eq!(chosen_codex_home(homes()), Some(chosen.clone()));
}

#[test]
fn limits_are_read_only_while_tracking_is_on_and_syncing_is_not_paused() {
    let mut state = AppState {
        connection: ConnectionState::Connected {
            org_id: "org_1".to_string(),
            collector_id: "collector_1".to_string(),
        },
        sync: SyncStatus::Idle,
        ..AppState::default()
    };
    assert!(!Inputs::of(&state).active(), "off until turned on");
    state.quota.enabled = true;
    assert!(Inputs::of(&state).active());

    let before = Inputs::of(&state);
    state.sync = SyncStatus::Syncing;
    state.quota.refreshing = true;
    assert_eq!(
        Inputs::of(&state),
        before,
        "a sync pass does not restart the loop"
    );

    state.sync = SyncStatus::Paused;
    assert!(!Inputs::of(&state).active());
    state.sync = SyncStatus::Idle;
    state.connection = ConnectionState::Disconnected;
    assert!(!Inputs::of(&state).active());
}

#[test]
fn a_new_sign_in_restarts_the_loop_once_its_credential_has_arrived() {
    let connected = |collector_id: &str| AppState {
        connection: ConnectionState::Connected {
            org_id: "org_1".to_string(),
            collector_id: collector_id.to_string(),
        },
        ..AppState::default()
    };
    let before = Inputs::of(&connected("collector_1"));
    let after = Inputs::of(&connected("collector_2"));
    assert_ne!(before, after);
    assert!(!after.delay_after(&before).is_zero());

    let mut resumed = connected("collector_1");
    resumed.quota.enabled = true;
    assert!(
        Inputs::of(&resumed).delay_after(&before).is_zero(),
        "turning tracking on reads at once"
    );
}

#[test]
fn the_choice_is_off_by_default_and_survives_a_relaunch() {
    let dir = tempfile::tempdir().unwrap();
    let file = JsonFile::<QuotaSettings>::named(dir.path(), FILE_NAME);
    assert!(!file.load().unwrap().enabled);
    file.save(&QuotaSettings { enabled: true }).unwrap();
    assert!(file.load().unwrap().enabled);
}
