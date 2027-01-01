// SPDX-License-Identifier: Apache-2.0
// Parity tests verifying streaming JSONL parsers emit identical `AgentIngestFacts` to the
// reference `serde_json::Value` pipeline (`assemble::session_facts`).

use std::io::BufReader;

use collector_contracts::enums::AgentSource;
use collector_parser::assemble::session_facts;
use collector_parser::lenient_de::read_jsonl_lines;
use collector_parser::session_context::SessionContext;
use collector_parser::stream_antigravity::{AntigravityLine, AntigravitySessionStream};
use collector_parser::stream_claude::{ClaudeLine, ClaudeSessionStream};
use collector_parser::stream_codex::{CodexLine, CodexSessionStream};
use collector_parser::stream_muse::{MuseLine, MuseSessionStream};
use serde_json::{json, Value};

fn ctx(session_id: &str) -> SessionContext {
    SessionContext {
        parent_vendor_session_id: String::new(),
        vendor_session_id: session_id.to_string(),
        agent_id: "agent-test".to_string(),
        normalized_git_remote: "github.com/acme/trace-flow".to_string(),
        repo_path_fallback: "trace-flow".to_string(),
        git_branch: "main".to_string(),
        git_head_sha: "deadbeef".to_string(),
        vendor_started_at: Some(1_778_964_000_000),
        agent_depth: 0,
        repo_root: "/work/trace-flow".to_string(),
    }
}

fn to_jsonl(records: &[Value]) -> String {
    let mut out = String::new();
    for rec in records {
        out.push_str(&serde_json::to_string(rec).unwrap());
        out.push('\n');
    }
    out
}

fn assert_claude_parity(jsonl: &str, ctx: &SessionContext) {
    let mut ref_records = Vec::new();
    let mut ref_skipped = 0u32;
    for line in jsonl.lines() {
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(line) {
            Ok(v) => ref_records.push(v),
            Err(_) => ref_skipped += 1,
        }
    }
    let expected = session_facts(AgentSource::Claude, &ref_records, ctx);

    let mut stream = ClaudeSessionStream::new();
    let stats = read_jsonl_lines(BufReader::new(jsonl.as_bytes()), |line: ClaudeLine| {
        stream.push_line(line);
    })
    .unwrap();
    assert_eq!(stats.skipped_lines, ref_skipped);
    let actual = stream.finish(ctx);
    assert_eq!(actual, expected);
}

fn assert_codex_parity(jsonl: &str, ctx: &SessionContext) {
    let mut ref_records = Vec::new();
    let mut ref_skipped = 0u32;
    for line in jsonl.lines() {
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(line) {
            Ok(v) => ref_records.push(v),
            Err(_) => ref_skipped += 1,
        }
    }
    let expected = session_facts(AgentSource::Codex, &ref_records, ctx);

    let mut stream = CodexSessionStream::new();
    let stats = read_jsonl_lines(BufReader::new(jsonl.as_bytes()), |line: CodexLine| {
        stream.push_line(line);
    })
    .unwrap();
    assert_eq!(stats.skipped_lines, ref_skipped);
    let actual = stream.finish(ctx);
    assert_eq!(actual, expected);
}

fn assert_antigravity_parity(jsonl: &str, ctx: &SessionContext) {
    let mut ref_records = Vec::new();
    let mut ref_skipped = 0u32;
    for line in jsonl.lines() {
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(line) {
            Ok(v) => ref_records.push(v),
            Err(_) => ref_skipped += 1,
        }
    }
    let expected = session_facts(AgentSource::Antigravity, &ref_records, ctx);

    let mut stream = AntigravitySessionStream::new();
    let stats = read_jsonl_lines(BufReader::new(jsonl.as_bytes()), |line: AntigravityLine| {
        stream.push_line(line);
    })
    .unwrap();
    assert_eq!(stats.skipped_lines, ref_skipped);
    let actual = stream.finish(ctx);
    assert_eq!(actual, expected);
}

fn assert_muse_parity(jsonl: &str, ctx: &SessionContext) {
    let mut ref_records = Vec::new();
    let mut ref_skipped = 0u32;
    for line in jsonl.lines() {
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(line) {
            Ok(v) => ref_records.push(v),
            Err(_) => ref_skipped += 1,
        }
    }
    let expected = session_facts(AgentSource::Muse, &ref_records, ctx);

    let mut stream = MuseSessionStream::new();
    let stats = read_jsonl_lines(BufReader::new(jsonl.as_bytes()), |line: MuseLine| {
        stream.push_line(line);
    })
    .unwrap();
    assert_eq!(stats.skipped_lines, ref_skipped);
    let actual = stream.finish(ctx);
    assert_eq!(actual, expected);
}

#[test]
fn claude_streaming_matches_reference_across_forks_reappends_tools_and_oversized_lines() {
    let huge_stdout = "x".repeat(320 * 1024);
    let records = vec![
        // Copied from parent session (should be dropped by fork filter).
        json!({
            "type": "user",
            "sessionId": "parent-sess",
            "forkedFrom": { "sessionId": "parent-sess" },
            "uuid": "parent-u1",
            "timestamp": "2026-05-16T20:50:00Z",
            "message": { "role": "user", "content": "parent prompt https://github.com/acme/trace-flow/pull/1" }
        }),
        // Real session begins.
        json!({
            "type": "user",
            "sessionId": "child-sess",
            "cwd": "/work/trace-flow",
            "gitBranch": "feat/stream",
            "uuid": "u1",
            "timestamp": "2026-05-16T20:53:00Z",
            "message": { "role": "user", "content": "check https://github.com/acme/trace-flow/pull/42" }
        }),
        // Streaming assistant message split across two chunks (same message.id), plus tools and subagent spawn.
        json!({
            "type": "assistant",
            "sessionId": "child-sess",
            "uuid": "a1",
            "timestamp": "2026-05-16T20:53:01Z",
            "message": {
                "id": "msg_1",
                "model": "claude-opus-4-7",
                "usage": {
                    "input_tokens": 100,
                    "output_tokens": 10,
                    "cache_read_input_tokens": 500,
                    "cache_creation_input_tokens": 200,
                    "cache_creation": { "ephemeral_5m_input_tokens": 150, "ephemeral_1h_input_tokens": 50 }
                },
                "content": [
                    { "type": "thinking", "thinking": "long private reasoning" },
                    { "type": "text", "text": "Opening https://github.com/acme/trace-flow/pull/99" },
                    { "type": "tool_use", "id": "tu_bash", "name": "Bash", "input": { "command": "rg -n foo src/main.rs" } },
                    { "type": "tool_use", "id": "tu_edit", "name": "Edit", "input": { "file_path": "/work/trace-flow/src/lib.rs", "old_string": "a", "new_string": "b" } },
                    { "type": "tool_use", "id": "tu_sub", "name": "Agent", "input": { "prompt": "explore" } }
                ]
            }
        }),
        json!({
            "type": "assistant",
            "sessionId": "child-sess",
            "uuid": "a2",
            "timestamp": "2026-05-16T20:53:02Z",
            "message": {
                "id": "msg_1",
                "model": "claude-opus-4-7",
                "usage": {
                    "input_tokens": 100,
                    "output_tokens": 45,
                    "cache_read_input_tokens": 500,
                    "cache_creation_input_tokens": 200,
                    "cache_creation": { "ephemeral_5m_input_tokens": 150, "ephemeral_1h_input_tokens": 50 }
                },
                "content": [
                    { "type": "text", "text": "Done checking." }
                ]
            }
        }),
        // Oversized (> 256 KiB) tool_result line with sidecar duration & error.
        json!({
            "type": "user",
            "sessionId": "child-sess",
            "uuid": "u2",
            "timestamp": "2026-05-16T20:53:05Z",
            "toolUseResult": {
                "stdout": huge_stdout,
                "stderr": "fatal: /Users/alice/repo/file not found",
                "interrupted": false,
                "durationMs": 420
            },
            "message": {
                "role": "user",
                "content": [
                    {
                        "type": "tool_result",
                        "tool_use_id": "tu_bash",
                        "is_error": true,
                        "content": format!("prefix {} https://github.com/acme/trace-flow/pull/101", "y".repeat(64 * 1024))
                    },
                    {
                        "type": "tool_result",
                        "tool_use_id": "tu_edit",
                        "is_error": false,
                        "content": [{ "type": "text", "text": "ok" }]
                    }
                ]
            }
        }),
        // Compact boundary re-append duplicating u1 & a1 (must be ignored).
        json!({
            "type": "user",
            "sessionId": "child-sess",
            "uuid": "u1",
            "timestamp": "2026-05-16T20:53:00Z",
            "message": { "role": "user", "content": "reappended u1" }
        }),
        // Non-object JSON line + malformed line test handled below.
        json!(12345),
    ];

    let mut jsonl = to_jsonl(&records);
    jsonl.push_str("{broken json\n   \n");
    assert_claude_parity(&jsonl, &ctx("child-sess"));
}

#[test]
fn codex_streaming_matches_reference_across_continuation_rollback_custom_exec_and_patches() {
    let huge_output = format!(
        "Chunk ID: 1\nProcess exited with code 1\nOutput:\n{}\nhttps://github.com/acme/trace-flow/pull/55\n",
        "z".repeat(300 * 1024)
    );
    let patch = "*** Begin Patch\n*** Add File: src/new.rs\n+fn f() {}\n*** Update File: src/lib.rs\n*** Delete File: ../outside.rs\n*** End Patch\n";
    let records = vec![
        json!({
            "type": "session_meta",
            "timestamp": "2026-05-16T20:52:00.000Z",
            "payload": {
                "id": "codex-1",
                "cwd": "/work/trace-flow",
                "timestamp": "2026-05-16T20:52:00.000Z",
                "git": { "branch": "main", "commit_hash": "deadbeef" }
            }
        }),
        json!({
            "type": "turn_context",
            "timestamp": "2026-05-16T20:52:01.000Z",
            "payload": {
                "model": "gpt-5.4",
                "cwd": "/work/trace-flow",
                "approval_policy": "on-request",
                "sandbox_policy": { "type": "workspace-write" },
                "effort": "high"
            }
        }),
        json!({
            "type": "response_item",
            "timestamp": "2026-05-16T20:52:02.000Z",
            "payload": {
                "type": "message",
                "role": "user",
                "content": [{ "type": "input_text", "text": "Fix https://github.com/acme/trace-flow/pull/10" }]
            }
        }),
        json!({
            "type": "response_item",
            "timestamp": "2026-05-16T20:52:03.000Z",
            "payload": {
                "type": "function_call",
                "name": "exec_command",
                "call_id": "c1",
                "arguments": serde_json::to_string(&json!({ "cmd": "cargo test --workspace" })).unwrap()
            }
        }),
        json!({
            "type": "response_item",
            "timestamp": "2026-05-16T20:52:05.500Z",
            "payload": {
                "type": "function_call_output",
                "call_id": "c1",
                "output": huge_output
            }
        }),
        json!({
            "type": "response_item",
            "timestamp": "2026-05-16T20:52:06.000Z",
            "payload": {
                "type": "function_call",
                "name": "apply_patch",
                "call_id": "c2",
                "arguments": serde_json::to_string(&json!({ "input": patch })).unwrap()
            }
        }),
        json!({
            "type": "response_item",
            "timestamp": "2026-05-16T20:52:07.000Z",
            "payload": {
                "type": "custom_tool_call",
                "name": "exec",
                "call_id": "cust1",
                "input": "await tools.exec_command({cmd: \"pwd\"});"
            }
        }),
        json!({
            "type": "response_item",
            "timestamp": "2026-05-16T20:52:08.250Z",
            "payload": {
                "type": "custom_tool_call_output",
                "call_id": "cust1",
                "output": [
                    { "type": "input_image", "image_url": "data:image/png;base64,AA==" },
                    { "type": "input_text", "text": "Script failed\nOutput:\ncannot open /Users/bob/secret" }
                ]
            }
        }),
        json!({
            "type": "event_msg",
            "timestamp": "2026-05-16T20:52:09.000Z",
            "payload": {
                "type": "token_count",
                "info": {
                    "total_token_usage": {
                        "input_tokens": 1200,
                        "cached_input_tokens": 800,
                        "output_tokens": 300,
                        "reasoning_output_tokens": 100,
                        "total_tokens": 1500
                    },
                    "last_token_usage": {
                        "input_tokens": 1200,
                        "cached_input_tokens": 800,
                        "output_tokens": 300,
                        "reasoning_output_tokens": 100,
                        "total_tokens": 1500
                    }
                }
            }
        }),
        json!({
            "type": "response_item",
            "timestamp": "2026-05-16T20:52:10.000Z",
            "payload": {
                "type": "message",
                "role": "assistant",
                "content": [{ "type": "output_text", "text": "Updated https://github.com/acme/trace-flow/pull/55" }]
            }
        }),
        // Simulated rollback: total_token_usage drops below previous cumulative.
        json!({
            "type": "response_item",
            "timestamp": "2026-05-16T20:52:11.000Z",
            "payload": { "type": "message", "role": "user", "content": "second prompt" }
        }),
        json!({
            "type": "event_msg",
            "timestamp": "2026-05-16T20:52:12.000Z",
            "payload": {
                "type": "token_count",
                "info": {
                    "total_token_usage": {
                        "input_tokens": 500,
                        "cached_input_tokens": 100,
                        "output_tokens": 50,
                        "reasoning_output_tokens": 10,
                        "total_tokens": 550
                    },
                    "last_token_usage": {
                        "input_tokens": 200,
                        "cached_input_tokens": 50,
                        "output_tokens": 25,
                        "reasoning_output_tokens": 5,
                        "total_tokens": 225
                    }
                }
            }
        }),
    ];

    let jsonl = to_jsonl(&records);
    assert_codex_parity(&jsonl, &ctx("codex-1"));
}

#[test]
fn antigravity_streaming_matches_reference_with_interleaved_system_messages_and_large_outputs() {
    let huge_tool_body = format!(
        "Exit code: 1\nDuration: 0.25s\nstdout:\n{}\nhttps://github.com/acme/trace-flow/pull/77\n",
        "a".repeat(280 * 1024)
    );
    let records = vec![
        json!({
            "step_index": 0,
            "type": "USER_INPUT",
            "created_at": "2026-05-16T20:53:00Z",
            "content": "review https://github.com/acme/trace-flow/pull/12"
        }),
        json!({
            "step_index": 1,
            "type": "PLANNER_RESPONSE",
            "created_at": "2026-05-16T20:53:01Z",
            "model": "gemini-3-pro",
            "content": "Let me run a check on https://github.com/acme/trace-flow/pull/12",
            "tool_calls": [
                { "name": "run_command", "args": { "CommandLine": "rg pattern src/", "Cwd": "/work/trace-flow" } },
                { "name": "edit_file", "args": { "Path": "/work/trace-flow/src/app.rs" } }
            ]
        }),
        // Interleaved SYSTEM_MESSAGE should NOT consume a queued tool call.
        json!({
            "step_index": 2,
            "type": "SYSTEM_MESSAGE",
            "created_at": "2026-05-16T20:53:02Z",
            "content": "system note"
        }),
        json!({
            "step_index": 3,
            "type": "GENERIC",
            "created_at": "2026-05-16T20:53:03Z",
            "content": huge_tool_body
        }),
        json!({
            "step_index": 4,
            "type": "GENERIC",
            "created_at": "2026-05-16T20:53:04Z",
            "content": "Edited successfully"
        }),
    ];
    let jsonl = to_jsonl(&records);
    assert_antigravity_parity(&jsonl, &ctx("ag-1"));
}

#[test]
fn muse_streaming_matches_reference_across_backfill_anthropic_and_key_order() {
    let records = vec![
        json!({
            "seq": 1,
            "recorded_at": 1_796_863_843_358_805i64,
            "stream": { "kind": "session", "id": "muse-1" },
            "payload_type": "runtime.session.metadata",
            "payload": {
                "record": {
                    "workspace_root": "/work/trace-flow",
                    "provider_id": "anthropic",
                    "model_id": "claude-opus-4-7"
                }
            }
        }),
        json!({
            "seq": 2,
            "recorded_at": 1_796_863_844_000_000i64,
            "payload_type": "runtime.user_intent.accepted",
            "payload": {
                "text": "check https://github.com/acme/trace-flow/pull/300"
            }
        }),
        json!({
            "seq": 3,
            "recorded_at": 1_796_863_845_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "model_completed",
                    "usage": {
                        "input_tokens": 500,
                        "cache_read_tokens": 2000,
                        "cache_write_tokens": 100,
                        "output_tokens": 250
                    },
                    "text": "Opening https://github.com/acme/trace-flow/pull/301",
                    "tool_calls": [
                        { "id": "tc-1", "name": "bash", "args": {} },
                        { "id": "tc-2", "name": "apply_patch", "input": "{\"patch\":\"*** Update File: src/main.rs\\n\"}" },
                        { "id": "tc-3", "name": "spawn_agent", "args": { "prompt": "check" } }
                    ]
                }
            }
        }),
        // Completion backfills args & sets failure with mixed output vs explicit error.
        json!({
            "seq": 4,
            "recorded_at": 1_796_863_847_500_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "tool_completed",
                    "call_id": "tc-1",
                    "exit_code": 2,
                    "input": { "command": "git status" },
                    "args": { "command": "cargo test" },
                    "output": "https://github.com/acme/trace-flow/pull/302\nsome mixed stdout"
                }
            }
        }),
    ];
    let jsonl = to_jsonl(&records);
    assert_muse_parity(&jsonl, &ctx("muse-1"));
}

#[test]
fn read_jsonl_lines_handles_multibyte_utf8_straddling_256kib_boundary() {
    // Place a 4-byte emoji right across byte 262_144 (256 KiB) inside an oversized JSON line.
    let prefix = r#"{"type":"user","sessionId":"s1","uuid":"u1","timestamp":"2026-05-16T20:53:00Z","message":{"role":"user","content":""#;
    let pad_len = (256 * 1024) - prefix.len() - 2;
    let mut line = String::with_capacity(260 * 1024);
    line.push_str(prefix);
    for _ in 0..pad_len {
        line.push('a');
    }
    line.push('🦀'); // 4 bytes: spans bytes 262142..262146
    line.push_str(r#" https://github.com/acme/trace-flow/pull/888"}}"#);
    line.push('\n');

    assert_claude_parity(&line, &ctx("s1"));
}

#[test]
fn muse_streaming_handles_missing_intent_payload_alias_merge_precedence_and_recovery_status() {
    let records = vec![
        json!({
            "seq": 1,
            "recorded_at": 1_796_863_843_000_000i64,
            "payload_type": "runtime.user_intent.accepted"
        }),
        json!({
            "seq": 2,
            "recorded_at": 1_796_863_844_000_000i64,
            "payload_type": "runtime.user_intent.accepted",
            "payload": null
        }),
        json!({
            "seq": 3,
            "recorded_at": 1_796_863_845_000_000i64,
            "payload_type": "runtime.user_intent.accepted",
            "payload": "non-object"
        }),
        // Model calls read_file with lower-precedence `path` and bash with `cmd`, plus non-string
        // `file_path` blocking later overwrite on tc-block.
        json!({
            "seq": 4,
            "recorded_at": 1_796_863_846_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "model_completed",
                    "tool_calls": [
                        { "id": "tc-file", "name": "read_file", "args": { "path": "old.rs" } },
                        { "id": "tc-cmd", "name": "bash", "args": { "cmd": "echo old" } },
                        { "id": "tc-block", "name": "read_file", "args": { "file_path": 123, "path": "fallback.rs" } }
                    ]
                }
            }
        }),
        // Execution supplies higher-precedence `file_path` and `command`, and tries to overwrite
        // non-string `file_path` on tc-block.
        json!({
            "seq": 5,
            "recorded_at": 1_796_863_847_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "tool_completed",
                    "call_id": "tc-file",
                    "args": { "file_path": "new.rs" }
                }
            }
        }),
        json!({
            "seq": 6,
            "recorded_at": 1_796_863_848_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "tool_completed",
                    "call_id": "tc-block",
                    "args": { "file_path": "should_not_win.rs" }
                }
            }
        }),
        // tc-cmd first fails with an explicit error, then later completes successfully.
        json!({
            "seq": 7,
            "recorded_at": 1_796_863_849_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "tool_failed",
                    "call_id": "tc-cmd",
                    "error": "file not found",
                    "args": { "command": "cargo test" }
                }
            }
        }),
        json!({
            "seq": 8,
            "recorded_at": 1_796_863_850_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "tool_completed",
                    "call_id": "tc-cmd",
                    "status": "completed"
                }
            }
        }),
    ];
    let jsonl = to_jsonl(&records);
    assert_muse_parity(&jsonl, &ctx("muse-edge"));
}

#[test]
fn streaming_rejects_lone_surrogates_in_ignored_fields_across_fast_and_oversized_paths() {
    // 1. Short line with lone high surrogate inside an ignored field -> must be rejected like Value.
    let bad_short_high = r#"{"type":"response_item","timestamp":"2026-05-16T20:53:01Z","unused":"\ud800","payload":{"type":"message","role":"user","content":"dropped"}}"#;
    // 2. Short line with lone low surrogate inside an ignored field -> must be rejected like Value.
    let bad_short_low = r#"{"type":"response_item","timestamp":"2026-05-16T20:53:02Z","unused":"\udc00","payload":{"type":"message","role":"user","content":"dropped2"}}"#;
    // 3. Valid escaped literal backslash before `ud800` and valid surrogate pair -> must be accepted!
    let good_short = r#"{"type":"response_item","timestamp":"2026-05-16T20:53:03Z","unused":"\\ud800 \ud83d\ude00","payload":{"type":"message","role":"user","content":"kept"}}"#;
    // 4. Oversized (> 256 KiB) line with lone high surrogate in ignored tail -> must be rejected.
    let pad = "a".repeat(260 * 1024);
    let bad_oversized = format!(
        r#"{{"type":"response_item","timestamp":"2026-05-16T20:53:04Z","unused":"{pad}\ud800","payload":{{"type":"message","role":"user","content":"dropped3"}}}}"#
    );
    // 5. Oversized (> 256 KiB) line with valid surrogate pair split across the 256 KiB boundary -> accepted!
    let prefix = r#"{"type":"response_item","timestamp":"2026-05-16T20:53:05Z","unused":""#;
    let boundary_pad = "b".repeat((256 * 1024) - prefix.len() - 5);
    let good_boundary_pair = format!(
        r#"{prefix}{boundary_pad}\ud83d\ude00","payload":{{"type":"message","role":"user","content":"kept2"}}}}"#
    );

    let jsonl = format!(
        "{bad_short_high}\n{bad_short_low}\n{good_short}\n{bad_oversized}\n{good_boundary_pair}\n"
    );
    assert_codex_parity(&jsonl, &ctx("codex-surrogates"));
}

#[test]
fn streaming_rejects_out_of_range_numbers_and_non_json_unicode_prefixes() {
    // Out-of-range numbers in ignored fields (both short scientific notation and >308-digit int).
    let bad_sci = r#"{"type":"response_item","timestamp":"2026-05-16T20:53:01Z","unused":1e400,"payload":{"type":"message","role":"user","content":"dropped"}}"#;
    let huge_digits = "9".repeat(310);
    let bad_int = format!(
        r#"{{"type":"response_item","timestamp":"2026-05-16T20:53:02Z","unused":{huge_digits},"payload":{{"type":"message","role":"user","content":"dropped2"}}}}"#
    );
    // Finite edge floats (`1e-400` underflows to 0.0, `1.7976931348623157e308` is f64::MAX).
    let good_floats = r#"{"type":"response_item","timestamp":"2026-05-16T20:53:03Z","unused":[1e-400,1.7976931348623157e308],"payload":{"type":"message","role":"user","content":"kept"}}"#;
    // 256 KiB prefix of U+00A0 (2 bytes each in UTF-8 = 131,072 chars) before `{}` must fail.
    let nbsp_prefix = "\u{00A0}".repeat(131_072);
    let bad_nbsp_line = format!(
        r#"{nbsp_prefix}{{"type":"response_item","timestamp":"2026-05-16T20:53:04Z","payload":{{"type":"message","role":"user","content":"dropped3"}}}}"#
    );

    let jsonl = format!("{bad_sci}\n{bad_int}\n{good_floats}\n{bad_nbsp_line}\n");
    assert_codex_parity(&jsonl, &ctx("codex-numbers-nbsp"));
}

#[test]
fn codex_default_and_new_both_detect_collapsed_archive() {
    let line = r#"{"type":"session_meta","timestamp":"2026-05-16T20:53:00Z","payload":{"id":"s1","subagent_history_start_ordinal":1}}"#;
    let mut from_new = CodexSessionStream::new();
    let mut from_default = CodexSessionStream::default();
    read_jsonl_lines(BufReader::new(line.as_bytes()), |l: CodexLine| {
        from_new.push_line(l);
    })
    .unwrap();
    read_jsonl_lines(BufReader::new(line.as_bytes()), |l: CodexLine| {
        from_default.push_line(l);
    })
    .unwrap();
    assert!(from_new.is_collapsed_archive());
    assert!(from_default.is_collapsed_archive());
}

#[test]
fn claude_multipart_tool_error_preserves_leading_part_before_oversized_part() {
    let large_body = format!("{} no such file or directory", "x".repeat(70 * 1024));
    let records = vec![
        json!({
            "type": "assistant",
            "sessionId": "s-multi",
            "uuid": "a1",
            "timestamp": "2026-05-16T20:53:01Z",
            "message": {
                "id": "msg_1",
                "model": "claude-opus-4-7",
                "content": [
                    { "type": "tool_use", "id": "tu_1", "name": "Bash", "input": { "command": "cat missing" } }
                ]
            }
        }),
        json!({
            "type": "user",
            "sessionId": "s-multi",
            "uuid": "u1",
            "timestamp": "2026-05-16T20:53:02Z",
            "message": {
                "role": "user",
                "content": [
                    {
                        "type": "tool_result",
                        "tool_use_id": "tu_1",
                        "is_error": true,
                        "content": [
                            { "type": "text", "text": "permission denied" },
                            { "type": "text", "text": large_body }
                        ]
                    }
                ]
            }
        }),
    ];
    let jsonl = to_jsonl(&records);
    assert_claude_parity(&jsonl, &ctx("s-multi"));
}

#[test]
fn muse_streaming_matches_reference_for_live_reminders_tool_batches_files_and_pr_links() {
    let overlong_path = format!("src/{}/leaf.rs", "a".repeat(1_024));
    let records = vec![
        json!({
            "sequence": 1,
            "recorded_at": 1_796_863_843_358_805i64,
            "stream": { "kind": "session", "id": "muse-live-1" },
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
            "sequence": 2,
            "recorded_at": 1_796_863_844_000_000i64,
            "payload_type": "runtime.user_intent.accepted",
            "payload": { "intent_id": "intent-1" }
        }),
        json!({
            "sequence": 3,
            "recorded_at": 1_796_863_845_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "model_completed",
                    "model": "muse-wonder-full-1.0",
                    "usage": {
                        "input_tokens": 100_000,
                        "cached_tokens": 90_000,
                        "cache_read_tokens": 90_000,
                        "output_tokens": 500,
                        "reasoning_tokens": 120
                    }
                }
            }
        }),
        // Main duplicate, unreported stub, missing main_llm_steps, missing owner, all-zero stub: skipped.
        json!({
            "sequence": 4,
            "recorded_at": 1_796_863_845_100_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "goal_usage_attribution",
                    "record": {
                        "usage_id": "usage-main-1",
                        "usage_family": "provider",
                        "quantity": { "reported": true, "input_tokens": 100_000, "cached_tokens": 90_000, "output_tokens": 500, "main_llm_steps": 1 },
                        "owner": { "requester_kind": "main", "owner_type": "main_root", "owner_id": "muse-live-1" }
                    }
                }
            }
        }),
        json!({
            "sequence": 5,
            "recorded_at": 1_796_863_845_200_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "goal_usage_attribution",
                    "record": {
                        "usage_id": "usage-missing-steps",
                        "usage_family": "provider",
                        "quantity": { "reported": true, "input_tokens": 4_000, "output_tokens": 20 },
                        "owner": { "requester_kind": "reminder", "owner_type": "reminder_child", "owner_id": "rem-x" }
                    }
                }
            }
        }),
        json!({
            "sequence": 6,
            "recorded_at": 1_796_863_845_300_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "goal_usage_attribution",
                    "record": {
                        "usage_id": "usage-zero",
                        "usage_family": "provider",
                        "quantity": { "reported": true, "input_tokens": 0, "cached_tokens": 0, "output_tokens": 0, "reasoning_tokens": 0, "main_llm_steps": 0 },
                        "owner": { "requester_kind": "reminder", "owner_type": "reminder_child", "owner_id": "rem-zero" }
                    }
                }
            }
        }),
        // Two real background reminders (one active_model, one explicit model override).
        json!({
            "sequence": 7,
            "recorded_at": 1_796_863_846_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "goal_usage_attribution",
                    "record": {
                        "usage_id": "usage-rem-1",
                        "usage_family": "provider",
                        "quantity": { "reported": true, "input_tokens": 24_000, "cached_tokens": 20_000, "output_tokens": 220, "reasoning_tokens": 40, "main_llm_steps": 0 },
                        "owner": { "requester_kind": "reminder", "owner_type": "reminder_child", "owner_id": "rem-1" }
                    }
                }
            }
        }),
        json!({
            "sequence": 8,
            "recorded_at": 1_796_863_846_500_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "goal_usage_attribution",
                    "record": {
                        "usage_id": "usage-rem-2",
                        "usage_family": "provider",
                        "model_id": "muse-spark-1.3",
                        "quantity": { "reported": true, "input_tokens": 5_000, "cached_tokens": 0, "output_tokens": 100, "reasoning_tokens": 10, "main_llm_steps": 0 },
                        "owner": { "requester_kind": "reminder", "owner_type": "reminder_child", "owner_id": "rem-2" }
                    }
                }
            }
        }),
        // Live assistant reply carrying a valid PR link and an out-of-range uint32 PR link.
        json!({
            "sequence": 9,
            "recorded_at": 1_796_863_847_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "assistant_message_committed",
                    "text": "Opened https://github.com/acme/trace-flow/pull/401 and ignored https://github.com/acme/trace-flow/pull/4294967296"
                }
            }
        }),
        // Single-tool batch: computes elapsed duration and scans shell output (not command) for PR links.
        json!({
            "sequence": 10,
            "recorded_at": 1_796_863_848_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "assistant_tool_calls_committed",
                    "tool_calls": [
                        {
                            "id": "fc_solo",
                            "call_id": "call_solo",
                            "name": "bash",
                            "args": "{\"command\":\"gh pr view https://github.com/acme/trace-flow/pull/999\"}"
                        }
                    ]
                }
            }
        }),
        json!({
            "sequence": 11,
            "recorded_at": 1_796_863_849_250_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "tool_result_batch_committed",
                    "results": [
                        {
                            "tool_call_index": 0,
                            "tool_call_id": "call_solo",
                            "text": serde_json::to_string(&json!({
                                "chunk_id": "exec-1",
                                "command": "gh pr view https://github.com/acme/trace-flow/pull/999",
                                "exit_code": 0,
                                "terminal_status": "completed",
                                "output": "created https://github.com/acme/trace-flow/pull/402"
                            })).unwrap()
                        }
                    ]
                }
            }
        }),
        // Multi-tool batch covering shell failure (with & without terminal_reason), background_running,
        // bash_input cancelled, write_todos failure, MCP JSON, web_fetch body vs failure, read_skill
        // single-line XML error, and file events with one overlong path skipped.
        json!({
            "sequence": 12,
            "recorded_at": 1_796_863_850_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "assistant_tool_calls_committed",
                    "tool_calls": [
                        { "id": "fc_1", "call_id": "c_bash_reason", "name": "bash", "args": "{\"command\":\"python3 probe.py\"}" },
                        { "id": "fc_2", "call_id": "c_bash_mixed", "name": "bash", "args": "{\"command\":\"cat secret.txt && exit 1\"}" },
                        { "id": "fc_3", "call_id": "c_bash_bg", "name": "bash", "args": "{\"command\":\"npm run dev\"}" },
                        { "id": "fc_4", "call_id": "c_bash_in", "name": "bash_input", "args": "{\"session_id\":\"s1\",\"terminate\":true}" },
                        { "id": "fc_5", "call_id": "c_todos", "name": "write_todos", "args": "{}" },
                        { "id": "fc_6", "call_id": "c_mcp", "name": "mcp__crm__lookup", "args": "{}" },
                        { "id": "fc_7", "call_id": "c_fetch_body", "name": "web_fetch", "args": "{\"url\":\"https://example.com\"}" },
                        { "id": "fc_8", "call_id": "c_fetch_err", "name": "web_fetch", "args": "{\"url\":\"https://example.com/404\"}" },
                        { "id": "fc_9", "call_id": "c_skill", "name": "read_skill", "args": "{\"name\":\"missing\"}" },
                        { "id": "fc_10", "call_id": "c_edit", "name": "edit_file", "args": "{\"path\":\"src/lib.rs\"}" },
                        { "id": "fc_11", "call_id": "c_long", "name": "read_file", "args": serde_json::to_string(&json!({ "path": overlong_path })).unwrap() }
                    ]
                }
            }
        }),
        json!({
            "sequence": 13,
            "recorded_at": 1_796_863_855_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "tool_result_batch_committed",
                    "results": [
                        { "tool_call_index": 0, "tool_call_id": "c_bash_reason", "text": "{\"exit_code\":1,\"terminal_status\":\"failed\",\"terminal_reason\":\"process exited with status 1\",\"output\":\"CUSTOMER_STDOUT_1\"}" },
                        { "tool_call_index": 1, "tool_call_id": "c_bash_mixed", "text": "{\"exit_code\":1,\"terminal_status\":\"failed\",\"output\":\"CUSTOMER_STDOUT_2\"}" },
                        { "tool_call_index": 2, "tool_call_id": "c_bash_bg", "text": "{\"execution_state\":\"background_running\",\"output\":\"listening\"}" },
                        { "tool_call_index": 3, "tool_call_id": "c_bash_in", "text": "{\"terminal_status\":\"cancelled\",\"terminal_reason\":\"terminated by bash_input\",\"output\":\"\"}" },
                        { "tool_call_index": 4, "tool_call_id": "c_todos", "text": "{\"ok\":false,\"items\":[]}" },
                        { "tool_call_index": 5, "tool_call_id": "c_mcp", "text": "{\"status\":\"error\",\"ok\":false,\"message\":\"PRIVATE_CUSTOMER_RECORD\"}" },
                        { "tool_call_index": 6, "tool_call_id": "c_fetch_body", "text": "tool failed: PRIVATE_PAGE_CONTENT" },
                        { "tool_call_index": 7, "tool_call_id": "c_fetch_err", "text": "tool failed: web_fetch failed: HTTP 404 Not Found" },
                        { "tool_call_index": 8, "tool_call_id": "c_skill", "text": "<read-skill-result name=\"missing\" status=\"error\"/>" },
                        { "tool_call_index": 9, "tool_call_id": "c_edit", "text": "tool failed: No such file or directory; resolved candidate \"/Users/alice/src/lib.rs\"" },
                        { "tool_call_index": 10, "tool_call_id": "c_long", "text": "Read text file..." }
                    ]
                }
            }
        }),
        // Second main model_completed: active_model must remain muse-wonder-full-1.0.
        json!({
            "sequence": 14,
            "recorded_at": 1_796_863_856_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "model_completed",
                    "usage": { "input_tokens": 110_000, "cached_tokens": 100_000, "output_tokens": 300, "reasoning_tokens": 50 }
                }
            }
        }),
    ];
    let jsonl = to_jsonl(&records);
    assert_muse_parity(&jsonl, &ctx("muse-live-1"));

    // Also verify child-session depth clamping (255) + parent_vendor_session_id preservation
    // and late session metadata arriving after a reminder.
    let late_meta_records = vec![
        json!({
            "sequence": 1,
            "recorded_at": 1_796_863_844_000_000i64,
            "payload_type": "runtime.session",
            "payload": {
                "kind": "run",
                "event": {
                    "kind": "goal_usage_attribution",
                    "record": {
                        "usage_id": "usage-late-meta",
                        "usage_family": "provider",
                        "model": "claude-opus-4-7",
                        "quantity": { "reported": true, "input_tokens": 500, "cache_read_tokens": 10_000, "output_tokens": 100, "main_llm_steps": 0 },
                        "owner": { "requester_kind": "reminder", "owner_type": "reminder_child", "owner_id": "rem-child" }
                    }
                }
            }
        }),
        json!({
            "sequence": 2,
            "recorded_at": 1_796_863_845_000_000i64,
            "payload_type": "runtime.session.metadata",
            "payload": { "record": { "provider_id": "anthropic", "model_id": "claude-opus-4-7" } }
        }),
    ];
    let mut child_ctx = ctx("muse-child-255");
    child_ctx.parent_vendor_session_id = "muse-root-1".to_string();
    child_ctx.agent_depth = 255;
    assert_muse_parity(&to_jsonl(&late_meta_records), &child_ctx);

    // Direct `runtime.session` `goal_usage_attribution` on `payload`, truncated shell JSON
    // wrapper with echoed command PR URL, duplicate `result` key overwritten by null, and
    // repeated single-call result missing a timestamp after establishing elapsed duration.
    let edge_jsonl = [
        r#"{"sequence":1,"recorded_at":1796863843000000,"payload_type":"runtime.session.metadata","payload":{"record":{"provider_id":"meta","model_id":"muse-wonder-full-1.0"}}}"#,
        r#"{"sequence":2,"recorded_at":1796863844000000,"payload_type":"runtime.session","payload":{"kind":"goal_usage_attribution","record":{"usage_id":"usage-direct-1","usage_family":"provider","quantity":{"reported":true,"input_tokens":3000,"cached_tokens":1000,"output_tokens":50,"main_llm_steps":0},"owner":{"requester_kind":"reminder","owner_type":"reminder_child","owner_id":"rem-direct"}}}}"#,
        r#"{"sequence":3,"recorded_at":1796863845000000,"payload_type":"runtime.session","payload":{"kind":"run","event":{"kind":"assistant_tool_calls_committed","tool_calls":[{"id":"fc_dup","call_id":"call_dup","name":"bash","args":"{\"command\":\"git status\"}"}]}}}"#,
        r#"{"sequence":4,"recorded_at":1796863847000000,"payload_type":"runtime.session","payload":{"kind":"run","event":{"kind":"tool_result_batch_committed","results":[{"tool_call_id":"call_dup","result":{"exit_code":9},"result":null,"text":"{\"chunk_id\":\"exec-2\",\"command\":\"gh pr view https://github.com/acme/trace-flow/pull/777\",\"output\":\"truncated..."}]}}}"#,
        r#"{"sequence":5,"payload_type":"runtime.session","payload":{"kind":"run","event":{"kind":"tool_result_batch_committed","results":[{"tool_call_id":"call_dup","text":"{\"exit_code\":0,\"terminal_status\":\"completed\",\"output\":\"ok\"}"}]}}}"#,
    ]
    .join("\n");
    let mut edge_ctx = ctx("muse-review-edges");
    edge_ctx.vendor_started_at = Some(1_796_863_845_000);
    assert_muse_parity(&edge_jsonl, &edge_ctx);
}
