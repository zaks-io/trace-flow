#!/usr/bin/env bash
# Read-only Tinybird/ClickHouse performance snapshot for rollup CPU, endpoint CPU, insert pressure,
# and active MergeTree parts. Sandboxes use dev, other hosts use their authenticated workspace.
set -euo pipefail

HOURS="${1:-24}"
if [[ ! "$HOURS" =~ ^[0-9]+$ ]]; then
  echo "Usage: $0 [hours]" >&2
  exit 2
fi

export CI="${CI:-1}"
export TB_VERSION_WARNING="${TB_VERSION_WARNING:-0}"

if [[ -n "${SBX_AGENT_ID:-}" ]] || command -v sbx-tinybird >/dev/null; then
  tb_command=(sbx-tinybird dev)
else
  tb_command=(tb --cloud)
fi
ROWS_LIMIT="${ROWS_LIMIT:-20}"
failed=0

run_query() {
  local title="$1"
  local query="$2"

  echo
  echo "=== $title ==="
  if ! "${tb_command[@]}" sql --rows-limit "$ROWS_LIMIT" "$query"; then
    echo "ERROR: query failed: $title" >&2
    failed=1
  fi
}

run_query "Datasource operations by CPU (${HOURS}h)" "
SELECT
    datasource_name,
    pipe_name,
    event_type,
    count() AS ops,
    round(sum(cpu_time), 3) AS cpu_seconds,
    sum(read_rows) AS read_rows,
    sum(read_bytes) AS read_bytes,
    sum(written_rows) AS written_rows,
    sum(written_bytes) AS written_bytes,
    round(quantile(0.95)(elapsed_time), 3) AS p95_elapsed_seconds
FROM organization.datasources_ops_log
WHERE timestamp >= now() - INTERVAL ${HOURS} HOUR
GROUP BY datasource_name, pipe_name, event_type
ORDER BY cpu_seconds DESC
LIMIT ${ROWS_LIMIT}
"

run_query "Endpoint pipes by CPU (${HOURS}h)" "
SELECT
    pipe_name,
    count() AS requests,
    round(sum(cpu_time), 3) AS cpu_seconds,
    sum(read_rows) AS read_rows,
    sum(read_bytes) AS read_bytes,
    sum(result_rows) AS result_rows,
    round(quantile(0.50)(duration), 3) AS p50_duration_seconds,
    round(quantile(0.95)(duration), 3) AS p95_duration_seconds,
    sum(error) AS errors
FROM organization.pipe_stats_rt
WHERE start_datetime >= now() - INTERVAL ${HOURS} HOUR
GROUP BY pipe_name
ORDER BY cpu_seconds DESC
LIMIT ${ROWS_LIMIT}
"

run_query "Insert/write pressure (${HOURS}h)" "
SELECT
    datasource_name,
    event_type,
    count() AS ops,
    sum(written_rows) AS rows_written,
    sum(written_bytes) AS bytes_written,
    round(sum(cpu_time), 3) AS cpu_seconds,
    round(quantile(0.95)(elapsed_time), 3) AS p95_elapsed_seconds
FROM organization.datasources_ops_log AS ops
WHERE timestamp >= now() - INTERVAL ${HOURS} HOUR
    AND ops.written_rows > 0
GROUP BY datasource_name, event_type
ORDER BY rows_written DESC
LIMIT ${ROWS_LIMIT}
"

run_query "Active MergeTree parts" "
SELECT
    table,
    countIf(active = 1) AS active_parts,
    countIf(active = 1 AND level = 0) AS fresh_parts,
    sumIf(rows, active = 1) AS active_rows,
    sumIf(bytes_on_disk, active = 1) AS active_bytes,
    maxIf(modification_time, active = 1) AS newest_part_at
FROM system.parts
WHERE table IN (
    'otel_trace_spans',
    'otel_genai_spans',
    'llm_request_facts',
    'llm_usage_hourly',
    'llm_usage_daily',
    'llm_usage_monthly',
    'agent_message_fact_versions',
    'agent_tool_event_fact_versions',
    'agent_file_event_fact_versions',
    'agent_capability_snapshot_fact_versions',
    'agent_pull_request_fact_versions',
    'agent_usage_hourly_snapshots',
    'agent_usage_daily_snapshots',
    'agent_tool_usage_hourly_snapshots',
    'agent_tool_usage_daily_snapshots',
    'agent_session_summaries_snapshots',
    'agent_repositories_snapshots',
    'trace_filter_options'
)
GROUP BY table
ORDER BY active_parts DESC
LIMIT ${ROWS_LIMIT}
"

exit "$failed"
