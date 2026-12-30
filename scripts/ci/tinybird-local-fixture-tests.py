#!/usr/bin/env python3
from __future__ import annotations

import json
import sys
import time
from datetime import datetime, timedelta, timezone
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
MODEL_TARGETS = (
    "agent_usage_hourly_snapshots",
    "agent_usage_daily_snapshots",
    "agent_context_call_buckets_hourly_snapshots",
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
    organizations = published_days(client)
    if "org_gemini" not in organizations:
        raise RuntimeError("Missing Gemini grouping fixtures")
    for generation in (1, 2):
        manifests = []
        for org_id, days in organizations.items():
            if generation == 2 and org_id != "org_gemini":
                continue
            params = {
                "org_id": org_id,
                "snapshot_days": ",".join(days),
                "snapshot_generation": str(generation),
                "copy_attempt": str(generation),
            }
            for target in SNAPSHOT_TARGETS:
                pipe = f"repair_{target}"
                if org_id != "org_gemini" or target not in MODEL_TARGETS:
                    run_copy(client, pipe, params)
                    continue
                # Retry a legacy unversioned write with an explicit v1, then duplicate v2.
                versioned = {**params, "grouping_version": str(generation)}
                run_copy(client, pipe, params if generation == 1 else versioned)
                run_copy(client, pipe, versioned)
                verify_model_groups(client, target, generation)
                if generation == 2:
                    try:
                        run_copy(client, pipe, {**params, "grouping_version": "3"})
                    except Exception as error:
                        if "Invalid snapshot grouping version" not in str(error):
                            raise
                    else:
                        raise RuntimeError(f"{pipe} accepted an unknown grouping version")
            manifests.append({
                "OrgId": org_id,
                "SnapshotGeneration": generation,
                "SnapshotDays": days,
                "PublishedAt": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3],
            })
        insert_fixture_rows(client, "agent_snapshot_manifest", manifests)
        verify_published_groups(client, generation)


def insert_fixture_rows(client, datasource: str, rows: list[dict]) -> None:
    payload = "\n".join(json.dumps(row, separators=(",", ":")) for row in rows)
    receipt = client._req(
        f"/v0/events?name={datasource}&wait=true",
        method="POST",
        data=payload.encode(),
        headers={"Content-Type": "application/json"},
    )
    if receipt.get("successful_rows") != len(rows) or receipt.get("quarantined_rows") != 0:
        raise RuntimeError(f"{datasource} fixture insert was not fully acknowledged")


def verify_identity_days(client) -> None:
    # Span event-month partitions, keeping all versions physically inside the index TTL.
    today = datetime.now(timezone.utc).date()
    older, middle, newer = [(today - timedelta(days=age)).isoformat() for age in (80, 40, 0)]

    def seed(table, pk, versions):
        with (ROOT / "fixtures" / f"{table}.ndjson").open() as fixture:
            template = json.loads(next(fixture))
        insert_fixture_rows(client, table, [{
            **template, "OrgId": "org_identity", "session_pk": "s", pk: identity,
            "EventAt": f"{day} 00:00:00.000", "DeliverySequence": sequence,
            "ContentHash": f"hash_{identity}_{sequence}",
            "IngestedAt": f"{newer} 12:00:00.00{sequence}",
        } for identity, day, sequence in versions])

    seed("agent_message_fact_versions", "message_pk", [
        ("a", older, 3), ("a", middle, 1), ("a", newer, 2), ("b", middle, 4),
    ])
    seed("agent_tool_event_fact_versions", "tool_use_pk", [
        ("b", newer, 2), ("b", middle, 1), ("a", middle, 4),
    ])
    path = ("/v0/pipes/agent_fact_identity_day_batch.json?org_id=org_identity"
            "&categories=messages,tool_events&identities=org_identity%1Fs%1Fa,org_identity%1Fs%1Fb")
    rows = client._req(f"{path}&oldest_day={older}&today_day={newer}")["data"]
    expected = [
        {"Category": "messages", "FactIdentity": "org_identity\x1fs\x1fa", "EventDay": older,
         "DeliverySequence": 3, "ContentHash": "hash_a_3", "IngestedAt": f"{newer} 12:00:00.003"},
        {"Category": "tool_events", "FactIdentity": "org_identity\x1fs\x1fb", "EventDay": newer,
         "DeliverySequence": 2, "ContentHash": "hash_b_2", "IngestedAt": f"{newer} 12:00:00.002"},
    ]
    if rows != expected:
        raise RuntimeError(f"Unexpected paired identity versions: {rows}")
    # Both latest versions moved outside this window, in opposite directions.
    if client._req(f"{path}&oldest_day={middle}&today_day={middle}")["data"]:
        raise RuntimeError("Identity lookup revived superseded in-window versions")


def verify_cleanup_manifest(client) -> None:
    org = "org_active_cleanup"
    day = "2026-09-12"
    now = datetime(2026, 9, 13, 1, tzinfo=timezone.utc)
    manifests = []
    for generation in range(1, 51):
        minutes_ago = {48: 15, 49: 5, 50: 1}.get(generation, 65 - generation)
        published = now - timedelta(minutes=minutes_ago)
        manifests.append({
            "OrgId": org,
            "SnapshotGeneration": generation,
            "SnapshotDays": [day],
            "PublishedAt": published.strftime("%Y-%m-%d %H:%M:%S.000"),
        })
    insert_fixture_rows(client, "agent_snapshot_manifest", manifests)
    cutoff_ms = int((now - timedelta(minutes=10)).timestamp() * 1000)
    endpoint = f"/v0/pipes/agent_snapshot_manifest_latest.json?org_id={org}&oldest_day={day}&today_day={day}"
    for suffix, expected in (
        ("", 50),
        ("&cutoff_ms=0", 50),
        ("&cutoff_ms=-1", 50),
        (f"&cutoff_ms={cutoff_ms}", 48),
        (f"&cutoff_ms={cutoff_ms - 300_000}", 48),
        (f"&cutoff_ms={cutoff_ms - 300_001}", 47),
    ):
        rows = client._req(endpoint + suffix)["data"]
        if rows != [{
            "SnapshotDay": day,
            "SnapshotGeneration": expected,
            "PublishedAt": manifests[expected - 1]["PublishedAt"],
        }]:
            raise RuntimeError(f"Unexpected active-day manifest for {suffix}: {rows}")


def verify_model_groups(client, target: str, generation: int) -> None:
    # Published normalization alone could mask a Copy regression. Check replacement keys after FINAL.
    context = target == "agent_context_call_buckets_hourly_snapshots"
    counts = ("finalizeAggregation(CallCount) AS messages, session_pk AS detail" if context else
              "finalizeAggregation(MessageCount) AS messages, finalizeAggregation(SessionCount) AS detail")
    rows = query_rows(client, f"""
        SELECT source, model, {counts}
        FROM {target} FINAL
        WHERE OrgId = 'org_gemini' AND SnapshotGeneration = {generation}
    """)
    actual = sorted((r["source"], r["model"], r["messages"], r["detail"]) for r in rows)
    expected = [
        ("antigravity", "gemini-4-neon-max", 1, "g3" if context else 1),
        ("antigravity", "claude-opus-4-7-high", 1, "g4" if context else 1),
        ("cursor", "gemini-4-neon-high", 1, "g5" if context else 1),
    ]
    if generation == 1:
        for suffix in ("", "-low", "-medium", "-high", "-xhigh"):
            session = "g2" if suffix == "-xhigh" else "g1"
            expected.append(("antigravity", "gemini-4-neon" + suffix, 1, session if context else 1))
    elif context:
        expected.extend([("antigravity", "gemini-4-neon", 4, "g1"), ("antigravity", "gemini-4-neon", 1, "g2")])
    else:
        expected.append(("antigravity", "gemini-4-neon", 5, 2))
    if actual != sorted(expected):
        raise RuntimeError(f"Unexpected {target} generation {generation} groups: {actual}")


def verify_published_groups(client, generation: int) -> None:
    params = "org_id=org_gemini&models=gemini-4-neon&retention_days=20000"
    for window in ("start_time_ms=1779235200000&end_time_ms=1779321600000",
                   "start_time_ms=1776211200000&end_time_ms=1779667200000"):
        rows = client._req(f"/v0/pipes/agent_usage_timeseries.json?{params}&{window}&group_by=model")["data"]
        totals = [(r["group_value"], r["message_count"], r["session_count"], r["total_tokens"],
                   r["cost_usd"], r["priced_message_count"]) for r in rows]
        if totals != [("gemini-4-neon", 5, 2, 180, 1, 4)]:
            raise RuntimeError(f"Unexpected generation {generation} usage: {totals}")
    rows = client._req(f"/v0/pipes/agent_context_health.json?{params}&dimension=model"
                       "&start_time_ms=1779235200000&end_time_ms=1779321600000")["data"]
    if [(r["model_call_count"], r["session_count"]) for r in rows] != [(5, 2)]:
        raise RuntimeError(f"Unexpected generation {generation} context calls: {rows}")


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
            verify_cleanup_manifest(client)
            seed_llm_rollup_visibility(client)
            seed_published_snapshots(client)
            verify_identity_days(client)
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
