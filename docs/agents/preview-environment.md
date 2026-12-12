# Preview environment

The repository owner dispatches **Preview** from `main` with an open same-repository pull request
number. The workflow resolves its head before joining the deployment queue. Supply the optional
commit SHA to reject a PR that has moved since review. GitHub serializes deployments and lets
the active run finish. Only the latest pending dispatch is retained. Successful runs list their
commit on the pull request. The slot preserves Preview data across runs.

## One-time hosted setup

Configure everything in the GitHub **Preview** environment. Use Preview credentials throughout.

- Cloudflare. Create R2 buckets `trace-flow-storage-preview` and
  `trace-flow-agent-deliveries-preview`. Create queues `trace-flow-requests-preview`,
  `trace-flow-requests-dlq-preview`, `agent-ingest-preview`, `agent-ingest-dlq-preview`, and
  `agent-snapshot-preview`. Set four-day message retention on the snapshot queue. Wrangler
  registers the Preview consumers and custom domains. The workflow rejects other consumers or
  producers on these queues and sets lifecycle policies on both buckets.
- KV. Keep the existing Preview `COLLECTOR_CREDS` namespace configured in Agent Ingest. Create
  `trace-flow-api-keys-preview` and `trace-flow-model-pricing-preview` and record their actual IDs in
  `PREVIEW_API_KEYS_NAMESPACE_ID` and `PREVIEW_MODEL_PRICING_NAMESPACE_ID`. The workflow checks the
  titles and materializes those IDs into the deploy configs. Convex writes credentials,
  subscription state, and pricing to the same Preview namespaces.
- Cloudflare credentials. Set the `CLOUDFLARE_ACCOUNT_ID` variable and
  `PREVIEW_CLOUDFLARE_DEPLOY_TOKEN` secret with Worker deployment, KV inventory, Queues,
  R2 lifecycle, route and deployment/version read permissions for the Preview account and zone.
  Give Convex a separate `PREVIEW_CONVEX_KV_TOKEN` with Workers KV write permission and a
  `PREVIEW_CLOUDFLARE_ANALYTICS_TOKEN` with Analytics Engine read permission. Cloudflare grants
  these permissions at account level. The workflow pins the resource names and IDs it uses,
  and credentialed builds execute code from the owner-reviewed SHA.
- Convex. Provision one persistent Preview deployment. Set `PREVIEW_CONVEX_URL` to its
  `https://…convex.cloud` origin and `PREVIEW_CONVEX_DEPLOY_KEY` to a deploy key for that deployment.
  The key prefix must identify that Preview deployment. Its matching `.convex.site` origin serves
  MCP OAuth and Collector sign-in. Set `CONVEX_FIELD_ENCRYPTION_KEY` on that Convex deployment
  before the first dispatch. Use a dedicated base64-encoded 32-byte key and retain it across
  deployments so existing OAuth and webhook secrets remain readable. The workflow checks for
  the key by name. Keep billing and email credentials out of this deployment.
  In Deployment settings, open Advanced and clear the Preview deployment's expiration time.
- Tinybird. Provision `trace_flow_preview` in the configured US West region. Set its actual
  workspace ID in `PREVIEW_TINYBIRD_WORKSPACE_ID` and a workspace token that can deploy the schema,
  manage tokens, and sign grants in `PREVIEW_TINYBIRD_TOKEN`. The workflow verifies the workspace
  before applying a non-destructive schema deploy. Both consumers receive scoped tokens. Convex
  issues Preview grants for Pipes API, Web, and MCP.
- Auth0. Configure a Preview application. Set `PREVIEW_AUTH0_DOMAIN`,
  `PREVIEW_AUTH0_CLIENT_ID`, `PREVIEW_AUTH0_CLIENT_SECRET`, and `PREVIEW_AUTH0_SECRET`. Register
  `https://preview.trace-flow.dev/auth/callback`, the Web origin for logout, and the Preview Convex
  `.convex.site/mcp/callback` URL.
- Runtime secrets. Configure `PREVIEW_PIPES_API_SHARED_SECRET`, `PREVIEW_BODY_ACCESS_JWT_SECRET`,
  `PREVIEW_USAGE_SYNC_SECRET`, `PREVIEW_AGENT_INGEST_SHARED_SECRET`,
  `PREVIEW_BODY_ENCRYPTION_ROOT_KEY`, `PREVIEW_AGENT_DELIVERY_ENCRYPTION_ROOT_KEY`,
  `PREVIEW_MCP_BACKEND_SHARED_SECRET`, `PREVIEW_MCP_SESSION_SECRET`, `PREVIEW_MCP_JWT_SECRET`,
  and the matching PEM key pair `PREVIEW_MCP_JWT_PRIVATE_KEY` and `PREVIEW_MCP_JWT_PUBLIC_KEY`.
  Configure Preview credentials for Splitch and Analyst in `PREVIEW_SPLITCH_API_KEY` and
  `PREVIEW_OPENROUTER_API_KEY`. Set `NEXT_PUBLIC_SENTRY_DSN` for telemetry tagged `preview`.
  Cloudflare log and trace destinations and the Sentry project can be shared for observability.

The workflow compiles every Worker bundle, deploys the Tinybird schema and Convex, then deploys
consumers before queue publishers and RPC callers. Web deploys last. The workflow verifies all
eight live Cloudflare versions and their SHA, the Preview health endpoints, and MCP discovery
and JWKS. Cloudflare changes one Worker at a time, so versions can differ during deployment or
after a failed run. A failure stops the run before it reports success. After fixing the failure,
dispatch the reviewed head again to finish the rollout.
