#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "configure" ]]; then
  test "$NEXT_PUBLIC_CONVEX_URL" = "$PREVIEW_CONVEX_URL"
  # This check uses the target URL returned by Convex before changing any environment.
  test "$(git rev-parse HEAD)" = "$PREVIEW_SHA"
  names="$(bun --no-env-file x convex env list --names-only --env-file /dev/null)"
  if grep -Eq '^(STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET|RESEND_API_KEY)$' <<<"$names"; then
    echo 'Remove the billing or email credentials from the Preview Convex deployment.' >&2
    exit 1
  fi
  if ! grep -Fxq 'CONVEX_FIELD_ENCRYPTION_KEY' <<<"$names"; then
    echo 'Configure CONVEX_FIELD_ENCRYPTION_KEY on the persistent Preview Convex deployment before deploying.' >&2
    exit 1
  fi

  for name in AUTH0_CLIENT_SECRET BODY_ACCESS_JWT_SECRET PIPES_API_SHARED_SECRET \
    USAGE_SYNC_SECRET AGENT_INGEST_SHARED_SECRET SENTRY_DSN MCP_JWT_SECRET MCP_JWT_PUBLIC_KEY \
    MCP_JWT_PRIVATE_KEY MCP_BACKEND_SHARED_SECRET SPLITCH_API_KEY OPENROUTER_API_KEY; do
    printf '%s' "${!name}" | bun --no-env-file x convex env set --env-file /dev/null "$name" >/dev/null
  done
  printf '%s' "$PREVIEW_CONVEX_KV_TOKEN" | bun --no-env-file x convex env set --env-file /dev/null CLOUDFLARE_API_TOKEN >/dev/null
  printf '%s' "$PREVIEW_CLOUDFLARE_ANALYTICS_TOKEN" | bun --no-env-file x convex env set --env-file /dev/null CLOUDFLARE_ANALYTICS_API_TOKEN >/dev/null
  printf '%s' "$TB_TOKEN" | bun --no-env-file x convex env set --env-file /dev/null TINYBIRD_ADMIN_TOKEN >/dev/null

  collector_namespace="$(bun --no-env-file -e 'const {COLLECTOR_CREDS_NAMESPACE_ID} = await import(process.env.PREVIEW_POLICY + "/preview-workers.mjs"); console.log(COLLECTOR_CREDS_NAMESPACE_ID)')"
  bun --no-env-file x convex env set --force --env-file /dev/null <<VARS
AUTH0_DOMAIN=$AUTH0_DOMAIN
AUTH0_CLIENT_ID=$AUTH0_CLIENT_ID
SENTRY_ENVIRONMENT=preview
APP_URL=https://preview.trace-flow.dev
AGENT_INGEST_URL=https://collector.preview.trace-flow.dev
CLOUDFLARE_ACCOUNT_ID=$CLOUDFLARE_ACCOUNT_ID
CLOUDFLARE_KV_NAMESPACE_ID=$PREVIEW_API_KEYS_NAMESPACE_ID
CLOUDFLARE_COLLECTOR_CREDS_NAMESPACE_ID=$collector_namespace
CLOUDFLARE_PRICING_KV_NAMESPACE_ID=$PREVIEW_MODEL_PRICING_NAMESPACE_ID
CLOUDFLARE_ANALYTICS_DATASET=trace-flow-proxy-preview
TINYBIRD_API_URL=$TB_HOST
TINYBIRD_WORKSPACE_ID=$PREVIEW_TINYBIRD_WORKSPACE_ID
VARS
  exit
fi

bun --no-env-file "$PREVIEW_POLICY/preview-cloud.mjs" convex
bun --no-env-file "$PREVIEW_POLICY/preview-cloud.mjs" tinybird
for name in AUTH0_DOMAIN AUTH0_CLIENT_ID AUTH0_CLIENT_SECRET BODY_ACCESS_JWT_SECRET \
  PIPES_API_SHARED_SECRET USAGE_SYNC_SECRET AGENT_INGEST_SHARED_SECRET SENTRY_DSN \
  MCP_JWT_SECRET MCP_JWT_PUBLIC_KEY MCP_JWT_PRIVATE_KEY MCP_BACKEND_SHARED_SECRET \
  SPLITCH_API_KEY OPENROUTER_API_KEY PREVIEW_CONVEX_KV_TOKEN PREVIEW_CLOUDFLARE_ANALYTICS_TOKEN; do
  test -n "${!name:-}" || { echo "$name is required" >&2; exit 1; }
done
test "$(git rev-parse HEAD)" = "$PREVIEW_SHA"
# Convex expands PREVIEW_POLICY in the child shell after supplying the canonical deployment URL.
# shellcheck disable=SC2016
bun --no-env-file x convex deploy --env-file /dev/null --message "$PREVIEW_SHA" \
  --cmd 'bash "$PREVIEW_POLICY/deploy-preview-convex.sh" configure' \
  --cmd-url-env-var-name NEXT_PUBLIC_CONVEX_URL
bun --no-env-file x convex run --env-file /dev/null integrations/splitch:install >/dev/null
bun --no-env-file x convex run --env-file /dev/null billing/modelPricing:importFromModelsDevInternal >/dev/null
bun --no-env-file x convex run --env-file /dev/null billing/pricingSync:publishOpenRouterCatalog '{"onlyIfMissing":true}' >/dev/null
