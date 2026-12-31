#!/usr/bin/env bash
# Non-production placeholder values only — safe for local `next build` / prerender checks.
# AUTH0_* dummies are not real credentials; override any var by exporting it before `bun run ci:check`.
set -euo pipefail
export NEXT_PUBLIC_CONVEX_URL="${NEXT_PUBLIC_CONVEX_URL:-https://test.convex.cloud}"
export NEXT_PUBLIC_AUTH0_DOMAIN="${NEXT_PUBLIC_AUTH0_DOMAIN:-test.auth0.com}"
export NEXT_PUBLIC_AUTH0_CLIENT_ID="${NEXT_PUBLIC_AUTH0_CLIENT_ID:-test-client-id}"
export NEXT_PUBLIC_TINYBIRD_API_URL="${NEXT_PUBLIC_TINYBIRD_API_URL:-https://api.tinybird.co}"
export NEXT_PUBLIC_PIPES_API_URL="${NEXT_PUBLIC_PIPES_API_URL:-https://pipes.trace-flow.dev}"
export NEXT_PUBLIC_RAW_API_URL="${NEXT_PUBLIC_RAW_API_URL:-https://raw.trace-flow.dev}"
export AUTH0_DOMAIN="${AUTH0_DOMAIN:-test.auth0.com}"
export AUTH0_CLIENT_ID="${AUTH0_CLIENT_ID:-test-client-id}"
export AUTH0_SECRET="${AUTH0_SECRET:-test-secret-at-least-32-characters-long}"
export AUTH0_CLIENT_SECRET="${AUTH0_CLIENT_SECRET:-test}"
export BODY_ACCESS_JWT_SECRET="${BODY_ACCESS_JWT_SECRET:-test-body-access-secret-at-least-32-characters-long}"
python3 -B scripts/agents/hook_guard_test.py
node --test scripts/ci/body-retention.test.mjs scripts/ingest-recovery/worker.test.mjs scripts/ingest-recovery/reprice.test.mjs
python3 scripts/ci/ubuntu_https_sources_test.py
bash scripts/tinybird-performance-report.test.sh
bun test scripts/ci/rate-limit-namespaces.test.mjs scripts/ci/worker-observability.test.mjs --max-concurrency=2
bun run duplicates:check
bun run imports:check
exec bun run check "$@"
