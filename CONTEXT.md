# Trace Flow

Model API and coding-agent observability platform. The proxy captures upstream LLM calls at the edge,
durably stages accepted deliveries in R2, and sends metadata to Tinybird through a queue consumer. The
dashboard reads Tinybird analytics and encrypted R2 Body Objects. This file fixes the vocabulary used
across `apps/` and `packages/`; ADRs in `docs/adr/` record the decisions behind it.

## Language

### Data-flow entities

**LLM Request**:
A client's call to an upstream LLM provider, captured by the proxy. The request body itself is "the request body"; the captured artifact is the LLM Request.
_Avoid_: "user request", "inbound request" (ambiguous with the worker's HTTP request).

**LLM Response**:
The provider's reply, streaming or non-streaming.
_Avoid_: "completion" (overloaded with the OpenAI Completions API).

**Transaction**:
The combined captured artifact for one LLM Request + LLM Response. The unit the platform produces and the unit of metering. The `X-Trace-Flow-Recording` response header is a code-level holdover from an earlier name and should be read as "this Transaction's identifiers".
_Avoid_: "recording", "log entry", "capture".

**Body Object**:
The R2 object at `bodies/{requestId}`, or `bodies-unlimited/{orgId}/{requestId}` for the Unlimited tier, holding request + response bodies (encrypted with `EncryptedStoredBodiesPayload`). The bodies themselves are "the request body" / "the response body"; the persisted artifact is the Body Object.
_Avoid_: "body blob", "stored payload".

**Queue Message**:
The queue transport from Proxy to Proxy Consumer. New writes use a small `TraceDeliveryMessage`
reference to a durable **Trace Delivery Envelope**; legacy `LLMQueueMessage` and `OTLPQueueMessage`
variants remain readable during cutover. All variants are unioned as `QueueMessageUnion`.
_Avoid_: "queue payload", "trace event".

**Trace Delivery Envelope**:
The versioned R2 object under `trace-deliveries/` that holds one accepted transaction's metadata and,
unless body storage was omitted, its already encrypted Body Object. It remains until Proxy Consumer
durably stages the spans and copies the Body Object to its tier's key. A scheduled Proxy sweep
republishes stale references.
_Avoid_: "temporary body", "queue payload", assuming queue publication is the durability boundary.

**Trace**:
The top-level OTel grouping identified by a `TraceId`. May contain many Spans.
_Avoid_: using "trace" to mean a single row.

**Span**:
One row in Tinybird's `otel_trace_spans`. Write-shape is `TinybirdTrace` (`@trace-flow/types`); read-shape is `TraceSpanRow` (`@trace-flow/spans`).
_Avoid_: "trace row", "trace record".

**Span Variant**:
One of four roles a Span plays within a Trace. The Proxy Consumer emits each variant from `buildSpans`:

- **Root Span** — `SPAN_KIND_CLIENT`, named `{operation} {model}`. Carries request-level attributes (tokens, cost, latency, TTFT, response metadata).
- **Response Span** — `SPAN_KIND_INTERNAL`, named `gen_ai.response.{text|embedding}`. Emitted for non-streaming responses, child of Root Span.
- **Content Block Span** — `SPAN_KIND_INTERNAL`, named `gen_ai.response.{type}[.{N}]`. One per streaming content block (text, thinking, tool_use), child of Root Span.
- **Tool Execution Span** — `SPAN_KIND_INTERNAL`, named `gen_ai.tool.execution`. Cross-Trace tool-call duration, child of Root Span with a `Links.TraceId` back to the originating Trace.
  _Avoid_: "non-streaming child", "block span" (unqualified), "tool span".

### Workers and stages

**Proxy**:
`apps/proxy`. Edge worker that streams LLM Requests to providers and durably stages Trace Delivery
Envelopes before publishing Queue Message references.

**Proxy Consumer**:
`apps/proxy-consumer`. Queue consumer that turns Queue Messages into Spans and forwards them to Trace Shards.
_Avoid_: "Consumer" when agent analytics is also in scope; use "Proxy Consumer" to distinguish it from **Agent Consumer**.

**TraceBatcher**:
The Durable Object class (`apps/proxy-consumer/src/batcher.ts`) that accumulates Spans before insert. One instance per Trace Shard.

**Trace Shard**:
A single TraceBatcher instance. Queue Messages fan out across Trace Shards to amortize Tinybird inserts. A five-minute cron in production (hourly in dev and preview) checks Trace Shards and force-flushes stale ones. Named with the "Trace" prefix so other shard types (e.g. for usage rollups or rate limits) can coexist without ambiguity.
_Avoid_: "shard" (unqualified), "partition", "batcher worker".

**Agent Ingest**:
`apps/agent-ingest`. Public Collector intake worker for Agent Conversation Analytics. It accepts gzip fact envelopes from the CLI/Desktop Collector, authenticates **Collector Credentials**, applies compatibility and rate-limit checks, claims **Agent Session** ownership through Convex, and submits validated groups to Agent Consumer.
_Avoid_: "agent proxy", "desktop API", "collector backend".

**Agent Consumer**:
`apps/agent-consumer`. Worker that stages encrypted deliveries, registers receipts and enqueues references. Its queue consumer resolves those references, prices **Agent Message** facts once from `MODEL_PRICING`, writes versioned canonical facts, and publishes bounded Tinybird snapshots through **AgentDeliveryCoordinator**.
_Avoid_: "Consumer" without the "Agent" qualifier.

**AgentDeadLetters**:
The Durable Object class (`apps/agent-consumer/src/dead-letters.ts`) that preserves agent dead letters in one shared instance named `__dlq__`. Recovery uses shardId `"__dlq__"` and resolves records with `retire-dead-letter` while retaining their payloads.

**AgentDeliveryCoordinator**:
The per-Organization Durable Object that assigns delivery revisions, serializes canonical writes, tracks dirty dates, and coordinates snapshot publication.

**Pipes API Worker**:
`apps/pipes-api`. Read-side worker for Tinybird Pipe passthrough used by the Web app. It forwards Convex-minted Pipe Tokens to Tinybird and does not bind raw-object credentials or `TINYBIRD_ADMIN_TOKEN`.
_Avoid_: "API Worker" when discussing Body Object retrieval.

**Raw API Worker**:
`apps/api`. Read-side worker for Body Object retrieval used by the Web app. It binds Body Object storage/decryption/access-token material and does not contain Tinybird Pipe forwarding logic.
_Avoid_: "backend".

**Web**:
`apps/web`. Next.js dashboard served on Cloudflare Workers via OpenNext.
_Avoid_: "frontend", "dashboard worker".

**Pipeline Stage**:
One of the proxy's four named handler stages: **validateRequest** → **forwardToUpstream** → **attachCapture** → **respond**. The first three return refined records (`ValidatedRequest`, `ForwardedExchange`, `AttachedCapture`) that compose the prior by inclusion — `attached.forwarded.validated.keyData.orgId` traces back to where it was set. `respond` consumes `AttachedCapture` and returns the client `Response`. There is no single shared context object.

For a captured response, the exchange is drained into a `DrainedCapture`, a **Transaction** is built
through `buildTransaction()`, and `persistTransaction()` writes a durable **Trace Delivery Envelope**.
Streaming responses can begin immediately, but terminal EOF waits for that R2 write. Queue publication
continues in `c.executionCtx.waitUntil()`, and a scheduled sweep republishes stale envelope references.
Proxy Consumer copies the encrypted **Body Object** to its canonical key, durably stages the spans,
then deletes the envelope. The skip path (`recordSkippedExchange`) is separate: it cancels the capture
stream and writes skip analytics without producing a Transaction.

**Recording Policy**:
The module (`apps/proxy/src/recordingPolicy.ts`) that owns the billing + usage + decision dance. Both ingress paths (proxy and OTLP) call `evaluateRecordingPolicy(env, orgId, count)` and switch on `decision.reason` instead of sequencing `checkBillingStatus` → skip rule → `checkUsage` → combinator themselves. Emits a `TracingDecision` (`record: boolean` + `reason`) plus the underlying `UsageCheckResult`. The skip rule (suspended/canceled/no-subscription short-circuit usage) lives here so both paths agree.
_Avoid_: "tracing gate", "ingest gate" (used to mean similar things but blur with rate limits).

### LLM domain

**Provider**:
One of `openai`, `anthropic`, `google`, `meta`, `openrouter`, `groq`, `typesafe`. Each Provider is a module under `packages/llm-providers/src/providers/` that owns request-body parsing, response metadata + token extraction (whole-body and streaming), SSE event handling, and routing config behind a single `Provider` interface. Callers reach the adapter via `getProvider(id)` or `route.provider` instead of switching on `ProviderId`.
_Avoid_: "vendor", "backend".

**Route**:
A path prefix that maps to a Provider (e.g. `/openai/v1/*`). Routing lives in `@trace-flow/llm-providers/routing`.
_Avoid_: "endpoint", "path".

**Operation**:
The `gen_ai.operation.name` OTel attribute (e.g. `chat`, `embedding`, `responses`). One Transaction has one Operation.
_Avoid_: "action", "verb".

**Token Accumulator**:
The per-Provider SSE state machine in `@trace-flow/llm-providers/accumulator` that folds events into a final `LLMTokenUsage`.

**Raw Token Totals**:
The pre-normalization shape both the Token Accumulator (streaming) and `parseTokenUsage` (whole-body) produce before `applyTokenSchema` turns them into a canonical `LLMTokenUsage`. Carries upstream-named running sums (`inputTokens`, `cacheCreation5mTokens`, `explicitTotal`, `thinkingChars`, …); the schema rules that turn those into `promptTokens` / `uncachedInputTokens` / derived `totalTokens` live in one place rather than at each call site.

**SSE Event**:
A single parsed Server-Sent Events frame from an upstream stream.
_Avoid_: "chunk" (means a raw byte chunk, pre-parsing).

**Truncation**:
Proxy-side flag set when a response body exceeds the capture limit; the Transaction is marked `truncated: true` but the client still receives the full stream.

### Billing and tenancy

**Organization**:
The tenant entity (`orgId`). Owns user-facing **API Keys** and hidden **Collector Credentials**, has one Subscription Tier, and is the unit of retention and rate limiting.
_Avoid_: "account", "workspace", "team" (Convex has its own `organizationMembers` table for the membership relation).

**API Key**:
The user-facing org-scoped credential sent as `X-Trace-Flow-Api-Key` for proxied **LLM Requests** and API-key-scoped dashboards. Distinct from upstream provider API keys, which the proxy forwards untouched, and distinct from a **Collector Credential**.
_Avoid_: shortening to "key" without context.

**Collector Credential**:
A hidden desktop-ingest credential minted for **Trace Flow Desktop**, scoped to one **Organization**, one **User**, one **Collector**, and allowed Collector capabilities. It authenticates Agent Session fact upload and, only with the `provider_quota` scope the **User** approves at sign-in, **Provider Quota Readings**, but it is not a user-facing **API Key**, cannot proxy LLM Requests, and must not appear in API key lists, filters, alerts, or Tinybird API-key JWT scopes. It can be revoked through a separate Connected Desktops/security surface or support/admin path without exposing the secret. Rotating, replacing, or revoking it must not fragment Agent Session identity.
_Avoid_: "desktop API key" when discussing the product surface.

**Project**:
A user-declared grouping that unifies all activity for one app or initiative — spanning both agent conversations (**Agent Sessions**) and proxied **LLM Requests** — so it can be viewed as a whole. May span many **API Keys**, Collector-originated **Agent Sessions**, and **Repos** (including fragmented **Provisional Repos**). A Project groups data for viewing; it is not a property stamped onto the data. It is the **stable trust anchor** above the messy **Repo** identity layer: untrustworthy or fragmented Repo data is associated to a Project by an explicit, reversible **Project Claim** rather than by trusting the underlying fingerprint. Not yet built.
_Avoid_: confusing with `~/.claude/projects` (Claude Code's local per-workspace directory, which is closer to a single repository); treating Project membership as auto-derived from repo identity rather than from a **Project Claim**.

**Subscription Tier**:
`hobby`, `pro` or `unlimited`. `unlimited` is a private grant that only an administrator assigns; Stripe never sets or removes it. Drives `monthlyUnits`, overage pricing, **Retention Window**, and **Visibility Window**.
_Avoid_: "plan" (that names an **Upstream Account Plan**).

**Upstream Account Plan**:
The provider subscription, such as Claude Max 20x or ChatGPT Pro, that CLIProxyAPI reports for the upstream account behind a Local proxy execution. The exporter looks it up and Trace Flow prices it from public list prices kept in code; no user enters it. Unrelated to Trace Flow's own Subscription Tier.
_Avoid_: "tier" (that is the Subscription Tier or a provider service tier).

**Billing Status**:
`active` / `grace` / `suspended` / `canceled`. Orthogonal to Subscription Tier.

**Monthly Units**:
The per-Tier monthly quota (`TIER_CONFIG`).

**Addon**:
Purchased block of `UNITS_PER_ADDON` (100k) units beyond the Monthly Units allotment.
_Avoid_: "topup" (means the auto-recharge feature, a different thing).

**Retention Window**:
How long data is physically stored before deletion. Proxy Spans: Tier-based (hobby 7d, pro 30d, unlimited 50 years, meaning indefinitely; Pro Spans received before 2027-02-01 are stored until 2100), stamped as `RetentionExpiresAt` at write-time. Agent facts: one year on Hobby and Pro, 50 years on Unlimited, by **EventAt** day; a weekly job deletes expired facts and snapshots. May exceed the **Visibility Window**.
_Avoid_: "TTL" as the user-facing name; conflating with **Visibility Window**.

**Visibility Window**:
How far back a Subscription Tier may query, enforced at read-time. Can be shorter than what is retained, so upgrading a Tier reveals already-stored history without re-ingesting. For proxy Spans and user-filtered LLM usage it equals the 7-day Hobby or 30-day Pro Retention Window. For LLM usage rollups it is 7 days on Hobby and 365 days on Pro. Unlimited sees everything still stored. For agent facts a Hobby organization sees only the last week of a longer-retained store, and Pro sees 366 days. The **Year Recap** is the one exception.
_Avoid_: "retention" when you mean what a Tier can see.

**Year Recap**:
One **User**'s calendar year as stored aggregates: tokens, estimated cost, models, agents, active days and projects. Convex builds it once while the year's facts are still complete, at the first sign-in or on January 2 for everyone still without one, from that User's own agent facts and API keys in their current Organization. Only that User can read it. It covers the whole year on every Subscription Tier, so it deliberately shows a Hobby User totals from outside their **Visibility Window**, plus a few facts about their longest conversation and most edited file. It never lists sessions or requests. Deleting one of that User's API keys removes the API totals. Deleted a year after it is requested.
_Avoid_: "report", "wrapped"; treating its agent cost as money paid (it is an estimate at API list prices).

### Environments

The word **"dev"** names the deployed development environment. The local scripts build a separate, fully local stack. The split that matters is **control plane** (which Worker code runs, and _where_) vs **data plane** (which Convex deployment + Tinybird workspace the running Workers read and write).

**Dev Environment**:
The everyday development environment. The top-level (default) wrangler config of each Worker deploys to Cloudflare as a `*-dev` Worker (`trace-flow-agent-ingest-dev`, etc.) via `bun run deploy:dev` (Web uses `env.development`), served on `workers.dev`. Those Workers use the **Convex dev deployment** and the **Tinybird dev workspace**. Only **Web** runs locally (`bun run dev:web`), reading from the dev deployments. Production is `[env.production]`; some Workers also have `[env.preview]` for PR previews. Production readiness of `apps/agent-ingest` and `apps/agent-consumer` still depends on the agent-analytics gates in `docs/guides/agent-conversation-analytics/ROADMAP.md`.
_Avoid_: pointing collectors at `127.0.0.1:8787` when you mean the Dev Environment; that is a **Local Workers** process.

**Local Workers**:
The six non-Web Workers run as local `wrangler dev` processes via `bun run dev:all` (`scripts/dev/workers.sh`): **Proxy**, **Proxy Consumer**, **Raw API Worker**, **Pipes API Worker**, **Agent Ingest**, and **Agent Consumer**. They use the same top-level config as the deployed `*-dev` Workers, but run on your machine and only see whichever data plane their env vars point at.
_Avoid_: assuming a local `wrangler dev` process shares state with the deployed `*-dev` Worker of the same name.

**Self-Contained Local**:
The disposable no-cloud-credentials stack owned by `scripts/dev/local-stack.sh`: **Local Workers**,
a self-hosted Convex backend and **Tinybird Local** in Docker, Web, a mock OIDC issuer, and a local
KV bridge. Generated secrets and state are private to the checkout; sandbox ports and state use
`sbx-runtime` when installed. Plain machines use checkout-local state and explicit/default ports.
Mock sign-in accepts any email and must stay local-only. An approved run starts everything with
`up`; `smoke` checks the running proxy/queue/Tinybird path and `down` stops the stack.
Starting the self-contained stack requires explicit approval. See `docs/agents/local-environment.md`.
Data stays local and cannot appear in the Dev Environment dashboard.
_Avoid_: conflating with the **Dev Environment**; assuming agents on this stack can see Dev Environment data, or vice versa.

**Control Plane** / **Data Plane**:
The **Control Plane** is Convex: it mints **Collector Credentials**, holds the compatibility policy, and answers Agent Session ownership claims. The **Data Plane** is Tinybird: the `otel_trace_spans` and `agent_*` **Datasources** the **Proxy Consumer** and **Agent Consumer** write and the **Web** reads. **Local Workers** can point each plane at cloud or local independently (`TRACE_FLOW_CONVEX_URL` / `CONVEX_SITE_URL`, `TRACE_FLOW_TINYBIRD_HOST` + `TINYBIRD_TOKEN`), for example the Tinybird dev workspace for rows while Convex stays local.

#### Concrete endpoints (canonical — stop rediscovering these)

The Cloudflare **workers.dev subdomain** for this account is `isaac-a46` (account `Isaac@zaks.io`,
id `a461d640900eb3905d7b6619c8c0da91`). Deployed `*-dev` Workers keep `workers_dev` enabled (no custom
route), so each is live at `https://<worker-name>.isaac-a46.workers.dev`. Production Workers set
`workers_dev:false` and serve on a `*.trace-flow.dev` custom route. Verify a Worker is live with an
unauthenticated request: a deployed Worker returns 401/403/400 (auth/validation), a missing one returns
Cloudflare's 404.

| Purpose                                                                               | Dev (deployed cloud `-dev` Worker)                                       | Preview (single deployed slot)                                        | Production                                                                                               |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Agent ingest (`POST /v1/ingest`) — collector egress target                            | `https://trace-flow-agent-ingest-dev.isaac-a46.workers.dev`              | `https://collector.preview.trace-flow.dev`                            | `https://collector.trace-flow.dev`                                                                       |
| Agent consumer (queue → Tinybird)                                                     | `trace-flow-agent-consumer-dev` (queue consumer, no public route)        | `trace-flow-agent-consumer-preview` (queue consumer, no public route) | `trace-flow-agent-consumer`                                                                              |
| Web dashboard                                                                         | `https://trace-flow-web-dev.isaac-a46.workers.dev` (`/app/agents`)       | `https://preview.trace-flow.dev`                                      | prod web has no custom route in `apps/web/wrangler.jsonc` — confirm the live prod host before citing one |
| LLM proxy / gateway                                                                   | `https://trace-flow-proxy-dev.isaac-a46.workers.dev` (`/` → 401, live)   | `https://gateway.preview.trace-flow.dev`                              | `https://gateway.trace-flow.dev`                                                                         |
| Tinybird Pipe API                                                                     | `https://trace-flow-pipes-api-dev.isaac-a46.workers.dev` (`/v0/pipes/*`) | `https://pipes.preview.trace-flow.dev`                                | `https://pipes.trace-flow.dev`                                                                           |
| Body-retrieval Raw API                                                                | `https://trace-flow-raw-api-dev.isaac-a46.workers.dev` (`/bodies/*`)     | `https://raw.preview.trace-flow.dev`                                  | `https://raw.trace-flow.dev`                                                                             |
| Convex **site** origin (`/collector/authorize`, `/agent-ingest/compatibility-policy`) | `https://hardy-iguana-812.convex.site`                                   | Preview Convex site derived from `PREVIEW_CONVEX_URL`                 | `https://laudable-bison-427.convex.site`                                                                 |
| MCP server                                                                            | `https://trace-flow-mcp-dev.isaac-a46.workers.dev`                       | `https://mcp.preview.trace-flow.dev`                                  | `https://mcp.trace-flow.dev`                                                                             |

Preview Custom Domains are declared in each Worker's `env.preview` config. The owner dispatches
one reviewed commit at a time. Workers use Preview queues, storage, KV and Analytics Engine
datasets. The dedicated Convex deployment serves MCP Connect and issues Tinybird grants for
`trace_flow_preview`. See [Preview environment setup](docs/agents/preview-environment.md).

**Collector env overrides** (CLI + desktop; `packages/collector-embedder/src/defaults.rs` bakes **production**,
so reaching the cloud `-dev` target REQUIRES setting these): `TRACE_FLOW_INGEST_URL` = the dev ingest Worker
URL above, `TRACE_FLOW_CONVEX_SITE_URL` = the dev Convex site origin above, `TRACE_FLOW_WEB_URL` = the dev web
dashboard URL. Do **not** point a collector at `http://127.0.0.1:8787` for verify/sync — that is a **Local
Worker** process, not the deployed cloud `-dev` Worker, and is only used in **Self-Contained Local** mode.

### Tinybird

**Pipe**:
A named Tinybird query, e.g. `trace_detail.pipe`. Frontend calls Pipes via the Tinybird Client (`@trace-flow/tinybird-client`).

**Datasource**:
A Tinybird table, e.g. `otel_trace_spans.datasource`. Has an attached `_quarantine` datasource for schema-rejected rows.

**Pipe Token**:
Short-lived JWT (HS256, 10-minute TTL) signed by Convex with `fixed_params` for row-level read constraints. Proxied **LLM Request** pipes use `api_keys` and `retention_days`; agent-analytics pipes use organization scope. **Provider Quota Readings** are not in Tinybird. The Web sends Pipe Tokens to the **Pipes API Worker**, which forwards them to Tinybird; Convex is the only Tinybird admin-token holder.
_Avoid_: "user token", "JWT" (too generic).

**Admin Token**:
Tinybird's master credential. Lives only in Convex env; used for admin SQL and Pipe Token minting. Never reaches the frontend.

### Security

**Tenant Encryption Key**:
The per-Organization AES-GCM key derived from a worker-held root key (HKDF-SHA-256) used to encrypt Body Objects at rest.
_Avoid_: "DEK" (the abbreviation isn't used in code).

**PII Redaction**:
Proxy-side redaction of common PII patterns before bodies are written to R2 or referenced from the Queue Message.

### MCP

**MCP Session**:
A Model Context Protocol session (Convex table `mcpSessions`), scoped to one user.

**Trace Flow Tool**:
A shared tool implementation that exposes a bounded Trace Flow operation to AI-facing surfaces.
_Avoid_: "MCP Tool" when the implementation is shared beyond MCP.

**MCP Tool**:
A **Trace Flow Tool** exposed through the MCP server (e.g. `getTraceAction`, `listTracesAction`). MCP Tools obtain Pipe Tokens via `generateTokenInternal`, not the user-facing path.

### Analyst

**Trace Flow Analyst**:
The dedicated conversational analysis product surface for asking questions about Trace Flow data.
Requires an active Pro subscription; not available on Hobby.
_Avoid_: "agent" (collides with **Agent Session** and **Source**).

**Analyst Sidebar**:
The collapsible right-side **Trace Flow Analyst** chat surface.
_Avoid_: "agent sidebar".

**Analyst Runtime**:
The Convex agent that answers **Trace Flow Analyst** questions by calling the shared `@trace-flow/mcp-core` Analyst tools directly. Tool calls use the current user's active membership, Pro entitlement, and unexpired scoped keys.
_Avoid_: "agent runtime", "MCP runtime".

**Analyst Thread**:
A creator-private Trace Flow-owned conversation record for a **Trace Flow Analyst** session.
_Avoid_: "agent thread" when discussing product-owned conversation history.

**Analyst Tool**:
A **Trace Flow Tool** exposed to the **Analyst Runtime**.
_Avoid_: "MCP Tool" when discussing Analyst-only access.

**Context Selection Mode**:
A **Trace Flow Analyst** UI mode where a user selects visible page objects to attach to their next message.
_Avoid_: "screen scraping mode".

**Page Context Reference**:
A user-selected page object attached to an **Analyst Thread** message.
_Avoid_: "screenshot", "DOM scrape".

### Agent analytics

**Collector**:
The local Trace Flow component that parses **Source** transcripts into redacted typed facts and uploads them to ingestion. Its user-facing desktop product is **Trace Flow Desktop**. Parsing is always local, and the Collector does not upload source transcript content.
_Avoid_: "agent", "parser" (the parser is one component of the Collector), using the product name when discussing architecture boundaries.

**Trace Flow Desktop**:
The user-facing desktop app for the **Collector**. It is the installed app name users see in menus, release artifacts, permissions, and support docs.
_Avoid_: "TF Desktop" (ambiguous with Terraform), "Otto Desktop".

**Source**:
The agent tool that produced an **Agent Session** — `claude`, `codex`, or `cursor`. Sources overlap but differ in field coverage, so facts must tolerate sparse source-specific fields. Full economics (token, cost, cache) come from `claude` and `codex`; `cursor` carries partial economics from its `state.vscdb` store (`cursorDiskKV`) — session-grain model and sparse message-grain tokens, with cache coverage marked missing — not the `~/.cursor/projects` or `~/.cursor/acp-sessions` stores, which carry none.
_Avoid_: "vendor", "agent".

**Agent Session**:
One canonical AI-agent conversation, identified by its **Source** plus the source's own session ID (a stable UUID for Claude, Codex, and Cursor). The agent-analytics analogue of a **Trace**, but a separate table and ID space.
_Avoid_: bare "session" (collides with **MCP Session**), "conversation".

**Agent Session Authoring Cost**:
The API-equivalent estimated billable model cost represented by one **Agent Session**, including top-level and nested/subagent model usage exactly once. The cost unit used for **Pull Request Authoring Cost**. It is estimated from transcript tokens and model pricing; it is not actual provider spend, subscription amortization, credits, discounts, or invoice data.
_Avoid_: equating session cost with only top-level **Agent Message** rows when the **Source** records nested/subagent usage separately; calling it "$X spent" without saying it is estimated authoring cost.

**Agent Message**:
One turn within an **Agent Session**, a single assistant or user record. The grain at which direct model-call fields such as `model`, token counts (input, output, cache read, cache creation, reasoning), coverage fields (`token_coverage`, `cache_coverage`), and estimated cost are recorded. The agent-analytics analogue of an **LLM Request**.
_Avoid_: unqualified "message" (collides with chat-UI message), "turn" alone.

**Tool Event**:
A single tool invocation inside an **Agent Message**, carrying the tool name, the command program (the first token of a shell command, e.g. `git`), exit code, and success or failure. The grain at which agent failures are measured.
_Avoid_: "tool call" when you mean its result; not an **LLM Request**; a two-part "command family" like `git commit` — the family is the program alone, deliberately, so no curated list of programs can drift.

**Agent Capability**:
A tool, MCP-exposed tool, skill, slash command, or other local extension that a **Source** records as available to or used by an **Agent Session**. Trace Flow only knows about capabilities visible in the Source transcript or Source session metadata.
_Avoid_: using "tool" when you mean the whole available capability surface rather than an invoked **Tool Event**.

**Capability Snapshot**:
A point-in-time observation of **Agent Capabilities** inferred from a Source transcript or Source session metadata, with privacy-safe counts, stable IDs, and size estimates. It describes the conversation-visible capability surface, not local configuration.
_Avoid_: "tool usage" (that's observed through **Tool Events**), "MCP config dump" (raw config/schema text is not the product artifact).

**Context Bloat**:
The cost and quality drag caused by loading too many, too large, or too irrelevant **Agent Capabilities** into an agent's working context. It is estimated from transcript-visible capability-surface size, token usage, cache behavior, and actual **Tool Event** utilization.
_Avoid_: equating with high model usage alone; high useful context is not bloat.

**Effective Context Length**:
The empirically usable context size for a model under a benchmark or task class, which may be smaller than the advertised context window.
_Avoid_: treating the advertised context window as the effective one.

**Context Rot**:
The degradation in model accuracy, recall, or focus as input context grows.
_Avoid_: presenting as a hard cliff; it is usually a performance gradient.

**Context Rot Exposure**:
The amount of **Agent Session** activity running in token ranges where **Context Rot** is more likely for the session's model and task shape.
_Avoid_: treating as proof that a specific answer failed because of context length.

**Repo**:
The first-class Trace Flow representation of a git repository. Identified by its normalized git remote so worktrees and renamed checkouts collapse to one identity. The common code-level anchor for **Agent Sessions**, **Pull Requests**, and future code-aware views. An **Agent Session** has one primary Repo; other repos mentioned or touched during that session are outside the primary relationship.
_Avoid_: "worktree", "checkout", "path"; not a **Project** (which may span many Repos).

**Provisional Repo**:
A **Repo** identity derived from a path/`cwd` fallback because the Collector's sync layer could not resolve a normalized git remote at session time (`repo_source = 'path'`). It keeps local-only, pre-push, detached, and off-root work visible and groupable. A Provisional Repo's identity is `hash(path)`, so the same logical repository reached from a worktree, a renamed checkout, or a different absolute path produces _distinct_ Provisional Repos that do not merge. Provisional Repos are not automatically promoted to remote-backed **Repos**; they become trustworthy only by being claimed into a **Project**.
_Avoid_: treating path identity as equivalent to remote identity; merging by repository name alone; assuming a Provisional Repo "heals" into a Repo on its own (no such promotion exists — claiming into a Project is the trust path).

**Pull Request**:
A reviewable unit of work in a **Repo**. A useful authoring-cost grain _when one **Agent Session** maps cleanly to one Pull Request_, because it can include many commits and represents the change as reviewed or merged. It is **not** a reliable grain for orchestrated workflows: when an orchestrator delegates across many **Agent Sessions** (dispatch, remote workers, review), spend smears across sessions that no single Pull Request can own, and a **Source** whose cost is unreported (e.g. `cursor`) leaves the per-Pull-Request total silently incomplete. For those workflows, report at the **Project** + daily aggregate altitude (**Repo Daily Authoring Cost**) and treat per-Pull-Request cost as a best-effort detail, never a total.
_Avoid_: using individual commits as the primary authoring-cost unit when a Pull Request exists; presenting per-Pull-Request cost as a trustworthy total for orchestrated, multi-session work.

**Pull Request Link**:
An explicit link to a **Pull Request** in an **Agent Session** transcript. It is the v1 evidence Trace Flow trusts for **Pull Request Attribution** because it names both the code host repository and the pull request number.
_Avoid_: treating generic git commands, branch names, or bare numbers as Pull Request Links.

**Pull Request Authoring Cost**:
The estimated agent-analytics cost attributed to creating or modifying a pull request. Sums **Agent Session Authoring Cost** from local coding conversations attributed to that pull request; excludes runtime **LLM Request** cost from deployed application traffic, actual provider account spend, and inferred incremental cost caused by the change.
_Avoid_: "PR cost" without saying whether it means estimated authoring, runtime, actual spend, or incremental cost.

**Pull Request Attribution**:
A confidence-bearing association between **Agent Session Authoring Cost** and one primary **Pull Request** in the same **Repo**. In v1 it is made only from exactly one **Pull Request Link** for that Repo. Otherwise the cost remains repo-level. Cost is not split across multiple pull requests; if a session has credible evidence for more than one pull request, it remains unattributed at the Repo level.
_Avoid_: forcing every Agent Session into a Pull Request; splitting one Agent Session across several pull requests.

**Unattributed Repo Authoring Cost**:
Agent-analytics cost known to belong to a **Repo** but not confidently assigned to a **Pull Request**. Expected for exploratory work, detached worktrees, local-only branches, and sessions before a pull request exists.
_Avoid_: treating unattributed cost as an ingestion error.

**Project Claim**:
A user-declared, reversible association of a **Repo** (typically a **Provisional Repo**) to a **Project**. Identity is trustworthy only when it resolves to an unambiguous git remote; everything else stays **Unattributed** until a human asserts a Project Claim. A Claim is a rare, explicit, one-off act (not a heuristic), and it can be undone — a Repo can be unassociated or moved to a different Project. A Repo is atomic: a Claim attaches the whole Repo to one Project and never splits one Repo's cost across Projects. Claiming and unclaiming are bounded by **fact retention** — only days whose facts still exist (within the **EventAt** horizon) can be re-attributed; aged-out days are immutable.
_Avoid_: auto-merging Repos by fuzzy signals (path stem, repo name) without a Claim; splitting one Repo across Projects; expecting to re-attribute data whose facts have expired.

**Repo Daily Authoring Cost**:
The estimated **Agent Session Authoring Cost** for one **Repo** on one day, summed across all **Sources**. The honest aggregate grain for orchestrated workflows: it requires no per-**Pull Request** or per-ticket allocation, so it is unaffected by spend smeared across an orchestrator's many **Agent Sessions**. Where a **Source**'s cost is unreported (`cursor`), the day's cost is flagged incomplete and that Source's _activity_ (session, message, and **Tool Event** counts) is reported instead of a fabricated cost.
_Avoid_: presenting a day's cost as complete when a cost-unreported **Source** contributed; allocating a daily total down to individual **Pull Requests**.

**Delivery Signal**:
A per-**Repo**, per-day count of a delivery outcome pulled from an external issue/PR provider (e.g. GitHub Pull Requests merged or opened; Linear issues closed or moved). It is a count, not a cost, and carries no attribution to any **Agent Session**. Providers are interchangeable behind one count interface; a provider gap (API failure) is a visible missing day, never a silent zero.
_Avoid_: joining a Delivery Signal to individual **Agent Sessions** or **Pull Request Authoring Cost**; treating an absent provider response as zero delivery.

**Spend–Delivery Correlation**:
The side-by-side presentation of **Repo Daily Authoring Cost** and one or more **Delivery Signals** on a shared `(Repo or Project, day)` axis. It is a _correlation of parallel trends_ — two independent series the viewer compares — never a causal or per-artifact claim. Rolls up from **Repo** to **Project** via **Project Claims**; **Unattributed** Repos render on their own until claimed.
_Avoid_: stating or implying causation; allocating cost to the delivery artifacts it is shown beside; hiding the unattributed remainder.

**Provider Quota Reading**:
How much of one personal coding subscription, such as a Codex plan, is used at one moment, as that provider's own signed-in CLI reports it. **Trace Flow Desktop** collects it once the **User** turns on **Provider Usage Tracking** ([ADR 0016](docs/adr/0016-provider-usage-tracking.md)) and saves it to Convex with a **Collector Credential** that has the `provider_quota` scope. Each reading holds one or more **Quota Windows**. It is private to a **User** inside an **Organization** and is not connected to a **Project**, **Repo**, **Agent Session**, or **Pull Request**. Provider account identity is grouped by a stable hash; human labels are redacted hints, such as `u***@example.com`, never full raw emails.
_Avoid_: "Provider Usage Snapshot" (the retired proposal's name); mixing with **Agent Message** token usage or **Pull Request Authoring Cost**; storing raw provider account emails as identity; showing a limit the provider did not report as 0% or 100%.

**Quota Window**:
One limit inside a **Provider Quota Reading**, such as the five-hour or weekly one: its length, the percentage used, and when it resets. The percentage belongs to the window that was open when it was read, so it says nothing once the reset time has passed.
_Avoid_: treating a window's percentage as tokens or cost.

**StartedAt**:
The earliest point of an **Agent Session** that Trace Flow can observe from conversation-turn records. Deliberately "first activity we can see," distinct from the **Source**'s own declared session start. It is session metadata, not the retention or partitioning key.
_Avoid_: "session start" (the Source's claim — that's **VendorStartedAt**), "ingest time", using it as the TTL anchor.

**EventAt**:
The timestamp of a specific **Agent Message**, **Tool Event**, file event, **Capability Snapshot**, or **Pull Request Link** fact. Agent fact tables partition and expire by EventAt so old long-lived sessions can still retain recent work.
_Avoid_: using **StartedAt** when deciding whether a fact row is inside the retained window.

**LastEventAt**:
The newest **EventAt** observed for an **Agent Session**. Used for **Agent Session** summary retention.
_Avoid_: treating it as Source-declared metadata; it is derived from observed facts.

**VendorStartedAt**:
The session-start time a **Source** declares for itself, captured as metadata when the Source provides it (Codex does; Claude, with a UUIDv4 session id, does not). Never used as the retention anchor.
_Avoid_: conflating with **StartedAt**.

### Local agent monitoring

**Supervisor**:
The local component that watches **Transcript Files** as they are written and reports live **Agent Session** state, distinct from the **Collector** even though both read the same files and both ship inside **Trace Flow Desktop**. It never uploads facts and never advances the Collector's cursors, so a Supervisor failure cannot stop fact sync and a sync failure cannot blind the live view.
_Avoid_: "daemon", "watcher" (that is the Supervisor's filesystem mechanism, not the component), folding it into the **Collector**.

**Transcript File**:
The on-disk artifact a **Source** appends as an **Agent Session** proceeds — a `.jsonl` file for `claude` and `codex`, and no such file for `cursor`, whose records live in a SQLite store. It is the machine-local input both the **Collector** and the **Supervisor** read.
_Avoid_: bare "transcript" when it could mean Source content or parsed **Agent Facts**,
"log", "conversation file".

**Checkout**:
One on-disk working copy of a **Repo**, named by the `worktreeName` slug the **Source** records rather than derived from a path. The unit that makes concurrent local agents distinguishable, because **Repo** deliberately collapses every worktree of one remote into a single identity.
_Avoid_: treating a Checkout as a **Repo** or a **Provisional Repo**; using it as a fact-table grain (nothing downstream keys on it); reconstructing it from `cwd` when the Source states it directly.

**Session Liveness**:
The **Supervisor**'s deterministic read of what an **Agent Session** is doing right now, derived only from where the newest **Transcript File** records sit relative to the last completed turn. One of **Working**, **Idle**, or **Stalled**.
_Avoid_: inferring liveness from the agent's process, from cost, or from message content.

**Working**:
The **Session Liveness** state where the **Agent Session** has produced records since its last completed turn. The agent is mid-turn and progressing.
_Avoid_: "running" (every session on the board is running), treating a long turn as abnormal — legitimate turns run many minutes.

**Idle**:
The **Session Liveness** state where the **Agent Session**'s newest activity is its last completed turn. It deliberately merges "finished the work" and "stopped to ask a question", because both mean the same thing to someone supervising many agents: this one needs a human.
_Avoid_: reading Idle as "done"; splitting it into done-versus-asking, which is not deterministically knowable from the **Transcript File**.

**Stalled**:
The **Session Liveness** state where an **Agent Session** is mid-turn but has written nothing for longer than the stall threshold. The only alerting liveness state.
_Avoid_: "hung" or "crashed" (the Supervisor observes silence, not process death); confusing with **Idle**, which is a normal resting state.

## Relationships

- A **Client** calls the **Proxy**, which forwards to a **Provider** matched by **Route**.
- The **Proxy** writes one durable **Trace Delivery Envelope** and publishes a reference for each
  accepted **LLM Request** or OTLP export.
- The **Proxy Consumer** loads referenced envelopes, copies canonical **Body Objects**, builds
  **Spans**, and hands them to a **Trace Shard** before completing the envelope.
- A **Trace Shard** flushes accumulated **Spans** into the `otel_trace_spans` **Datasource**.
- The **Web** app reads **Spans** through Tinybird **Pipes** via the **Pipes API Worker** (using a **Pipe Token**) and fetches **Body Objects** through the **Raw API Worker**.
- **Trace Flow Analyst** conversations happen in the **Analyst Sidebar** and are represented by creator-private **Analyst Threads**, which use the **Analyst Runtime** to answer user questions through approved **Analyst Tools**.
- **Context Selection Mode** adds one or more **Page Context References** to the next **Analyst Thread** message.
- The **Collector** parses local **Source** transcripts into agent facts and uploads them to **Agent Ingest** with a **Collector Credential**.
- **Agent Ingest** validates the upload, claims **Agent Session** ownership through Convex, and submits validated groups to **Agent Consumer**.
- **Agent Consumer** prices deliveries once, writes versioned agent facts, and publishes snapshots to `agent_*` **Datasources** for `/app/agents`.
- A **Pipe Token** is scoped to an **Organization**'s **API Keys** and **Retention Window**.
- Agent-analytics reads are scoped by **Organization** and do not use user-facing **API Keys** as identity. **Provider Quota Readings** are scoped to one **User** and never join them.
- **Context Bloat** consumes part of an **Agent Session**'s working context and can increase **Context Rot Exposure**, but it is not the same signal.

## Example dialogue

> **Dev:** "When the Proxy captures a streaming response, what is durable before the Queue Message is sent?"
> **Domain expert:** "The Proxy stores a Trace Delivery Envelope in R2 before the response reaches
> terminal EOF. The queue carries only its reference. Proxy Consumer reads that envelope, copies the
> encrypted Body Object to its tier's key, durably stages the spans, then removes the envelope."
>
> **Dev:** "If a Hobby user's Retention Window is 7 days, does the Span disappear from Tinybird at 7 days?"
> **Domain expert:** "No. `RetentionExpiresAt` is stamped at write-time, but the row stays. We filter on it at read-time using the caller's current Tier, so an upgrade widens visibility for already-stored Spans. The Body Object has its own lifecycle (production keeps it until an operator deletes it; development and preview delete `bodies/` objects after 30 days) independent of Span retention."

## Flagged ambiguities

- **"request"** was used to mean (a) a client HTTP request to the proxy, (b) the captured **LLM Request**, (c) the `request` field on a Queue Message, and (d) the `LLMRequest` type. _Resolved_: use **LLM Request** for the captured artifact; "the request body" for the raw body; "the inbound HTTP request" if you mean the worker's `Request` object.
- **"trace"** was used to mean both a single Tinybird row and the OTel grouping. _Resolved_: row is a **Span**, the grouping is a **Trace**.
- **"body"** was used to mean both raw request/response text and the encrypted R2 wrapper. _Resolved_: raw text is "the request/response body"; the R2 artifact is a **Body Object**.
- **Root key naming** — `EncryptedStoredBodiesPayload` references a root key threaded into the worker as `rootKeyBase64`, but there's no canonical noun for the key itself. _Unresolved_: pick a project term ("Root Encryption Key"? "Body Root Key"?) and align the env var with it.
- **"project"** was used for both a Trace Flow **Project** (a declared cross-source grouping) and `~/.claude/projects` (Claude Code's local per-workspace storage). _Resolved_: capitalized **Project** is the Trace Flow grouping; the local directory is "the local projects directory" and maps closer to a single repository.
- **"session"** means three different things: an **Agent Session** (a parsed agent conversation), an **MCP Session** (a Model Context Protocol session), and a vendor "session id" inside Source transcripts. _Resolved_: always qualify as **Agent Session** or **MCP Session**; "vendor session ID" is the raw Source identifier that seeds an Agent Session's identity.
- **"agent"** was used for both collected coding-agent activity and the new conversational analysis product. _Resolved_: the product is **Trace Flow Analyst**; its backend execution boundary is the **Analyst Runtime**.
- **"MCP Tool"** was used to mean both a shared implementation and its MCP exposure. _Resolved_: the implementation is a **Trace Flow Tool**; **MCP Tool** and **Analyst Tool** are surface-specific exposures.
- **"thread"** was used for both product-owned Analyst conversation history and runtime-managed message storage. _Resolved_: **Analyst Thread** is the Trace Flow-owned conversation record.
- **"highlight boxes"** was used for Analyst-aware page selection. _Resolved_: use **Context Selection Mode** for the mode and **Page Context Reference** for each selected object.
- **"session start"** conflated the time we can first observe with the time a Source declares. _Resolved_: **StartedAt** is the earliest observed turn; **EventAt** is the fact retention and partition anchor; **LastEventAt** anchors session-summary retention; **VendorStartedAt** is the Source's own declared start, captured as metadata where available.
- **"transcript"** was used for both local `.jsonl` source files and parsed agent facts. _Resolved_: use **Transcript File** for the machine-local input and **Agent Facts** for the uploaded data. The code's bare `walk_transcripts` / "transcript root" naming refers to Transcript Files.
- **"worktree"** — the live monitoring board must distinguish ~20 concurrent agents running in separate worktrees of the same repository, but **Repo** normalizes to the git remote so every one of them collapses to a single `repo_fingerprint`. _Resolved_: the on-disk working copy is a **Checkout**, a display-and-grouping label only. **Repo** keeps its collapsing behavior and stays the fact-table grain.
- **"dev"** was used for the deployed `*-dev` Workers, a local `wrangler dev` process, and the fully local stack the setup scripts provision by default. _Resolved_: "dev" means the **Dev Environment** (deployed `*-dev` Workers, Convex dev, Tinybird dev, local Web). A local `wrangler dev` process is **Local Workers**; the single disposable stack is **Self-Contained Local**, started only for approved local runs.
