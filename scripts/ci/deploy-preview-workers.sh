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
      # Deploy Web first so the latest Worker version is deployed at 100% (avoiding Cloudflare
      # 10214/10215 rejections on script-level secret deletion when a prior upload stayed
      # undeployed). Because Wrangler `--secrets-file` is additive, prune any stale retired
      # binding afterward; if a secret was deleted, Cloudflare creates a new version, so
      # re-deploy once so the final Wrangler receipt matches the active 100% version checked by
      # `preview-cloud.mjs versions`. Manual operator equivalent (after deploying the reviewed Web
      # Worker): `bunx wrangler secret delete BODY_ACCESS_JWT_SECRET --name trace-flow-web-preview`.
      web_receipt="$secrets/web-deploy.jsonl"
      : > "$web_receipt"
      WRANGLER_OUTPUT_FILE_PATH="$web_receipt" \
        bun --no-env-file x opennextjs-cloudflare deploy --env preview --config .wrangler/preview.json \
        --secrets-file "$secrets/$app.env"
      pruned="$(bun --no-env-file "$PREVIEW_POLICY/preview-cloud.mjs" prune-web-secrets)"
      if [[ -n "$pruned" ]]; then
        bun --no-env-file x opennextjs-cloudflare deploy --env preview --config .wrangler/preview.json \
          --secrets-file "$secrets/$app.env"
      else
        cat "$web_receipt" >> "$receipts"
      fi
    else
      bun --no-env-file x wrangler deploy --env preview --config .wrangler/preview.json \
        --secrets-file "$secrets/$app.env"
    fi
  )
done <<< "$apps"

bun --no-env-file "$PREVIEW_POLICY/preview-cloud.mjs" versions "$receipts"
