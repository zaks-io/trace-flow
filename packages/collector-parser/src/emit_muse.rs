// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. One unpriced `AgentMessageFact` per Muse user intent and model
// completion, preserving provider-aware uncached input, cache, reasoning, and output tokens.

//! Muse Code `AgentMessageFact` emission.
//!
//! [`muse_message_facts`] turns a Muse `session.jsonl` into one [`AgentMessageFact`] per user
//! intent (`runtime.user_intent.accepted`) and assistant completion (`model_completed` inside
//! `runtime.session` run records).
//!
//! Token accounting follows Muse's documented `TokenUsage` contract:
//! - When `prompt_tokens` is recorded, uncached input is `prompt_tokens - cache_read - cache_write`.
//! - Otherwise, for Anthropic sessions (`provider_id` contains `anthropic`), `input_tokens` is
//!   already uncached; for Meta/OpenAI sessions, `input_tokens` includes `cached_tokens`, so
//!   uncached input is `input_tokens.saturating_sub(cache_read_tokens)`.
//! - `output_tokens` already includes `reasoning_tokens`.

use collector_contracts::enums::{AgentMessageRole, CacheCoverage, TokenCoverage};
use collector_contracts::facts::AgentMessageFact;
use serde_json::Value;

use crate::muse_records::{
    extract_model_update, payload_type, record_event_at, record_event_id, run_event,
    session_provider_id,
};
use crate::session_context::SessionContext;

fn non_negative_i64(obj: &Value, keys: &[&str]) -> Option<i64> {
    for key in keys {
        if let Some(v) = obj.get(*key).and_then(Value::as_i64).filter(|&v| v >= 0) {
            return Some(v);
        }
    }
    None
}

struct ParsedMuseUsage {
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_creation_tokens: i64,
    reasoning_tokens: i64,
    token_coverage: TokenCoverage,
    cache_coverage: CacheCoverage,
}

fn parse_usage(event: &Value, provider_is_anthropic: bool) -> Option<ParsedMuseUsage> {
    let usage = event.get("usage").filter(|v| v.is_object());
    let raw_input = usage.and_then(|u| non_negative_i64(u, &["input_tokens", "inputTokens"]));
    let raw_output = usage.and_then(|u| non_negative_i64(u, &["output_tokens", "outputTokens"]));
    let cache_read = usage.and_then(|u| {
        non_negative_i64(
            u,
            &[
                "cache_read_tokens",
                "cacheReadTokens",
                "cached_tokens",
                "cachedTokens",
            ],
        )
    });
    let cache_creation = usage.and_then(|u| {
        non_negative_i64(
            u,
            &[
                "cache_write_tokens",
                "cacheWriteTokens",
                "cache_creation_tokens",
                "cacheCreationTokens",
            ],
        )
    });
    let reasoning =
        usage.and_then(|u| non_negative_i64(u, &["reasoning_tokens", "reasoningTokens"]));
    let prompt_tokens = non_negative_i64(event, &["prompt_tokens", "promptTokens"])
        .or_else(|| usage.and_then(|u| non_negative_i64(u, &["prompt_tokens", "promptTokens"])));

    if raw_input.is_none()
        && raw_output.is_none()
        && cache_read.is_none()
        && cache_creation.is_none()
        && reasoning.is_none()
        && prompt_tokens.is_none()
    {
        return None;
    }

    let cache_read_val = cache_read.unwrap_or(0);
    let cache_creation_val = cache_creation.unwrap_or(0);
    // Floor derived uncached input at 0 (never negative) and downgrade coverage to Partial when
    // totals are missing or smaller than the reported cache buckets.
    let (uncached_input, input_complete) = if let Some(total_prompt) = prompt_tokens {
        let cache_total = cache_read_val.saturating_add(cache_creation_val);
        if total_prompt >= cache_total {
            (total_prompt - cache_total, true)
        } else {
            (0, false)
        }
    } else if provider_is_anthropic {
        match raw_input {
            Some(input) => (input, true),
            None => (0, false),
        }
    } else {
        match raw_input {
            Some(input) if input >= cache_read_val => (input - cache_read_val, true),
            Some(_) | None => (0, false),
        }
    };

    let token_coverage = if input_complete && raw_output.is_some() {
        TokenCoverage::Full
    } else {
        TokenCoverage::Partial
    };

    let cache_coverage = if cache_read.is_some() || cache_creation.is_some() {
        CacheCoverage::Full
    } else {
        CacheCoverage::Missing
    };

    Some(ParsedMuseUsage {
        input_tokens: uncached_input,
        output_tokens: raw_output.unwrap_or(0),
        cache_read_tokens: cache_read_val,
        cache_creation_tokens: cache_creation_val,
        reasoning_tokens: reasoning.unwrap_or(0),
        token_coverage,
        cache_coverage,
    })
}

fn event_spawns_subagent(event: &Value) -> bool {
    let Some(calls) = event.get("tool_calls").and_then(Value::as_array) else {
        return false;
    };
    calls.iter().any(|call| {
        call.get("name")
            .or_else(|| call.get("tool_name"))
            .and_then(Value::as_str)
            .is_some_and(|name| {
                let lower = name.to_ascii_lowercase();
                lower.contains("subagent")
                    || lower == "spawn_agent"
                    || lower == "delegate_task"
                    || lower == "agent"
            })
    })
}

/// Emits one [`AgentMessageFact`] per user intent and `model_completed` turn in a Muse session.
pub fn muse_message_facts(records: &[Value], ctx: &SessionContext) -> Vec<AgentMessageFact> {
    let provider_is_anthropic = session_provider_id(records)
        .is_some_and(|provider| provider.to_ascii_lowercase().contains("anthropic"));

    let mut facts = Vec::new();
    let mut turn_index = 0i64;
    let mut active_model = String::new();
    let is_sidechain = ctx.agent_depth > 0;
    let parent_vendor_session_id = if is_sidechain {
        ctx.parent_vendor_session_id.clone()
    } else {
        String::new()
    };

    for (pos, record) in records.iter().enumerate() {
        if let Some(model) = extract_model_update(record) {
            active_model = model.to_string();
        }

        let Some(pt) = payload_type(record) else {
            continue;
        };

        if pt == "runtime.user_intent.accepted" {
            facts.push(AgentMessageFact {
                parent_vendor_session_id: parent_vendor_session_id.clone(),
                vendor_session_id: ctx.vendor_session_id.clone(),
                vendor_message_id: Some(record_event_id(record, pos)),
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
            continue;
        }

        let Some(event) = run_event(record) else {
            continue;
        };
        let is_model_completed = event.get("kind").and_then(Value::as_str)
            == Some("model_completed")
            || pt == "runtime.model.completed";
        if !is_model_completed {
            continue;
        }

        let parsed_usage = parse_usage(event, provider_is_anthropic);
        let (
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_creation_tokens,
            reasoning_tokens,
            token_coverage,
            cache_coverage,
        ) = match parsed_usage {
            Some(u) => (
                u.input_tokens,
                u.output_tokens,
                u.cache_read_tokens,
                u.cache_creation_tokens,
                u.reasoning_tokens,
                u.token_coverage,
                u.cache_coverage,
            ),
            None => (
                0,
                0,
                0,
                0,
                0,
                TokenCoverage::Missing,
                CacheCoverage::Missing,
            ),
        };

        let model = extract_model_update(record)
            .map(str::to_string)
            .unwrap_or_else(|| active_model.clone());

        facts.push(AgentMessageFact {
            parent_vendor_session_id: parent_vendor_session_id.clone(),
            vendor_session_id: ctx.vendor_session_id.clone(),
            vendor_message_id: Some(record_event_id(record, pos)),
            turn_index,
            role: AgentMessageRole::Assistant,
            event_at: record_event_at(record, ctx),
            model,
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_creation_tokens,
            cache_creation_5m_tokens: 0,
            cache_creation_1h_tokens: 0,
            reasoning_tokens,
            token_coverage,
            cache_coverage,
            agent_depth: ctx.agent_depth,
            is_subagent_spawn: event_spawns_subagent(event),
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

    facts
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ctx() -> SessionContext {
        SessionContext {
            vendor_session_id: "muse-sess-1".to_string(),
            normalized_git_remote: "github.com/acme/trace-flow".to_string(),
            repo_path_fallback: "trace-flow".to_string(),
            git_branch: "main".to_string(),
            vendor_started_at: Some(1_796_863_843_358),
            repo_root: "/work/trace-flow".to_string(),
            ..SessionContext::default()
        }
    }

    #[test]
    fn emits_user_intent_and_meta_model_completed_subtracting_cached_tokens() {
        let records = [
            json!({
                "schema_version": 1,
                "seq": 1,
                "recorded_at": 1_796_863_843_358_805i64,
                "stream": { "kind": "session", "id": "muse-sess-1" },
                "payload_type": "runtime.session.metadata",
                "payload": {
                    "record": {
                        "workspace_root": "/work/trace-flow",
                        "provider_id": "meta",
                        "model_id": "muse-wonder-full-1.0"
                    }
                }
            }),
            json!({
                "schema_version": 1,
                "seq": 2,
                "recorded_at": 1_796_863_844_000_000i64,
                "payload_type": "runtime.user_intent.accepted",
                "payload": { "intent_id": "intent-1", "surface": "cli" }
            }),
            json!({
                "schema_version": 1,
                "seq": 3,
                "recorded_at": 1_796_863_846_500_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "model_completed",
                        "duration_ms": 2500,
                        "usage": {
                            "input_tokens": 10_000,
                            "cached_tokens": 8_000,
                            "output_tokens": 600,
                            "reasoning_tokens": 200
                        }
                    }
                }
            }),
        ];

        let facts = muse_message_facts(&records, &ctx());
        assert_eq!(facts.len(), 2);

        assert_eq!(facts[0].role, AgentMessageRole::User);
        assert_eq!(facts[0].vendor_message_id.as_deref(), Some("seq:2"));
        assert_eq!(facts[0].event_at, 1_796_863_844_000);
        assert_eq!(facts[0].token_coverage, TokenCoverage::Missing);

        assert_eq!(facts[1].role, AgentMessageRole::Assistant);
        assert_eq!(facts[1].vendor_message_id.as_deref(), Some("seq:3"));
        assert_eq!(facts[1].event_at, 1_796_863_846_500);
        assert_eq!(facts[1].model, "muse-wonder-full-1.0");
        assert_eq!(facts[1].input_tokens, 2_000);
        assert_eq!(facts[1].cache_read_tokens, 8_000);
        assert_eq!(facts[1].output_tokens, 600);
        assert_eq!(facts[1].reasoning_tokens, 200);
        assert_eq!(facts[1].token_coverage, TokenCoverage::Full);
        assert_eq!(facts[1].cache_coverage, CacheCoverage::Full);
    }

    #[test]
    fn preserves_anthropic_uncached_input_when_provider_is_anthropic() {
        let records = [
            json!({
                "seq": 1,
                "recorded_at": 1_796_863_843_358_805i64,
                "payload_type": "runtime.session.metadata",
                "payload": { "record": { "provider_id": "anthropic", "model_id": "claude-opus-4-7" } }
            }),
            json!({
                "seq": 2,
                "recorded_at": 1_796_863_846_500_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "model_completed",
                        "usage": {
                            "input_tokens": 500,
                            "cache_read_tokens": 10_000,
                            "cache_write_tokens": 200,
                            "output_tokens": 300,
                            "reasoning_tokens": 0
                        }
                    }
                }
            }),
        ];

        let facts = muse_message_facts(&records, &ctx());
        assert_eq!(facts.len(), 1);
        assert_eq!(facts[0].input_tokens, 500);
        assert_eq!(facts[0].cache_read_tokens, 10_000);
        assert_eq!(facts[0].cache_creation_tokens, 200);
        assert_eq!(facts[0].output_tokens, 300);
        assert_eq!(facts[0].token_coverage, TokenCoverage::Full);
    }

    #[test]
    fn partial_or_inconsistent_usage_never_emits_negative_input_tokens() {
        let records = [
            json!({
                "seq": 1,
                "recorded_at": 1_796_863_843_358_805i64,
                "payload_type": "runtime.session.metadata",
                "payload": { "record": { "provider_id": "meta", "model_id": "muse-wonder-full-1.0" } }
            }),
            // cache_read present with input_tokens omitted: must clamp uncached input to 0, not -500.
            json!({
                "seq": 2,
                "recorded_at": 1_796_863_844_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "model_completed",
                        "usage": {
                            "cache_read_tokens": 500,
                            "output_tokens": 40
                        }
                    }
                }
            }),
            // cached_tokens exceeding input_tokens: must clamp uncached input to 0 and mark Partial.
            json!({
                "seq": 3,
                "recorded_at": 1_796_863_845_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "model_completed",
                        "usage": {
                            "input_tokens": 200,
                            "cached_tokens": 500,
                            "output_tokens": 40
                        }
                    }
                }
            }),
            // Missing output_tokens: must mark Partial.
            json!({
                "seq": 4,
                "recorded_at": 1_796_863_846_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "model_completed",
                        "usage": {
                            "input_tokens": 1000,
                            "cached_tokens": 400
                        }
                    }
                }
            }),
            // Top-level prompt_tokens with no nested usage object: must preserve as Partial.
            json!({
                "seq": 5,
                "recorded_at": 1_796_863_847_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "model_completed",
                        "prompt_tokens": 1500
                    }
                }
            }),
            // Nested usage with only reasoning_tokens: must preserve as Partial.
            json!({
                "seq": 6,
                "recorded_at": 1_796_863_848_000_000i64,
                "payload_type": "runtime.session",
                "payload": {
                    "kind": "run",
                    "event": {
                        "kind": "model_completed",
                        "usage": {
                            "reasoning_tokens": 300
                        }
                    }
                }
            }),
        ];

        let facts = muse_message_facts(&records, &ctx());
        assert_eq!(facts.len(), 5);

        assert_eq!(facts[0].input_tokens, 0);
        assert_eq!(facts[0].cache_read_tokens, 500);
        assert_eq!(facts[0].output_tokens, 40);
        assert_eq!(facts[0].token_coverage, TokenCoverage::Partial);
        assert_eq!(facts[0].cache_coverage, CacheCoverage::Full);

        assert_eq!(facts[1].input_tokens, 0);
        assert_eq!(facts[1].cache_read_tokens, 500);
        assert_eq!(facts[1].token_coverage, TokenCoverage::Partial);

        assert_eq!(facts[2].input_tokens, 600);
        assert_eq!(facts[2].output_tokens, 0);
        assert_eq!(facts[2].token_coverage, TokenCoverage::Partial);

        assert_eq!(facts[3].input_tokens, 1500);
        assert_eq!(facts[3].output_tokens, 0);
        assert_eq!(facts[3].token_coverage, TokenCoverage::Partial);
        assert_eq!(facts[3].cache_coverage, CacheCoverage::Missing);

        assert_eq!(facts[4].input_tokens, 0);
        assert_eq!(facts[4].output_tokens, 0);
        assert_eq!(facts[4].reasoning_tokens, 300);
        assert_eq!(facts[4].token_coverage, TokenCoverage::Partial);
        assert_eq!(facts[4].cache_coverage, CacheCoverage::Missing);
    }
}
