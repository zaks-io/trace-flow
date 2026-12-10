// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. One unpriced `AgentMessageFact` per Antigravity USER_INPUT or
// PLANNER_RESPONSE step, preserving uncached input, cache read, and total output tokens verbatim.

//! Antigravity `AgentMessageFact` emission.
//!
//! [`antigravity_message_facts`] turns an Antigravity `transcript.jsonl` into one
//! [`AgentMessageFact`] per conversational turn (`USER_INPUT` and `PLANNER_RESPONSE`).
//!
//! Verified token semantics (1:1 against live Trace Flow traces):
//! - `input_tokens` on `PLANNER_RESPONSE` is already **uncached** input tokens.
//! - `cache_read_tokens` is cached prompt input tokens.
//! - `output_tokens` already **includes** reasoning/thinking tokens.
//! - `model` passes through verbatim (e.g. `gemini-4-neon-xhigh`); server-side pricing resolves
//!   exact overrides and effort-suffix fallbacks to the canonical `google` catalog.

use collector_contracts::enums::{AgentMessageRole, CacheCoverage, TokenCoverage};
use collector_contracts::facts::AgentMessageFact;
use serde_json::Value;

use crate::antigravity_records::{
    is_subagent_spawn_call, record_event_at, record_type, step_event_id,
};
use crate::session_context::SessionContext;

fn non_negative_i64(record: &Value, key: &str) -> Option<i64> {
    record.get(key).and_then(Value::as_i64).filter(|&v| v >= 0)
}

/// Emits one [`AgentMessageFact`] per `USER_INPUT` and `PLANNER_RESPONSE` step in document order.
pub fn antigravity_message_facts(records: &[Value], ctx: &SessionContext) -> Vec<AgentMessageFact> {
    let mut facts = Vec::new();
    let mut turn_index = 0i64;
    let is_sidechain = ctx.agent_depth > 0;
    let parent_vendor_session_id = if is_sidechain {
        ctx.parent_vendor_session_id.clone()
    } else {
        String::new()
    };

    for (pos, record) in records.iter().enumerate() {
        let Some(kind) = record_type(record) else {
            continue;
        };
        match kind {
            "USER_INPUT" => {
                facts.push(AgentMessageFact {
                    parent_vendor_session_id: parent_vendor_session_id.clone(),
                    vendor_session_id: ctx.vendor_session_id.clone(),
                    vendor_message_id: Some(step_event_id(record, pos)),
                    turn_index,
                    role: AgentMessageRole::User,
                    event_at: record_event_at(record, ctx),
                    model: String::new(),
                    input_tokens: 0,
                    output_tokens: 0,
                    cache_read_tokens: 0,
                    cache_creation_tokens: 0,
                    cache_creation_5m_tokens: 0,
                    cache_creation_1h_tokens: 0,
                    reasoning_tokens: 0,
                    token_coverage: TokenCoverage::Missing,
                    cache_coverage: CacheCoverage::Missing,
                    agent_depth: ctx.agent_depth,
                    is_subagent_spawn: false,
                    is_sidechain,
                    agent_id: ctx.agent_id.clone(),
                    normalized_git_remote: ctx.normalized_git_remote.clone(),
                    repo_path_fallback: ctx.repo_path_fallback.clone(),
                    git_branch: ctx.git_branch.clone(),
                    git_head_sha: ctx.git_head_sha.clone(),
                    vendor_started_at: ctx.vendor_started_at,
                    dropped_sensitive: 0,
                });
                turn_index += 1;
            }
            "PLANNER_RESPONSE" => {
                let input = non_negative_i64(record, "input_tokens");
                let output = non_negative_i64(record, "output_tokens");
                let cache_read = non_negative_i64(record, "cache_read_tokens");
                let reasoning = non_negative_i64(record, "reasoning_tokens");
                let has_any_tokens = input.is_some()
                    || output.is_some()
                    || cache_read.is_some()
                    || reasoning.is_some();
                let token_coverage = if input.is_some() && output.is_some() {
                    TokenCoverage::Full
                } else if has_any_tokens {
                    TokenCoverage::Partial
                } else {
                    TokenCoverage::Missing
                };
                let is_subagent_spawn = record
                    .get("tool_calls")
                    .and_then(Value::as_array)
                    .is_some_and(|calls| calls.iter().any(is_subagent_spawn_call));

                facts.push(AgentMessageFact {
                    parent_vendor_session_id: parent_vendor_session_id.clone(),
                    vendor_session_id: ctx.vendor_session_id.clone(),
                    vendor_message_id: Some(step_event_id(record, pos)),
                    turn_index,
                    role: AgentMessageRole::Assistant,
                    event_at: record_event_at(record, ctx),
                    model: record
                        .get("model")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    input_tokens: input.unwrap_or(0),
                    output_tokens: output.unwrap_or(0),
                    cache_read_tokens: cache_read.unwrap_or(0),
                    cache_creation_tokens: 0,
                    cache_creation_5m_tokens: 0,
                    cache_creation_1h_tokens: 0,
                    reasoning_tokens: reasoning.unwrap_or(0),
                    token_coverage,
                    cache_coverage: if cache_read.is_some() {
                        CacheCoverage::Full
                    } else {
                        CacheCoverage::Missing
                    },
                    agent_depth: ctx.agent_depth,
                    is_subagent_spawn,
                    is_sidechain,
                    agent_id: ctx.agent_id.clone(),
                    normalized_git_remote: ctx.normalized_git_remote.clone(),
                    repo_path_fallback: ctx.repo_path_fallback.clone(),
                    git_branch: ctx.git_branch.clone(),
                    git_head_sha: ctx.git_head_sha.clone(),
                    vendor_started_at: ctx.vendor_started_at,
                    dropped_sensitive: 0,
                });
                turn_index += 1;
            }
            _ => {}
        }
    }

    facts
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ctx() -> SessionContext {
        SessionContext {
            parent_vendor_session_id: String::new(),
            vendor_session_id: "agy-conv-1".to_string(),
            agent_id: String::new(),
            normalized_git_remote: "github.com/acme/trace-flow".to_string(),
            repo_path_fallback: "trace-flow".to_string(),
            git_branch: "main".to_string(),
            git_head_sha: String::new(),
            vendor_started_at: Some(1_796_860_000_000),
            agent_depth: 0,
            repo_root: "/work/trace-flow".to_string(),
        }
    }

    #[test]
    fn emits_user_and_planner_messages_with_exact_token_accounting() {
        let records = [
            json!({
                "type": "USER_INPUT",
                "step_index": 0,
                "created_at": "2026-12-10T01:00:00.000Z",
                "content": "Add neon and muse support"
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 1,
                "created_at": "2026-12-10T01:00:02.000Z",
                "model": "gemini-4-neon-xhigh",
                "input_tokens": 1829,
                "cache_read_tokens": 60725,
                "output_tokens": 1159,
                "tool_calls": [
                    { "name": "invoke_subagent", "args": { "TypeName": "\"research\"" } }
                ]
            }),
            json!({
                "type": "GENERIC",
                "step_index": 2,
                "status": "DONE",
                "content": "Created At: 2026-12-10T01:00:02Z\nCompleted At: 2026-12-10T01:00:03Z\n"
            }),
            json!({
                "type": "SYSTEM_MESSAGE",
                "step_index": 3,
                "content": "notification"
            }),
        ];

        let facts = antigravity_message_facts(&records, &ctx());
        assert_eq!(facts.len(), 2);

        assert_eq!(facts[0].role, AgentMessageRole::User);
        assert_eq!(facts[0].vendor_message_id.as_deref(), Some("step:0"));
        assert_eq!(facts[0].turn_index, 0);
        assert_eq!(facts[0].token_coverage, TokenCoverage::Missing);
        assert_eq!(facts[0].cache_coverage, CacheCoverage::Missing);

        assert_eq!(facts[1].role, AgentMessageRole::Assistant);
        assert_eq!(facts[1].vendor_message_id.as_deref(), Some("step:1"));
        assert_eq!(facts[1].turn_index, 1);
        assert_eq!(facts[1].model, "gemini-4-neon-xhigh");
        assert_eq!(facts[1].input_tokens, 1829);
        assert_eq!(facts[1].cache_read_tokens, 60725);
        assert_eq!(facts[1].output_tokens, 1159);
        assert_eq!(facts[1].token_coverage, TokenCoverage::Full);
        assert_eq!(facts[1].cache_coverage, CacheCoverage::Full);
        assert!(facts[1].is_subagent_spawn);
        assert!(!facts[1].is_sidechain);
    }

    #[test]
    fn child_session_carries_parent_id_depth_and_sidechain() {
        let mut child_ctx = ctx();
        child_ctx.parent_vendor_session_id = "parent-conv".to_string();
        child_ctx.agent_depth = 1;

        let records = [json!({
            "type": "PLANNER_RESPONSE",
            "step_index": 0,
            "model": "gemini-4-neon",
            "input_tokens": 100,
            "output_tokens": 20
        })];
        let facts = antigravity_message_facts(&records, &child_ctx);
        assert_eq!(facts.len(), 1);
        assert_eq!(facts[0].parent_vendor_session_id, "parent-conv");
        assert_eq!(facts[0].agent_depth, 1);
        assert!(facts[0].is_sidechain);
        assert_eq!(facts[0].cache_coverage, CacheCoverage::Missing);
    }

    #[test]
    fn marks_incomplete_planner_token_counts_as_partial_coverage() {
        let records = [
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 0,
                "model": "gemini-4-neon",
                "input_tokens": 250
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 1,
                "model": "gemini-4-neon",
                "cache_read_tokens": 800
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 2,
                "model": "gemini-4-neon"
            }),
        ];
        let facts = antigravity_message_facts(&records, &ctx());
        assert_eq!(facts.len(), 3);

        assert_eq!(facts[0].input_tokens, 250);
        assert_eq!(facts[0].output_tokens, 0);
        assert_eq!(facts[0].token_coverage, TokenCoverage::Partial);

        assert_eq!(facts[1].cache_read_tokens, 800);
        assert_eq!(facts[1].token_coverage, TokenCoverage::Partial);
        assert_eq!(facts[1].cache_coverage, CacheCoverage::Full);

        assert_eq!(facts[2].token_coverage, TokenCoverage::Missing);
        assert_eq!(facts[2].cache_coverage, CacheCoverage::Missing);
    }
}
