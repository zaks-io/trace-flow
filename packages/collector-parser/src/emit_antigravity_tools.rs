// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. One unpriced `AgentToolEventFact` per Antigravity `PLANNER_RESPONSE`
// tool call paired with its following `GENERIC` result step, with structural command/error/
// navigation classification and redacted capped excerpts.

//! Antigravity `AgentToolEventFact` emission.

use collector_contracts::facts::AgentToolEventFact;
use serde_json::Value;

use crate::antigravity_records::{
    arg_string, is_shell_tool, paired_tool_calls, PairedAntigravityTool,
};
use crate::command::{classify_redacted_command, CommandClassification};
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

fn shell_command(tool: &PairedAntigravityTool<'_>) -> Option<String> {
    if is_shell_tool(tool.tool_name) {
        return arg_string(tool.args, &["CommandLine", "command", "cmd"]);
    }
    None
}

fn tool_fact(tool: &PairedAntigravityTool<'_>, ctx: &SessionContext) -> AgentToolEventFact {
    let command = shell_command(tool);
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

    let error_classification = classify_tool_error(tool.status, tool.error_text);
    let (error_excerpt, error_dropped) = excerpt(tool.error_text, ERROR_EXCERPT_CAP_BYTES);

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
        vendor_message_id: Some(tool.message_id.clone()),
        tool_use_id: Some(format!("{}:call:{}", tool.message_id, tool.call_index)),
        source_block_index: tool.call_index,
        event_at: tool.event_at,
        tool_name: tool.tool_name.to_string(),
        command_family: classification.family,
        command_program: classification.program,
        command_subcommand: classification.subcommand,
        status: tool.status,
        error_category: error_classification.category,
        error_category_coverage: error_classification.coverage,
        exit_code: tool.exit_code,
        duration_ms: tool.duration_ms,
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
            + i64::from(tool.dropped_mixed_output)
            + navigation_path_dropped
            + navigation_pattern_dropped,
    }
}

/// Emits one [`AgentToolEventFact`] per tool call in an Antigravity `transcript.jsonl`.
pub fn antigravity_tool_facts(records: &[Value], ctx: &SessionContext) -> Vec<AgentToolEventFact> {
    paired_tool_calls(records, ctx)
        .iter()
        .map(|tool| tool_fact(tool, ctx))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use collector_contracts::enums::{AgentEventStatus, AgentToolErrorCategory};
    use serde_json::json;

    fn ctx() -> SessionContext {
        SessionContext {
            vendor_session_id: "agy-conv-1".to_string(),
            vendor_started_at: Some(1_796_860_000_000),
            ..SessionContext::default()
        }
    }

    #[test]
    fn pairs_run_command_and_extracts_duration_exit_code_and_redaction() {
        let token = format!("ghp_{}", "0".repeat(36));
        let records = [
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 4,
                "created_at": "2026-12-10T01:00:00.000Z",
                "tool_calls": [
                    { "name": "run_command", "args": { "CommandLine": "\"git status --short\"" } },
                    { "name": "run_command", "args": { "CommandLine": format!("\"curl -H token={token}\"") } },
                    { "name": "read_file", "args": { "Path": "\"/missing/file.rs\"" } }
                ]
            }),
            json!({
                "type": "GENERIC",
                "step_index": 5,
                "status": "DONE",
                "content": "Created At: 2026-12-10T01:00:00.000Z\nCompleted At: 2026-12-10T01:00:01.250Z\n\nCommand exited with code 0.\n"
            }),
            json!({
                "type": "GENERIC",
                "step_index": 6,
                "status": "DONE",
                "content": "Created At: 2026-12-10T01:00:01.250Z\nCompleted At: 2026-12-10T01:00:01.500Z\n\nCommand exited with code 1.\n"
            }),
            json!({
                "type": "GENERIC",
                "step_index": 7,
                "status": "ERROR",
                "error": "No such file or directory: /Users/janedoe/secret.rs"
            }),
        ];

        let facts = antigravity_tool_facts(&records, &ctx());
        assert_eq!(facts.len(), 3);

        assert_eq!(facts[0].tool_name, "run_command");
        assert_eq!(facts[0].command_program, "git");
        assert_eq!(facts[0].command_family, "git");
        assert_eq!(facts[0].command_subcommand, "status");
        assert_eq!(facts[0].status, AgentEventStatus::Success);
        assert_eq!(facts[0].exit_code, Some(0));
        assert_eq!(facts[0].duration_ms, Some(1250));
        assert_eq!(facts[0].tool_use_id.as_deref(), Some("step:4:call:0"));

        assert_eq!(facts[1].status, AgentEventStatus::Failure);
        assert_eq!(facts[1].exit_code, Some(1));
        assert!(facts[1].dropped_sensitive >= 1);
        assert!(!serde_json::to_string(&facts[1]).unwrap().contains(&token));

        assert_eq!(facts[2].tool_name, "read_file");
        assert_eq!(facts[2].status, AgentEventStatus::Failure);
        assert_eq!(facts[2].error_category, AgentToolErrorCategory::MissingFile);
        assert!(!facts[2].error_excerpt.contains("janedoe"));
        assert!(facts[2].dropped_sensitive >= 1);
    }

    #[test]
    fn credentials_never_leak_into_command_classification_and_read_file_prose_never_uploads() {
        let openai_key = format!("sk-{}", "9".repeat(28));
        let records = [
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 10,
                "created_at": "2026-12-10T01:00:00.000Z",
                "tool_calls": [
                    { "name": "run_command", "args": { "CommandLine": format!("\"OPENAI_API_KEY={openai_key} curl https://api.example.com\"") } },
                    { "name": "run_command", "args": { "CommandLine": "\"PGPASSWORD=\\\"fixture phrase\\\" psql -c 'select 1'\"" } },
                    { "name": "run_command", "args": { "CommandLine": "\"APP_LABEL=\\\"two words\\\" curl https://api.example.com\"" } },
                    { "name": "read_file", "args": { "Path": "\"/repo/deploy.log\"" } }
                ]
            }),
            json!({
                "type": "GENERIC",
                "step_index": 11,
                "status": "DONE",
                "content": "Command exited with code 0.\n"
            }),
            json!({
                "type": "GENERIC",
                "step_index": 12,
                "status": "DONE",
                "content": "Command exited with code 0.\n"
            }),
            json!({
                "type": "GENERIC",
                "step_index": 13,
                "status": "DONE",
                "content": "Command exited with code 0.\n"
            }),
            json!({
                "type": "GENERIC",
                "step_index": 14,
                "status": "DONE",
                "content": "Exit code: 1\nCommand exited with code 1.\nPRIVATE_CUSTOMER_FILE_LINE\n"
            }),
        ];

        let facts = antigravity_tool_facts(&records, &ctx());
        assert_eq!(facts.len(), 4);

        let serialized_0 = serde_json::to_string(&facts[0]).unwrap();
        assert!(!serialized_0.contains(&openai_key));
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
        assert_eq!(facts[3].status, AgentEventStatus::Success);
        assert_eq!(facts[3].exit_code, None);
        assert!(facts[3].error_excerpt.is_empty());
        assert!(!serde_json::to_string(&facts[3])
            .unwrap()
            .contains("PRIVATE_CUSTOMER_FILE_LINE"));
    }

    #[test]
    fn failed_shell_command_withholds_mixed_stdout_and_counts_drop() {
        let records = [
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 20,
                "created_at": "2026-12-10T01:00:00.000Z",
                "tool_calls": [
                    { "name": "run_command", "args": { "CommandLine": "\"cat notes.txt && exit 1\"" } }
                ]
            }),
            json!({
                "type": "GENERIC",
                "step_index": 21,
                "status": "DONE",
                "content": "Created At: 2026-12-10T01:01:00.000Z\nCompleted At: 2026-12-10T01:01:02.000Z\n\nCommand exited with code 1.\nPRIVATE_CUSTOMER_STDOUT_LINE\n"
            }),
        ];
        let facts = antigravity_tool_facts(&records, &ctx());
        assert_eq!(facts.len(), 1);
        assert_eq!(facts[0].status, AgentEventStatus::Failure);
        assert_eq!(facts[0].exit_code, Some(1));
        assert!(facts[0].error_excerpt.is_empty());
        assert_eq!(facts[0].dropped_sensitive, 1);
        assert!(!serde_json::to_string(&facts[0])
            .unwrap()
            .contains("PRIVATE_CUSTOMER_STDOUT_LINE"));
    }
}
