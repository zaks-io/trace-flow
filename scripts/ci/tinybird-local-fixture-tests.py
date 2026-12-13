#!/usr/bin/env python3
from __future__ import annotations

import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

from tinybird.tb.modules import test_common
from tinybird.tb.modules.build_common import process as build_project
from tinybird.tb.modules.local_common import get_tinybird_local_client
from tinybird.tb.modules.project import Project


ROOT = Path.cwd()
SNAPSHOT_TARGETS = (
    "agent_context_call_buckets_hourly_snapshots",
    "agent_repositories_snapshots",
    "agent_session_file_signals_snapshots",
    "agent_session_signals_snapshots",
    "agent_session_summaries_snapshots",
    "agent_tool_usage_daily_snapshots",
    "agent_tool_usage_hourly_snapshots",
    "agent_usage_daily_snapshots",
    "agent_usage_hourly_snapshots",
)
VERSION_DAYS = (
    ("agent_capability_snapshot_fact_versions", "EventAt"),
    ("agent_file_event_fact_versions", "EventAt"),
    ("agent_message_fact_versions", "EventAt"),
    ("agent_pull_request_fact_versions", "EventAt"),
    ("agent_review_unit_attribution_versions", "DecidedAt"),
    ("agent_tool_event_fact_versions", "EventAt"),
)
PERFORMANCE_FAMILIES = {
    "agent_session_signals_top_runaway": "session risk",
    "agent_file_attention_top_files": "file hotspots",
    "agent_failure_leaderboard": "tool failures",
    "agent_notable_changes": "repo baselines",
}


def query_rows(client, sql: str) -> list[dict]:
    result = client.query(f"{sql} FORMAT JSON")
    rows = result.get("data")
    if not isinstance(rows, list):
        raise RuntimeError("Tinybird Local SQL returned no data array")
    return rows


def run_copy(client, pipe: str, params: dict[str, str]) -> None:
    response = client.pipe_run(pipe, "copy", params, "append")
    job_id = response.get("job", {}).get("job_id")
    if not isinstance(job_id, str) or not job_id:
        raise RuntimeError(f"{pipe} returned no job receipt")
    client.wait_for_job(job_id, backoff_seconds=0.05, maximum_backoff_seconds=0.25)


def published_days(client) -> dict[str, list[str]]:
    unions = " UNION ALL ".join(
        f"SELECT OrgId, toDate({timestamp_column}) AS SnapshotDay FROM {datasource} FINAL WHERE IsDeleted = 0"
        for datasource, timestamp_column in VERSION_DAYS
    )
    rows = query_rows(
        client,
        f"""
        SELECT OrgId, arraySort(groupUniqArray(toString(SnapshotDay))) AS SnapshotDays
        FROM ({unions})
        GROUP BY OrgId
        ORDER BY OrgId
        """,
    )
    result: dict[str, list[str]] = {}
    for row in rows:
        days = row.get("SnapshotDays")
        if not isinstance(days, list) or not days or not all(isinstance(day, str) for day in days):
            raise RuntimeError("Canonical fixture query returned invalid snapshot days")
        result[str(row["OrgId"])] = days
    return result


def seed_published_snapshots(client) -> None:
    generation = 1
    manifests = []
    for org_id, days in published_days(client).items():
        params = {
            "org_id": org_id,
            "snapshot_days": ",".join(days),
            "snapshot_generation": str(generation),
            "copy_attempt": str(generation),
        }
        for target in SNAPSHOT_TARGETS:
            run_copy(client, f"repair_{target}", params)
        manifests.append(
            {
                "OrgId": org_id,
                "SnapshotGeneration": generation,
                "SnapshotDays": days,
                "PublishedAt": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3],
            }
        )

    payload = "\n".join(json.dumps(row, separators=(",", ":")) for row in manifests)
    receipt = client._req(
        "/v0/events?name=agent_snapshot_manifest&wait=true",
        method="POST",
        data=payload.encode(),
        headers={"Content-Type": "application/json"},
    )
    if receipt.get("successful_rows") != len(manifests) or receipt.get("quarantined_rows") != 0:
        raise RuntimeError("Snapshot manifest fixture insert was not fully acknowledged")


def verify_usage_model_groups(client) -> None:
    # Endpoint normalization for older generations would mask a regression in the Copy grouping.
    for grain in ("hourly", "daily"):
        rows = query_rows(
            client,
            f"""
            SELECT model, finalizeAggregation(MessageCount) AS messages,
                   finalizeAggregation(SessionCount) AS sessions
            FROM agent_usage_{grain}_snapshots FINAL
            WHERE OrgId = 'org_gemini' AND source = 'antigravity'
              AND model = 'gemini-4-neon'
            """,
        )
        if rows != [{"model": "gemini-4-neon", "messages": 5, "sessions": 2}]:
            raise RuntimeError(f"Unexpected {grain} Gemini snapshot groups: {rows}")


def seed_llm_rollup_visibility(client) -> None:
    # Keep both recent and expired facts physically present so the endpoint tests exercise
    # their visibility predicates even after the static fixtures age out.
    now = int(time.time())
    requests = (
        (2, "u1", 1, "proxy"),
        (3, "u1", 2, "proxy"),
        (2, "u2", 4, "proxy"),
        (2, "", 8, "proxy"),
        (60, "u1", 16, "proxy"),
        (360, "u3", 32, "proxy"),
        (366, "u4", 64, "proxy"),
        (2, "u1", 128, "imported_execution"),
    )
    spans = []
    for index, (age_days, user_id, cost, source) in enumerate(requests, start=1):
        timestamp_ns = (now - age_days * 86400) * 1000000000
        spans.append(
            {
                "ReceivedAt": timestamp_ns,
                "Timestamp": timestamp_ns,
                "TraceId": f"519{index:029x}",
                "SpanId": f"{index:016x}",
                "ParentSpanId": "",
                "TraceState": "",
                "SpanName": "chat rollup-test-model",
                "SpanKind": "SPAN_KIND_CLIENT",
                "ServiceName": "fixture",
                "ResourceAttributes": "{}",
                "StatusCode": "STATUS_CODE_OK",
                "StatusMessage": "",
                "ApiKey": "llm-rollup-visibility-fixture",
                "Duration": 100000000,
                "TierAtIngestion": "pro",
                "RetentionExpiresAt": (now + 86400) * 1000000000,
                "SpanAttributes": json.dumps(
                    {
                        "trace_flow.source": source,
                        "gen_ai.system": "openai",
                        "gen_ai.request.model": "rollup-test-model",
                        "gen_ai.operation.name": "chat",
                        "gen_ai.usage.input_tokens": 10,
                        "gen_ai.usage.output_tokens": 2,
                        "gen_ai.usage.quality": "complete",
                        "gen_ai.cost.input": cost,
                        "gen_ai.cost.total": cost,
                        "baggage.operation": "rollup-visibility",
                        "baggage.user_id": user_id,
                    }
                ),
            }
        )
    payload = "\n".join(json.dumps(span, separators=(",", ":")) for span in spans)
    receipt = client._req(
        "/v0/events?name=otel_trace_spans&wait=true",
        method="POST",
        data=payload.encode(),
        headers={"Content-Type": "application/json"},
    )
    successful = receipt.get("successful_rows")
    quarantined = receipt.get("quarantined_rows")
    if successful != len(spans) or quarantined != 0:
        raise RuntimeError(f"LLM rollup fixture insert returned {successful} rows and {quarantined} quarantined")


def main() -> None:
    config = {"path": str(ROOT), "name": "trace_flow_prod"}
    project = Project(folder=str(ROOT), workspace_name="trace_flow_prod", max_depth=3)
    client, _ = get_tinybird_local_client(config, test=True, silent=True)

    def build_with_derived_fixtures(*args, **kwargs):
        error = build_project(*args, **kwargs)
        if not error:
            # The official fixture runner has no setup hook between its isolated build and
            # assertions, so seed snapshots from directly loaded versioned fixtures at this exact boundary.
            seed_llm_rollup_visibility(client)
            seed_published_snapshots(client)
            verify_usage_model_groups(client)
        return error

    request_ms: dict[str, float] = {}
    get_pipe_data = test_common.get_pipe_data

    def timed_pipe_data(client, pipe_name: str, test_params: str):
        started_at = time.monotonic()
        try:
            return get_pipe_data(client, pipe_name, test_params)
        finally:
            request_ms[pipe_name] = request_ms.get(pipe_name, 0) + (
                time.monotonic() - started_at
            ) * 1000

    test_common.build_project = build_with_derived_fixtures
    test_common.get_pipe_data = timed_pipe_data
    test_common.run_tests(tuple(sys.argv[1:]), project, client, config)
    for pipe_name, family in PERFORMANCE_FAMILIES.items():
        if pipe_name in request_ms:
            print(
                f'agent-signal-perf family="{family}" pipe={pipe_name} '
                f"test={pipe_name} elapsed_ms={round(request_ms[pipe_name])} status=passed"
            )


if __name__ == "__main__":
    main()
