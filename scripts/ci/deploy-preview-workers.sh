#!/usr/bin/env bash
set -euo pipefail

test "$(git rev-parse HEAD)" = "$PREVIEW_SHA"
apps="$(bun --no-env-file -e 'const {previewWorkers} = await import(process.env.PREVIEW_POLICY + "/preview-workers.mjs"); console.log(Object.keys(previewWorkers).join("\n"))')"
if [[ "${1:-}" == "validate" ]]; then
  bun --no-env-file "$PREVIEW_POLICY/preview-workers.mjs" resolve
  # Bundle all workers before changing any hosted resources.
  while IFS= read -r app; do
    (
      cd "apps/$app"
      bun --no-env-file x wrangler deploy --env preview --config .wrangler/preview.json --dry-run --outdir .wrangler/preview-dry-run
    )
  done <<< "$apps"
  exit
fi

umask 077
receipts="$RUNNER_TEMP/preview-deployments.jsonl"
secrets="$RUNNER_TEMP/preview-worker-secrets"
mkdir -p "$secrets"
trap 'rm -rf "$secrets"' EXIT
: > "$receipts"
export WRANGLER_OUTPUT_FILE_PATH="$receipts"

bun --no-env-file "$PREVIEW_POLICY/preview-cloud.mjs" cloudflare
bun --no-env-file "$PREVIEW_POLICY/preview-cloud.mjs" tinybird
bun --no-env-file "$PREVIEW_POLICY/preview-workers.mjs" resolve

bun --no-env-file "$PREVIEW_POLICY/configure-agent-tinybird-tokens.mjs" "$secrets/agent-consumer.env"
node "$PREVIEW_POLICY/configure-proxy-tinybird-token.mjs" "$secrets/proxy-consumer.env"
unset TB_TOKEN

write_secrets() {
  local app="$1"
  shift
  local name value
  for name in SENTRY_DSN "$@"; do
    value="${!name:-}"
    if [[ -z "$value" || "$value" == *$'\r'* || "$value" == *$'\n'* ]]; then
      echo "Preview $app requires $name as a single line" >&2
      return 1
    fi
    printf '%s=%s\n' "$name" "$value"
  done >> "$secrets/$app.env"
}

BODY_ENCRYPTION_ROOT_KEY="$AGENT_DELIVERY_ENCRYPTION_ROOT_KEY" write_secrets agent-consumer BODY_ENCRYPTION_ROOT_KEY
write_secrets proxy-consumer
write_secrets agent-ingest AGENT_INGEST_SHARED_SECRET
write_secrets proxy USAGE_SYNC_SECRET BODY_ENCRYPTION_ROOT_KEY
write_secrets api BODY_ACCESS_JWT_SECRET BODY_ENCRYPTION_ROOT_KEY
write_secrets pipes-api PIPES_API_SHARED_SECRET
write_secrets mcp MCP_BACKEND_SHARED_SECRET MCP_SESSION_SECRET
write_secrets web AUTH0_DOMAIN AUTH0_CLIENT_ID AUTH0_CLIENT_SECRET AUTH0_SECRET

while IFS= read -r app; do
  (
    cd "apps/$app"
    if [[ "$app" == "web" ]]; then
      # Stage Web updates via `versions upload` on existing Workers so any retired secret binding
      # (e.g., BODY_ACCESS_JWT_SECRET) is patched off the undeployed version and verified absent
      # before routing 100% traffic via `wrangler versions deploy` (avoiding both 10214/10215
      # script-secret errors and live-traffic exposure on prune failure). First-time Worker
      # creation uses `deploy` because `versions upload` requires an existing Worker and a new
      # Worker carries no stale bindings.
      web_state="$(bun --no-env-file "$PREVIEW_POLICY/preview-cloud.mjs" web-worker-state)"
      if [[ "$web_state" == "missing" ]]; then
        bun --no-env-file x opennextjs-cloudflare deploy --env preview --config .wrangler/preview.json \
          --secrets-file "$secrets/$app.env"
      elif [[ "$web_state" == "exists" ]]; then
        web_upload_receipt="$secrets/web-upload.jsonl"
        : > "$web_upload_receipt"
        WRANGLER_OUTPUT_FILE_PATH="$web_upload_receipt" \
          bun --no-env-file x opennextjs-cloudflare upload --env preview --config .wrangler/preview.json \
          --secrets-file "$secrets/$app.env"
        candidate_version="$(bun --no-env-file "$PREVIEW_POLICY/preview-cloud.mjs" prepare-web-version "$web_upload_receipt")"
        test -n "$candidate_version"
        bun --no-env-file x wrangler versions deploy "${candidate_version}@100%" \
          --env preview --config .wrangler/preview.json --yes
      else
        echo "Unexpected Preview web worker state: $web_state" >&2
        exit 1
      fi
    else
      bun --no-env-file x wrangler deploy --env preview --config .wrangler/preview.json \
        --secrets-file "$secrets/$app.env"
    fi
  )
done <<< "$apps"

bun --no-env-file "$PREVIEW_POLICY/preview-cloud.mjs" versions "$receipts"
