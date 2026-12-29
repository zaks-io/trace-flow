// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. One unpriced `AgentToolEventFact` per Muse tool call, with structural
// command/error/navigation classification and redacted capped excerpts.

//! Muse Code `AgentToolEventFact` emission.

use collector_contracts::facts::AgentToolEventFact;
use serde_json::Value;

use crate::command::{classify_redacted_command, CommandClassification};
use crate::muse_records::{arg_string, collect_tool_calls, is_shell_tool, MuseToolCall};
use crate::redaction::redact_field;
use crate::session_context::SessionContext;
use crate::tool_signals::{classify_navigation, classify_tool_error};

const COMMAND_EXCERPT_CAP_BYTES: usize = 1024;
const ERROR_EXCERPT_CAP_BYTES: usize = 4096;
const NAVIGATION_HINT_CAP_BYTES: usize = 256;
const TOOL_EXCERPT_TOTAL_CAP_BYTES: usize = 5 * 1024;

fn cap_bytes(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
}

fn excerpt(raw: Option<&str>, cap: usize) -> (String, i64) {
    match raw {
        Some(text) => {
            let redacted = redact_field(text);
            (cap_bytes(&redacted.value, cap), i64::from(redacted.dropped))
        }
        None => (String::new(), 0),
    }
}

fn shell_command(call: &MuseToolCall) -> Option<String> {
    if is_shell_tool(&call.tool_name) {
        return arg_string(
            call.args.as_ref(),
            &[
                "command",
                "cmd",
                "command_line",
                "commandLine",
                "commandText",
            ],
        );
    }
    None
}

fn tool_fact(call: &MuseToolCall, ctx: &SessionContext) -> AgentToolEventFact {
    let command = shell_command(call);
    // Redact the shell command before deriving command classification or navigation hints so an
    // inline credential (`API_KEY=sk-... cmd` or `echo sk-...`) never survives in structural columns.
    let (redacted_command, command_excerpt, command_dropped) = match command.as_deref() {
        Some(raw) => {
            let redacted = redact_field(raw);
            let excerpt = cap_bytes(&redacted.value, COMMAND_EXCERPT_CAP_BYTES);
            (Some(redacted.value), excerpt, i64::from(redacted.dropped))
        }
        None => (None, String::new(), 0),
    };
    let redacted_command_ref = redacted_command
        .as_deref()
        .filter(|value| !value.is_empty());
    let classification = redacted_command_ref
        .map(classify_redacted_command)
        .unwrap_or_else(CommandClassification::default);

    let error_classification = classify_tool_error(call.status, call.error_text.as_deref());
    let (error_excerpt, error_dropped) =
        excerpt(call.error_text.as_deref(), ERROR_EXCERPT_CAP_BYTES);

    let navigation = classify_navigation(redacted_command_ref);
    let mut remaining_hint_budget =
        TOOL_EXCERPT_TOTAL_CAP_BYTES.saturating_sub(command_excerpt.len() + error_excerpt.len());
    let (navigation_path_hint, navigation_path_dropped) = excerpt(
        (!navigation.path_hint.is_empty()).then_some(navigation.path_hint.as_str()),
        remaining_hint_budget.min(NAVIGATION_HINT_CAP_BYTES),
    );
    remaining_hint_budget = remaining_hint_budget.saturating_sub(navigation_path_hint.len());
    let (navigation_pattern_hint, navigation_pattern_dropped) = excerpt(
        (!navigation.pattern_hint.is_empty()).then_some(navigation.pattern_hint.as_str()),
        remaining_hint_budget.min(NAVIGATION_HINT_CAP_BYTES),
    );

    AgentToolEventFact {
        vendor_session_id: ctx.vendor_session_id.clone(),
        vendor_message_id: Some(call.event_id.clone()),
        tool_use_id: call.tool_call_id.clone(),
        source_block_index: call.block_index,
        event_at: call.event_at,
        tool_name: call.tool_name.clone(),
        command_family: classification.family,
        command_program: classification.program,
        command_subcommand: classification.subcommand,
        status: call.status,
        error_category: error_classification.category,
        error_category_coverage: error_classification.coverage,
        exit_code: call.exit_code,
        duration_ms: call.duration_ms,
        is_navigation: navigation.is_navigation,
        navigation_kind: navigation.kind,
        navigation_hint_coverage: navigation.hint_coverage,
        navigation_path_hint,
        navigation_pattern_hint,
        repo_relative_paths: Vec::new(),
        extracted_provider: String::new(),
        extracted_repo: String::new(),
        extracted_pr_number: None,
        command_excerpt,
        error_excerpt,
        extracted_subagent_agent_id: String::new(),
        extracted_subagent_model: String::new(),
        extracted_subagent_input_tokens: 0,
        extracted_subagent_output_tokens: 0,
        extracted_subagent_cache_read_tokens: 0,
        extracted_subagent_cache_creation_tokens: 0,
        dropped_sensitive: command_dropped
            + error_dropped
            + i64::from(call.dropped_mixed_output)
            + navigation_path_dropped
            + navigation_pattern_dropped,
    }
}

/// Emits one [`AgentToolEventFact`] per tool invocation in a Muse `session.jsonl`.
pub fn muse_tool_facts(records: &[Value], ctx: &SessionContext) -> Vec<AgentToolEventFact> {
    collect_tool_calls(records, ctx)
        .iter()
        .map(|call| tool_fact(call, ctx))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use collector_contracts::enums::{AgentEventStatus, AgentToolErrorCategory};
    use serde_json::json;

    fn ctx() -> SessionContext {
        SessionContext {
            vendor_session_id: "muse-sess-1".to_string(),
            vendor_started_at: Some(1_796_863_843_358),
            ..SessionContext::default()
        }
    }

    #[test]
    fn correlates_started_and_completed_shell_calls_with_redaction() {
        let secret = format!("sk-{}", "a".repeat(24));
        let records = [
            json!({
                "seq": 4,
                "recorded_at": 1_796_863_845_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "tool_started",
                        "call_id": "call_1",
                        "tool_name": "bash",
                        "args": "{\"command\": \"cargo test --workspace\"}"
                    }
                }
            }),
            json!({
                "seq": 5,
                "recorded_at": 1_796_863_846_200_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "tool_completed",
                        "call_id": "call_1",
                        "status": "completed",
                        "exit_code": 0,
                        "duration_ms": 1200
                    }
                }
            }),
            json!({
                "seq": 6,
                "recorded_at": 1_796_863_847_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "tool_failed",
                        "call_id": "call_2",
                        "tool_name": "bash",
                        "args": { "command": format!("echo {secret}") },
                        "error": "bash: bun: command not found"
                    }
                }
            }),
        ];

        let facts = muse_tool_facts(&records, &ctx());
        assert_eq!(facts.len(), 2);

        assert_eq!(facts[0].tool_use_id.as_deref(), Some("call_1"));
        assert_eq!(facts[0].command_program, "cargo");
        assert_eq!(facts[0].command_subcommand, "test");
        assert_eq!(facts[0].status, AgentEventStatus::Success);
        assert_eq!(facts[0].exit_code, Some(0));
        assert_eq!(facts[0].duration_ms, Some(1200));

        assert_eq!(facts[1].status, AgentEventStatus::Failure);
        assert_eq!(
            facts[1].error_category,
            AgentToolErrorCategory::RuntimeEnvMismatch
        );
        assert!(facts[1].dropped_sensitive >= 1);
        let serialized_1 = serde_json::to_string(&facts[1]).unwrap();
        assert!(!serialized_1.contains(&secret));
        assert!(facts[1].command_program.is_empty());
        assert!(facts[1].command_subcommand.is_empty());
    }

    #[test]
    fn env_prefixed_credentials_and_failed_file_tool_output_never_leak() {
        let secret = format!("sk-{}", "b".repeat(24));
        let records = [
            json!({
                "seq": 1,
                "recorded_at": 1_796_863_845_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "tool_completed",
                        "call_id": "call_env_secret",
                        "tool_name": "bash",
                        "args": { "command": format!("OPENAI_API_KEY={secret} curl https://api.example.com") },
                        "status": "completed",
                        "exit_code": 0
                    }
                }
            }),
            json!({
                "seq": 2,
                "recorded_at": 1_796_863_846_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "tool_completed",
                        "call_id": "call_pgpassword",
                        "tool_name": "bash",
                        "args": { "command": r#"PGPASSWORD="fixture phrase" psql -c "select 1""# },
                        "status": "completed",
                        "exit_code": 0
                    }
                }
            }),
            json!({
                "seq": 3,
                "recorded_at": 1_796_863_847_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "tool_completed",
                        "call_id": "call_benign_quoted_env",
                        "tool_name": "bash",
                        "args": { "command": r#"APP_LABEL="two words" curl https://api.example.com"# },
                        "status": "completed",
                        "exit_code": 0
                    }
                }
            }),
            // Correlated failed read_file where only output (no explicit error) is present:
            // tool_name comes from tool_started; customer file content must never become error_excerpt.
            json!({
                "seq": 4,
                "recorded_at": 1_796_863_848_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "tool_started",
                        "call_id": "call_read_fail",
                        "tool_name": "read_file",
                        "args": { "path": "/repo/src/secret_notes.txt" }
                    }
                }
            }),
            json!({
                "seq": 5,
                "recorded_at": 1_796_863_849_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "tool_failed",
                        "call_id": "call_read_fail",
                        "status": "failed",
                        "output": "PRIVATE_CUSTOMER_SOURCE_CODE_SNIPPET"
                    }
                }
            }),
            // Standalone failed search tool with only output: must also keep error_excerpt empty.
            json!({
                "seq": 6,
                "recorded_at": 1_796_863_850_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "tool_failed",
                        "call_id": "call_search_fail",
                        "tool_name": "grep_search",
                        "status": "failed",
                        "output": "PRIVATE_GREP_MATCH_LINE"
                    }
                }
            }),
        ];

        let facts = muse_tool_facts(&records, &ctx());
        assert_eq!(facts.len(), 5);

        let serialized_0 = serde_json::to_string(&facts[0]).unwrap();
        assert!(!serialized_0.contains(&secret));
        assert!(facts[0].command_program.is_empty());
        assert!(facts[0].command_family.is_empty());
        assert!(facts[0].command_subcommand.is_empty());
        assert!(facts[0].dropped_sensitive >= 1);

        let serialized_1 = serde_json::to_string(&facts[1]).unwrap();
        assert!(!serialized_1.contains("fixture"));
        assert!(!serialized_1.contains("phrase"));
        assert!(!serialized_1.contains("PGPASSWORD"));
        assert!(facts[1].command_excerpt.is_empty());
        assert!(facts[1].command_program.is_empty());
        assert!(facts[1].command_family.is_empty());
        assert!(facts[1].dropped_sensitive >= 1);

        assert_eq!(facts[2].command_program, "curl");
        assert_eq!(facts[2].command_family, "curl");
        assert!(!facts[2].command_program.contains("words"));

        assert_eq!(facts[3].tool_name, "read_file");
        assert_eq!(facts[3].status, AgentEventStatus::Failure);
        assert!(facts[3].error_excerpt.is_empty());
        assert!(!serde_json::to_string(&facts[3])
            .unwrap()
            .contains("PRIVATE_CUSTOMER_SOURCE_CODE_SNIPPET"));

        assert_eq!(facts[4].tool_name, "grep_search");
        assert_eq!(facts[4].status, AgentEventStatus::Failure);
        assert!(facts[4].error_excerpt.is_empty());
        assert!(!serde_json::to_string(&facts[4])
            .unwrap()
            .contains("PRIVATE_GREP_MATCH_LINE"));
    }

    #[test]
    fn long_quoted_argument_never_exceeds_command_subcommand_limit_and_powershell_password_drops() {
        let long_prose = format!(r#"echo "{}""#, "word ".repeat(600));
        let records = [
            json!({
                "seq": 1,
                "recorded_at": 1_796_863_845_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "tool_completed",
                        "call_id": "call_long_echo",
                        "tool_name": "bash",
                        "args": { "command": long_prose },
                        "status": "completed",
                        "exit_code": 0
                    }
                }
            }),
            json!({
                "seq": 2,
                "recorded_at": 1_796_863_846_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "tool_completed",
                        "call_id": "call_ps_pw",
                        "tool_name": "shell",
                        "args": { "command": r#"$env:PGPASSWORD="fixture phrase"; psql -c "select 1""# },
                        "status": "completed",
                        "exit_code": 0
                    }
                }
            }),
        ];
        let facts = muse_tool_facts(&records, &ctx());
        assert_eq!(facts.len(), 2);
        assert_eq!(facts[0].command_program, "echo");
        assert!(facts[0].command_subcommand.is_empty());
        assert!(facts[0].command_excerpt.len() <= COMMAND_EXCERPT_CAP_BYTES);

        let serialized_pw = serde_json::to_string(&facts[1]).unwrap();
        assert!(facts[1].command_excerpt.is_empty());
        assert!(facts[1].command_program.is_empty());
        assert!(facts[1].dropped_sensitive >= 1);
        assert!(!serialized_pw.contains("fixture"));
        assert!(!serialized_pw.contains("phrase"));
        assert!(!serialized_pw.contains("PGPASSWORD"));
    }

    #[test]
    fn failed_shell_tool_withholds_mixed_stdout_and_direct_model_completed_collects_tool_calls() {
        let records = [
            json!({
                "seq": 1,
                "recorded_at": 1_796_863_845_000_000i64,
                "payload_type": "runtime.model.completed",
                "payload": {
                    "tool_calls": [
                        { "id": "call_direct", "name": "bash", "args": { "command": "cat customer.txt && exit 1" } }
                    ]
                }
            }),
            json!({
                "seq": 2,
                "recorded_at": 1_796_863_846_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "tool_failed",
                        "call_id": "call_direct",
                        "status": "failed",
                        "exit_code": 1,
                        "output": "PRIVATE_CUSTOMER_STDOUT_FROM_MUSE"
                    }
                }
            }),
        ];
        let facts = muse_tool_facts(&records, &ctx());
        assert_eq!(facts.len(), 1);
        assert_eq!(facts[0].tool_use_id.as_deref(), Some("call_direct"));
        assert_eq!(facts[0].status, AgentEventStatus::Failure);
        assert_eq!(facts[0].exit_code, Some(1));
        assert!(facts[0].error_excerpt.is_empty());
        assert_eq!(facts[0].dropped_sensitive, 1);
        assert!(!serde_json::to_string(&facts[0])
            .unwrap()
            .contains("PRIVATE_CUSTOMER_STDOUT_FROM_MUSE"));
    }

    #[test]
    fn correlates_live_assistant_tool_calls_and_result_batches_without_leaking_output() {
        let records = [
            json!({
                "sequence": 10,
                "recorded_at": 1_796_863_845_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "assistant_tool_calls_committed",
                        "tool_calls": [
                            {
                                "id": "fc_1",
                                "call_id": "call_bash_ok",
                                "name": "bash",
                                "args": "{\"command\":\"cargo test --workspace\",\"description\":\"Run tests\"}"
                            },
                            {
                                "id": "fc_2",
                                "call_id": "call_bash_fail_reason",
                                "name": "bash",
                                "args": "{\"command\":\"python3 probe.py\"}"
                            },
                            {
                                "id": "fc_3",
                                "call_id": "call_bash_fail_no_reason",
                                "name": "bash",
                                "args": "{\"command\":\"cat secret.txt && exit 1\"}"
                            },
                            {
                                "id": "fc_4",
                                "call_id": "call_bash_bg",
                                "name": "bash",
                                "args": "{\"command\":\"npm run dev\"}"
                            },
                            {
                                "id": "fc_5",
                                "call_id": "call_bash_input_cancel",
                                "name": "bash_input",
                                "args": "{\"session_id\":\"s1\",\"terminate\":true}"
                            },
                            {
                                "id": "fc_6",
                                "call_id": "call_edit_fail",
                                "name": "edit_file",
                                "args": "{\"path\":\"src/lib.rs\",\"find\":\"a\",\"replace\":\"b\"}"
                            },
                            {
                                "id": "fc_7",
                                "call_id": "call_skill_err",
                                "name": "read_skill",
                                "args": "{\"name\":\"missing\"}"
                            }
                        ]
                    }
                }
            }),
            json!({
                "sequence": 11,
                "recorded_at": 1_796_863_846_500_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "tool_result_batch_committed",
                        "results": [
                            {
                                "tool_call_index": 0,
                                "tool_call_id": "call_bash_ok",
                                "text": "{\"exit_code\":0,\"terminal_status\":\"completed\",\"output\":\"all passed\"}"
                            },
                            {
                                "tool_call_index": 1,
                                "tool_call_id": "call_bash_fail_reason",
                                "text": "{\"exit_code\":1,\"terminal_status\":\"failed\",\"terminal_reason\":\"process exited with status 1\",\"output\":\"CUSTOMER_STDOUT_LEAK_1\"}"
                            },
                            {
                                "tool_call_index": 2,
                                "tool_call_id": "call_bash_fail_no_reason",
                                "text": "{\"exit_code\":1,\"terminal_status\":\"failed\",\"output\":\"CUSTOMER_STDOUT_LEAK_2\"}"
                            },
                            {
                                "tool_call_index": 3,
                                "tool_call_id": "call_bash_bg",
                                "text": "{\"execution_state\":\"background_running\",\"output\":\"listening\"}"
                            },
                            {
                                "tool_call_index": 4,
                                "tool_call_id": "call_bash_input_cancel",
                                "text": "{\"terminal_status\":\"cancelled\",\"terminal_reason\":\"terminated by bash_input\",\"output\":\"\"}"
                            },
                            {
                                "tool_call_index": 5,
                                "tool_call_id": "call_edit_fail",
                                "text": "tool failed: No such file or directory; resolved candidate \"/Users/alice/src/lib.rs\""
                            },
                            {
                                "tool_call_index": 6,
                                "tool_call_id": "call_skill_err",
                                "text": "<read-skill-result name=\"missing\" status=\"error\">\nPRIVATE_BODY\n</read-skill-result>"
                            }
                        ]
                    }
                }
            }),
        ];

        let facts = muse_tool_facts(&records, &ctx());
        assert_eq!(facts.len(), 7);

        // 0: bash success in a multi-tool batch leaves per-tool duration unset.
        assert_eq!(facts[0].tool_use_id.as_deref(), Some("call_bash_ok"));
        assert_eq!(facts[0].command_program, "cargo");
        assert_eq!(facts[0].command_subcommand, "test");
        assert_eq!(facts[0].status, AgentEventStatus::Success);
        assert_eq!(facts[0].exit_code, Some(0));
        assert_eq!(facts[0].duration_ms, None);

        // 1: bash failed with structured terminal_reason; stdout withheld.
        assert_eq!(facts[1].status, AgentEventStatus::Failure);
        assert_eq!(facts[1].exit_code, Some(1));
        assert_eq!(facts[1].error_excerpt, "process exited with status 1");
        assert!(!serde_json::to_string(&facts[1])
            .unwrap()
            .contains("CUSTOMER_STDOUT_LEAK_1"));

        // 2: bash failed without explicit error; mixed stdout withheld and counted.
        assert_eq!(facts[2].status, AgentEventStatus::Failure);
        assert_eq!(facts[2].exit_code, Some(1));
        assert!(facts[2].error_excerpt.is_empty());
        assert_eq!(facts[2].dropped_sensitive, 1);
        assert!(!serde_json::to_string(&facts[2])
            .unwrap()
            .contains("CUSTOMER_STDOUT_LEAK_2"));

        // 3: background_running shell stays Unknown.
        assert_eq!(facts[3].status, AgentEventStatus::Unknown);
        assert_eq!(facts[3].exit_code, None);

        // 4: bash_input cancelled stays Unknown and does not populate error_excerpt.
        assert_eq!(facts[4].tool_name, "bash_input");
        assert_eq!(facts[4].status, AgentEventStatus::Unknown);
        assert!(facts[4].error_excerpt.is_empty());

        // 5: edit_file failure captures diagnostic and redacts home username.
        assert_eq!(facts[5].tool_name, "edit_file");
        assert_eq!(facts[5].status, AgentEventStatus::Failure);
        assert!(facts[5]
            .error_excerpt
            .contains("/Users/[REDACTED]/src/lib.rs"));
        assert!(!facts[5].error_excerpt.contains("alice"));
        assert!(facts[5].dropped_sensitive >= 1);

        // 6: XML status="error" marks Failure without copying XML body into error_excerpt.
        assert_eq!(facts[6].tool_name, "read_skill");
        assert_eq!(facts[6].status, AgentEventStatus::Failure);
        assert!(facts[6].error_excerpt.is_empty());
        assert!(!serde_json::to_string(&facts[6])
            .unwrap()
            .contains("PRIVATE_BODY"));
    }

    #[test]
    fn single_tool_batch_computes_duration_and_external_payloads_never_leak_into_errors() {
        let records = [
            // Single-tool batch: elapsed duration belongs exclusively to this bash call.
            json!({
                "sequence": 1,
                "recorded_at": 1_796_863_845_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "assistant_tool_calls_committed",
                        "tool_calls": [
                            { "id": "fc_1", "call_id": "call_solo", "name": "bash", "args": "{\"command\":\"git status\"}" }
                        ]
                    }
                }
            }),
            json!({
                "sequence": 2,
                "recorded_at": 1_796_863_846_250_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "tool_result_batch_committed",
                        "results": [
                            { "tool_call_index": 0, "tool_call_id": "call_solo", "text": "{\"exit_code\":0,\"terminal_status\":\"completed\",\"output\":\"clean\"}" }
                        ]
                    }
                }
            }),
            // External MCP JSON + web_fetch plain text + real web_fetch runtime error.
            json!({
                "sequence": 3,
                "recorded_at": 1_796_863_847_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "assistant_tool_calls_committed",
                        "tool_calls": [
                            { "id": "fc_2", "call_id": "call_mcp", "name": "mcp__crm__lookup", "args": "{}" },
                            { "id": "fc_3", "call_id": "call_fetch_body", "name": "web_fetch", "args": "{\"url\":\"https://example.com\"}" },
                            { "id": "fc_4", "call_id": "call_fetch_err", "name": "web_fetch", "args": "{\"url\":\"https://example.com/missing\"}" }
                        ]
                    }
                }
            }),
            json!({
                "sequence": 4,
                "recorded_at": 1_796_863_848_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "tool_result_batch_committed",
                        "results": [
                            {
                                "tool_call_index": 0,
                                "tool_call_id": "call_mcp",
                                "text": "{\"status\":\"error\",\"ok\":false,\"message\":\"PRIVATE_CUSTOMER_RECORD\"}"
                            },
                            {
                                "tool_call_index": 1,
                                "tool_call_id": "call_fetch_body",
                                "text": "tool failed: PRIVATE_PAGE_CONTENT"
                            },
                            {
                                "tool_call_index": 2,
                                "tool_call_id": "call_fetch_err",
                                "text": "tool failed: web_fetch failed: HTTP 404 Not Found"
                            }
                        ]
                    }
                }
            }),
        ];

        let facts = muse_tool_facts(&records, &ctx());
        assert_eq!(facts.len(), 4);

        assert_eq!(facts[0].duration_ms, Some(1250));

        assert_eq!(facts[1].tool_name, "mcp__crm__lookup");
        assert_eq!(facts[1].status, AgentEventStatus::Success);
        assert!(facts[1].error_excerpt.is_empty());
        assert!(!serde_json::to_string(&facts[1])
            .unwrap()
            .contains("PRIVATE_CUSTOMER_RECORD"));

        assert_eq!(facts[2].tool_name, "web_fetch");
        assert_eq!(facts[2].status, AgentEventStatus::Success);
        assert!(facts[2].error_excerpt.is_empty());
        assert!(!serde_json::to_string(&facts[2])
            .unwrap()
            .contains("PRIVATE_PAGE_CONTENT"));

        assert_eq!(facts[3].tool_name, "web_fetch");
        assert_eq!(facts[3].status, AgentEventStatus::Failure);
        assert_eq!(
            facts[3].error_excerpt,
            "tool failed: web_fetch failed: HTTP 404 Not Found"
        );
    }
}
