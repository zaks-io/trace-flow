---
name: trace-flow-observability
description: Loads project context (Worker names, KV/R2/queue IDs, Tinybird datasources, Axiom dataset, MCP servers) for investigating Trace Flow production and dev systems. Use when debugging a prod issue, querying logs or metrics, inspecting a trace, checking deploys, or needing any service ID for this monorepo. Triggers include "check sentry", "axiom logs", "what's the dataset", "look at the trace", "production issue", "queue stuck", "consumer error", "tinybird query", "cf worker logs".
metadata:
  internal: true
---

# Trace Flow Observability Context

Reference for investigating Trace Flow systems. Eight runtime Workers (plus the static `specs`
architecture site) run on Cloudflare; traces and agent facts land in Tinybird; logs in Axiom;
errors in Sentry; live trace and agent analytics data via the Trace Flow MCP.

## Quick IDs

- Cloudflare account: `a461d640900eb3905d7b6619c8c0da91` (Isaac@zaks.io's Account)
- Sentry org slug: `zaksio` | regionUrl: `https://us.sentry.io` | project slug: `trace-flow`
- Axiom dataset: `cloudflare` (Workers ingest here; sibling datasets `convex`, `vercel`, `fly-io` exist for other systems)
- Tinybird host: `https://api.us-west-2.aws.tinybird.co`

## Workers (Cloudflare)

Eight runtime Workers plus the static `specs` site, across `dev`, `preview`, and `production`
(`wrangler.toml` / `wrangler.jsonc` in each app is authoritative). Deployed `*-dev` Workers serve
on `https://<worker-name>.isaac-a46.workers.dev`.

| Role           | Prod name (worker tag)                                     | Dev name (tag)                                                 | Preview name (tag)                                                 | Routes / domain                                                  |
| -------------- | ---------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------- |
| Proxy          | `trace-flow-proxy` (`851c8b5cb6e9414f9a40c9c4d7563241`)    | `trace-flow-proxy-dev` (`c2dcbee4c3ed4a68a08dbd9627f93e10`)    | `trace-flow-proxy-preview` (`b38b99a10a424d2c95b7018c34ff9d2b`)    | `gateway.trace-flow.dev/*`, `gateway.preview.trace-flow.dev`     |
| Proxy Consumer | `trace-flow-consumer` (`bd6990f8779c4b08a13d09891ddec100`) | `trace-flow-consumer-dev` (`586d2324fac9438dae024d1e8a809ad7`) | `trace-flow-consumer-preview` (`17184c68ab07464bbad12d05eeb3c23d`) | (queue + cron, no public route)                                  |
| Raw API        | `trace-flow-raw-api` (`533b955224604d9b949533d2394dade1`)  | `trace-flow-raw-api-dev` (`bbe616da20314910862c3ee50b47d1e5`)  | `trace-flow-raw-api-preview` (`a86539f2d9c243c097e7ac5cc4fa2d38`)  | `raw.trace-flow.dev`, `raw.preview.trace-flow.dev`               |
| Pipes API      | `trace-flow-pipes-api`                                     | `trace-flow-pipes-api-dev`                                     | `trace-flow-pipes-api-preview`                                     | `pipes.trace-flow.dev`, `pipes.preview.trace-flow.dev`           |
| Web            | `trace-flow-web` (`9043998632db45a29bd6f93524a65bcf`)      | `trace-flow-web-dev` (`e580dd1223134b04a08ab84f1c0e6a66`)      | `trace-flow-web-preview`                                           | `trace-flow.dev`, `preview.trace-flow.dev` (OpenNext)            |
| MCP            | `trace-flow-mcp`                                           | `trace-flow-mcp-dev`                                           | `trace-flow-mcp-preview`                                           | `mcp.trace-flow.dev/mcp`, `mcp.preview.trace-flow.dev`           |
| Agent Ingest   | `trace-flow-agent-ingest`                                  | `trace-flow-agent-ingest-dev`                                  | `trace-flow-agent-ingest-preview`                                  | `collector.trace-flow.dev/*`, `collector.preview.trace-flow.dev` |
| Agent Consumer | `trace-flow-agent-consumer`                                | `trace-flow-agent-consumer-dev`                                | `trace-flow-agent-consumer-preview`                                | (queue + service binding, no public route)                       |
| Specs (static) | `trace-flow-specs`                                         | `trace-flow-specs-dev`                                         | (n/a)                                                              | `specs.trace-flow.dev`                                           |

Public surfaces: `https://gateway.trace-flow.dev` (Proxy), `https://raw.trace-flow.dev` (Raw API),
`https://pipes.trace-flow.dev` (Pipes API), `https://trace-flow.dev` (Web),
`https://mcp.trace-flow.dev/mcp` (MCP), `https://collector.trace-flow.dev` (Agent Ingest),
`https://specs.trace-flow.dev` (Architecture map).

## Cloudflare resource IDs

KV namespaces:

| Binding           | Prod ID (title)                                                 | Dev ID (title)                                                 | Preview ID                                                        |
| ----------------- | --------------------------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------- |
| `API_KEYS`        | `f004c21e2b8c4754af5947c08069bd00` (`trace-flow-api-keys-prod`) | `30c9a31ff3af4b408b4d64b8ecfa98a5` (`trace-flow-api-keys-dev`) | set via GitHub Preview var (`PREVIEW_API_KEYS_NAMESPACE_ID`)      |
| `MODEL_PRICING`   | `45dd0d5e619d44fc831ccab01ed428a4` (`production-MODEL_PRICING`) | `25a35f71a8d64884a8e8935056880dba` (`MODEL_PRICING`)           | set via GitHub Preview var (`PREVIEW_MODEL_PRICING_NAMESPACE_ID`) |
| `COLLECTOR_CREDS` | `67241ef9190a4f9d9ac520a347bd44b9`                              | `f945ee3d71954ffabd364e3db385d3ab`                             | `422b54e456c7446ea5ba4f9ef9a8c84e`                                |

R2 buckets:

- `trace-flow-storage-{prod,dev,preview}`: encrypted pending envelopes under `trace-deliveries/` and settled request+response bodies under `bodies/${requestId}`.
- `trace-flow-agent-deliveries-{prod,dev,preview}`: encrypted agent collector delivery buffers.

Queues:

- Proxy pipeline: `trace-flow-requests-{prod,dev,preview}` with DLQs `trace-flow-requests-dlq-{prod,dev,preview}`.
- Agent pipeline: `agent-ingest-{prod,dev,preview}` (DLQs `agent-ingest-dlq-{prod,dev,preview}`) and `agent-snapshot-{prod,dev,preview}`.

Durable Objects:

- Proxy: `UsageTracker` (`USAGE_TRACKER`), `TraceDeliverySweep` (`TRACE_DELIVERY_SWEEP`).
- Proxy Consumer: `TraceBatcher` (`TRACE_BATCHER`).
- Agent Consumer: `AgentDeadLetters` (`AGENT_DEAD_LETTERS`), `AgentDelivery` (`AGENT_DELIVERY`), `AgentDeliveryCoordinator` (`AGENT_DELIVERY_COORDINATOR`), `SnapshotCapacity` (`AGENT_SNAPSHOT_CAPACITY`).

Analytics Engine datasets: `trace-flow-proxy`, `trace-flow-proxy-dev`, `trace-flow-consumer`, `trace-flow-consumer-dev`.

Crons:

- Proxy: `*/5 * * * *` (delivery sweep).
- Proxy Consumer: `*/5 * * * *` in production (`0 * * * *` in dev/preview) to flush stale `TraceBatcher` shards.

## Tinybird

- Host: `https://api.us-west-2.aws.tinybird.co`
- Datasources (in `datasources/`):
  - LLM traces: `otel_trace_spans`, `otel_genai_spans`, `llm_request_facts`, `llm_usage_hourly`, `llm_usage_daily`, `llm_usage_monthly`, `llm_execution_accounts`, `llm_execution_account_plans`, `trace_filter_options`
  - Agent analytics: `agent_*_fact_versions`, `agent_*_snapshots`, `agent_session_signals`, `agent_session_file_signals`, `agent_delivery_receipts`, `agent_fact_identity_days`, `agent_snapshot_manifest`
- Pipes (in `pipes/`): `mcp_*` for MCP trace reads, `llm_*` / `trace*` / `operation*` / `filter_options` for LLM dashboard queries, `agent_*` for agent analytics dashboard and MCP queries.
- Auth: frontend gets short-lived Pipe Tokens (HS256 JWT, 10 min TTL, with `fixed_params`) from Convex (`api.tinybird.generateToken`) and sends them to Pipes API (`apps/pipes-api`). Admin token never reaches the browser or Pipes API.

## Axiom

- Worker dataset: `cloudflare` (set as `AXIOM_DATASET` in every wrangler env). All runtime Workers ingest via `AXIOM_TOKEN` secret.
- Sibling datasets in this account: `convex` (Convex function logs), `vercel`, `fly-io`.
- **Field gotcha (verified against source):** `service` carries the short worker role name (`"proxy"`, `"proxy-consumer"`, `"raw-api"`, `"pipes-api"`, `"web"`, `"mcp"`, `"agent-ingest"`, `"agent-consumer"`), and `runtime` carries the execution context (`"cloudflare-worker"`, `"durable-object"`). Filtering on `service == "trace-flow-..."` or `service == "api"` returns nothing.
- `event` carries structured event names (e.g. `consumer.trace_batcher_unhealthy`, `consumer.flush_complete`). Great for `summarize count() by event`.
- Useful real fields: `level`, `event`, `component`, `request_id`, `trace_id`, `parent_span_id`, `org_id`, `user_id`, `provider`, `operation`, `route`, `method`, `error_name`, `error_message`, `error_stack`, `cf_ray`, `convex_function`, plus typed `data.*` fields (`data.latencyMs`, `data.status`, `data.batchSize`, `data.shardId`, `data.queuedTraces`, `data.unhealthyShards`, `data.checkedShards`, `data.lastSuccessfulFlushAgeMs`, `data.totalTokens`, `data.r2Stored`, `data.requestId`, ...).

## Sentry

- Org slug: `zaksio` | regionUrl: `https://us.sentry.io` | dashboard: `https://zaksio.sentry.io`
- Project slug: `trace-flow` (single project covers all Workers, Web, and Convex)
- Sibling projects in same org: `apictx`, `medical-mcp`, `neuron-app`, `news`, `otto`, `panda-pet`, `scrape`, `time`
- Env: Workers and Convex use `environment:prod` for production Sentry events. Worker deployment env names are still Wrangler `[env.production]`; only the Sentry tag is normalized to `prod`.

## Convex

- Functions live in `packages/convex` (per root `convex.json`). Always run Convex CLI commands from the repo root, never from `packages/convex/`.
- Everyday local Web (`bun run dev:web`) talks to the cloud Convex dev deployment (`hardy-iguana-812.convex.site` / `.cloud`). Push dev Convex changes with `bunx convex dev --once`; never run `convex deploy` (production is deployed by GitHub Actions).
- Convex actions sign Tinybird Pipe Tokens (`api.tinybird.generateToken`), mint Collector Credentials, and handle proxy/MCP auth.

## MCPs to use

The four MCPs that matter for this project, ranked by frequency of use:

### 1. Axiom: logs and queries (`mcp__claude_ai_Axiom__*`)

The workhorse for "what happened in production." All Worker logs land in dataset `cloudflare`; Convex logs land in `convex`.

- `queryDataset`: APL queries (KQL-style). Default workhorse.
- `getDatasetFields`: get the schema before guessing field names.
- `getSavedQueries`: check for shared/starred queries first (currently empty for this account).
- `listMetrics`, `queryMetrics`: only for `otel-metrics-v1` datasets (none configured here today; `cloudflare` is `events` kind).
- `listDashboards`, `getDashboard`: useful when a teammate has a dashboard you can read instead of re-deriving.

### 2. Cloudflare Developer Platform (`mcp__claude_ai_Cloudflare_Developer_Platform__*`)

For "is this actually deployed?" and infra inspection.

- `workers_get_worker`: deploy state, bindings, last modified.
- `workers_get_worker_code`: the real (bundled) source running in prod. Use this to confirm a fix is live, not just merged.
- `workers_list`, `accounts_list`, `set_active_account`: discovery + auth.
- `kv_namespaces_list`, `kv_namespace_get`: KV inventory and config.
- `r2_buckets_list`, `r2_bucket_get`: R2 inventory.
- `d1_database_query`: only if D1 ever gets added (none in this project today).
- `search_cloudflare_documentation`: first stop for CF Workers behavior questions.

### 3. Sentry (`mcp__claude_ai_Sentry__*`)

For exception triage. The `trace-flow` project covers all Workers, Web, and Convex.

- `search_issues`: natural-language LIST of grouped issues. "what's broken?"
- `search_events`: natural-language COUNTS or individual events. "how many ..." or "show me the events from..."
- `search_issue_events`: drill into one issue (filter by env, release, trace, user).
- `get_issue_tag_values`: tag distribution for a single issue (e.g. which routes/users are affected).
- `get_sentry_resource`: when given a Sentry URL, fetch the full resource directly.
- `find_releases`: confirm which release introduced a regression.

### 4. Trace Flow MCP for LLM trace and agent analytics data (hosted `trace-flow` server)

Sandbox sessions reach the `trace-flow` server through the host MCP gateway. Claude Code lists its tools as `mcp__trace-flow__*`; Codex lists them as `mcp__trace_flow__*`.

The only way to read trace data without a Tinybird JWT. Scoped to the API keys the MCP authenticated against, so empty results often mean "wrong scope," not "no data." Run `list_api_keys` first.

- `list_trace_summaries`: one row per `trace_id` (preferred for "show me recent traces").
- `list_traces`: span-level rows; the same `trace_id` can appear multiple times.
- `get_trace`, `get_trace_spans`, `get_trace_events`: single-trace deep dive.
- `get_usage_summary`, `list_model_usage`, `list_operation_usage`: cost/latency/token rollups.
- `describe_agent_analytics`, `query_agent_analytics`: agent conversation analytics queries.
- `list_api_keys`: discover scope.

## Best practices (from probing the MCPs)

### Axiom (APL)

- **Discover schema before querying.** Run `['cloudflare'] | take 1` against your time window first. The tool returns every populated field for that row, which is faster than `getDatasetFields` and shows you which fields actually have data right now.
- **Filter by `service`, not the worker name.** Worker role is in `service` (`"proxy"`, `"proxy-consumer"`, `"raw-api"`, `"pipes-api"`, `"web"`, `"mcp"`, `"agent-ingest"`, `"agent-consumer"`); `runtime` is the execution context (`"cloudflare-worker"`, `"durable-object"`). Filtering `service == "trace-flow-consumer"` or `service == "api"` returns nothing.
- **Always restrict time.** Default `now-30m` is fine for live debugging; widen explicitly with `startTime: "now-24h"`. The 65k row cap is a query failure mode, not just a truncation.
- **Aggregate, don't dump.** `summarize count() by event, service` over `take 100` for trends. Reserve `take` for schema discovery and single-trace inspection.
- **Project narrowly.** `| project _time, service, event, level, error_message` keeps responses readable; otherwise rows include 80+ columns.
- **Bracket fields with dots.** `['data.latencyMs']` or just unquoted `data.latencyMs` (both work); special-char fields (e.g. `data.firstSpanAttributes.agent\.id`) need brackets.
- **Time math:** `bin(_time, 5m)` for histograms; `ago(2h)` for relative ranges.

### Cloudflare

- **Call `set_active_account` once per session.** Active account ID for this user: `a461d640900eb3905d7b6619c8c0da91`. Without it, account-scoped tools fail.
- **Use `workers_get_worker_code` to verify deploys.** A merged commit isn't a live fix until CI deployed it. The bundled code is what the edge serves.
- **Don't mutate KV/R2 from MCP.** Reads and metadata are fine; writes (delete bucket, edit KV value) are easy to misfire and there's no undo.
- **Scope by name.** This account holds 25+ workers (`apictx-*`, `neuron-*`, `synet-*`, `otto-*`, ...). Always filter `workers_list` results by `trace-flow-` prefix.

### Sentry

- **Pass `regionUrl: "https://us.sentry.io"` on every call.** The org is on US region; omitting it sometimes routes wrong.
- **Use `org/project` shorthand.** `search_events` and `search_issues` accept `organizationSlug: "zaksio"` + `projectSlug: "trace-flow"` directly without prior `find_*` lookups.
- **`search_issues` vs `search_events`:** Issues = grouped problems (lists). Events = counts, sums, or raw event timelines. Picking the wrong one returns confusing or empty results.
- **Natural language is LLM-translated.** Concrete phrasing wins: "unresolved errors in production from last 24 hours" beats "show me errors". Pass `includeExplanation: true` once when a query returns unexpected results to see how it parsed.

### Trace Flow MCP

- **Top-level `duration_ms` ≠ `summary.totals.duration_ms`.** Top-level is end-to-end wall time. `summary.totals` is summed span time across the trace (often higher when spans run in parallel). Documented in `get_trace`, easy to misread.
- **`list_traces` is span-level.** The same `trace_id` can appear N times, one per model call. Use `list_trace_summaries` for one row per trace, or `get_trace` for a single trace's full structure.
- **Empty rollups usually mean wrong scope.** `get_usage_summary` returning zeros most often means the MCP's API key has no traffic for that window, not that there's no data globally. Run `list_api_keys` to see which keys are visible.
- **Default windows are generous.** `list_trace_summaries` defaults to 168h (7d), max 4320h (180d). For "what's happening right now," pass `hours: 1`.
- **Sort by what you're investigating.** `sort_by: "cost_usd"` to find the expensive traces; `"duration_ms"` for slow ones; `"tokens"` for the chatty ones.
- **Filter early.** `provider`, `model`, `operation`, `status` shrink the result set server-side. `operation` maps to `baggage.operation` (e.g. `chat`, `heartbeat`, `key-art`).

## Common investigation patterns

- **"Why did this request fail?"** Get `requestId` -> `trace-flow.get_trace` for spans/events -> if body needed, send `GET https://raw.trace-flow.dev/bodies/<requestId>` with `Authorization: Bearer <body-access JWT>` (request-scoped HS256 token issued by Convex, with live authorization checked by the Raw API) -> Axiom query on `cloudflare` dataset filtering `request_id` for proxy/consumer logs.
- **"Queue is backed up."** Cloudflare MCP `workers_get_worker` for `trace-flow-consumer` (or `trace-flow-agent-consumer`) deploy state -> Axiom on `service == "proxy-consumer"` (or `"agent-consumer"`) for batcher/delivery errors (look at `data.unhealthyShards`, `data.queuedTraces`, `data.lastSuccessfulFlushAgeMs`) -> check DLQ `trace-flow-requests-dlq-prod` or `agent-ingest-dlq-prod`.
- **"Spike in errors."** Sentry `search_issues` filtered by `environment:prod` -> cross-reference Axiom `convex` or `cloudflare` for the same window -> if proxy error, check `trace-flow-proxy` analytics dataset for skip rate.
- **"Tinybird query slow."** Check sorting key order in the relevant `.datasource` (highest-cardinality filter first), prefer `PREWHERE` on small columns, filter before joins. Pipes live in `pipes/`.
- **"Schema migration."** Use `FORWARD_QUERY` for zero-downtime; validate with `tb build`; deletes need `--allow-destructive-operations`. Bad rows land in `<datasource>_quarantine`.

## Notes

- Prod deploys only via GitHub Actions on merge to `main` (`.github/workflows/deploy.yml`): CI -> Tinybird schema -> Convex -> consumers before producers/gateways -> Web (plus `specs` after CI). Never deploy prod manually.
- Auth0 (API worker): domain `auth0.zaks.io`, client IDs `iyvisDUHrcsFGZYWdxZrX7LH8rtnT50W` (dev/preview) and `asEG3J6UWZOeKWclu2WxONmoIhTsCfdp` (prod).
- The Cloudflare account also holds non-trace-flow workers (`apictx-*`, `neuron-*`, `synet-*`, `otto-*`); always scope queries by worker name.

## Keeping this file current

Hardcoded IDs above were pulled live from the MCPs and will silently drift if a resource gets recreated (e.g. KV namespace replaced during a migration). To refresh:

- **Worker tags** (the `851c8b...` IDs in the Workers table): `mcp__claude_ai_Cloudflare_Developer_Platform__workers_list`, filter by `trace-flow-` prefix.
- **KV namespace IDs**: `mcp__claude_ai_Cloudflare_Developer_Platform__kv_namespaces_list`.
- **R2 buckets**: `mcp__claude_ai_Cloudflare_Developer_Platform__r2_buckets_list` with `name_contains: "trace-flow"`.
- **Cloudflare account ID**: `mcp__claude_ai_Cloudflare_Developer_Platform__accounts_list`.
- **Sentry org/project**: `mcp__claude_ai_Sentry__find_organizations` then `find_projects`.
- **Axiom datasets and field schema**: `mcp__claude_ai_Axiom__listDatasets`; for fields, run `['cloudflare'] | take 1` via `queryDataset` (faster than `getDatasetFields` and shows what's actually populated).
- **Worker routes, KV bindings, queue names**: `wrangler.toml` / `wrangler.jsonc` files in `apps/<role>/` are authoritative.
