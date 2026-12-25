#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
mkdir -p .turbo
dir="$(mktemp -d "$PWD/.turbo/tinybird-perf.XXXXXX")"
trap 'rm -rf "$dir"' EXIT

cat > "$dir/tb" <<'FAKE'
#!/bin/bash
set -euo pipefail
echo "${0##*/} $1 $2 $3 $4" >> "$CALLS"
[[ $# == 5 && "$5" == *"LIMIT $4"* ]]
[[ "$5" == *"FROM system.parts"* || "$5" == *"INTERVAL $EXPECTED_HOURS HOUR"* ]]
if [[ "$FAIL" == auth ]]; then
  echo 'This action requires authentication' >&2
  exit 1
fi
if [[ "$FAIL" == query && "$5" == *"FROM organization.pipe_stats_rt"* ]]; then
  echo 'Query failed' >&2
  exit 1
fi
echo 'Report returned'
FAKE
chmod +x "$dir/tb"
ln -s tb "$dir/sbx-tinybird"

# Only the fakes can be resolved, even when an adapter is missing.
run_report() {
  : > "$dir/calls"
  env -i PATH="$dir" CALLS="$dir/calls" FAIL="$1" EXPECTED_HOURS="${2:-24}" "${@:3}" \
    "$BASH" scripts/tinybird-performance-report.sh "$2" > "$dir/out" 2> "$dir/err"
}

check_calls() {
  [[ $(wc -l < "$dir/calls") -eq 4 ]]
  [[ $(grep -Fxc "$1" "$dir/calls") -eq 4 ]]
}

run_report none 6 SBX_AGENT_ID=test ROWS_LIMIT=7
check_calls 'sbx-tinybird dev sql --rows-limit 7'
[[ $(grep -c 'Report returned' "$dir/out") -eq 4 ]]

if run_report query 6 SBX_AGENT_ID=test; then
  echo 'Partial failure ignored' >&2
  exit 1
fi
check_calls 'sbx-tinybird dev sql --rows-limit 20'
grep -q 'Endpoint pipes by CPU' "$dir/err"
[[ $(grep -c 'Report returned' "$dir/out") -eq 3 ]]

if run_report auth ''; then
  echo 'Sandbox authentication failure ignored' >&2
  exit 1
fi
check_calls 'sbx-tinybird dev sql --rows-limit 20'
grep -q 'requires authentication' "$dir/err"

rm "$dir/sbx-tinybird"
if run_report none 6 SBX_AGENT_ID=test; then
  echo 'Missing adapter ignored' >&2
  exit 1
fi
[[ ! -s "$dir/calls" ]]

run_report none ''
check_calls 'tb --cloud sql --rows-limit 20'
if run_report auth ''; then
  echo 'Cloud authentication failure ignored' >&2
  exit 1
fi
check_calls 'tb --cloud sql --rows-limit 20'
grep -q 'requires authentication' "$dir/err"
