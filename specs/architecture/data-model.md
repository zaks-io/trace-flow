# Data Model Architecture

Trace Flow uses two databases with distinct purposes: Tinybird (ClickHouse) for high-volume trace analytics and Convex for user management and configuration. This document explains why we chose this split and how the data models are designed.

## Why Two Databases?

A single database could handle both traces and user data, but the access patterns are fundamentally different:

| Characteristic   | Traces (Tinybird)           | Users/Config (Convex)         |
| ---------------- | --------------------------- | ----------------------------- |
| Write pattern    | Append-only, high volume    | CRUD, low volume              |
| Read pattern     | Time-range aggregations     | Point lookups, real-time sync |
| Consistency      | Eventual (seconds)          | Strong (immediate)            |
| Scale            | Millions of rows/day        | Thousands of rows total       |
| Query complexity | Complex aggregations, GROUP | Simple filters, joins         |

Using the right tool for each workload provides better performance and simpler code.

## Tinybird (Trace Storage)

Tinybird provides managed ClickHouse with an HTTP API for ingestion and SQL queries. Traces are stored in OpenTelemetry format.

### Primary Datasource: `otel_trace_spans`

Defined in `datasources/otel_trace_spans.datasource`:

```
SCHEMA >
    `ReceivedAt` Int64 `json:$.ReceivedAt`,
    `Timestamp` Int64 `json:$.Timestamp`,
    `TraceId` String `json:$.TraceId`,
    `SpanId` String `json:$.SpanId`,
    `ParentSpanId` String `json:$.ParentSpanId`,
    `TraceState` String `json:$.TraceState`,
    `SpanName` LowCardinality(String) `json:$.SpanName`,
    `SpanKind` LowCardinality(String) `json:$.SpanKind`,
    `ServiceName` LowCardinality(String) `json:$.ServiceName`,
    `ResourceAttributes` String `json:$.ResourceAttributes`,
    `SpanAttributes` String `json:$.SpanAttributes`,
    `Duration` Int64 `json:$.Duration`,
    `StatusCode` LowCardinality(String) `json:$.StatusCode`,
    `StatusMessage` String `json:$.StatusMessage`,
    `ApiKey` LowCardinality(String) `json:$.ApiKey`,
    `Events.Timestamp` Array(Int64) DEFAULT [] `json:$.Events.Timestamp[:]`,
    `Events.Name` Array(String) DEFAULT [] `json:$.Events.Name[:]`,
    `Events.Attributes` Array(String) DEFAULT [] `json:$.Events.Attributes[:]`,
    `Links.TraceId` Array(String) DEFAULT [] `json:$.Links.TraceId[:]`,
    `Links.SpanId` Array(String) DEFAULT [] `json:$.Links.SpanId[:]`,
    `Links.TraceState` Array(String) DEFAULT [] `json:$.Links.TraceState[:]`,
    `Links.Attributes` Array(String) DEFAULT [] `json:$.Links.Attributes[:]`,
    `TierAtIngestion` LowCardinality(String) DEFAULT 'hobby' `json:$.TierAtIngestion`,
    `RetentionExpiresAt` Int64 DEFAULT 0 `json:$.RetentionExpiresAt`

ENGINE "MergeTree"
ENGINE_SORTING_KEY "ApiKey, ReceivedAt, TraceId, SpanId"
ENGINE_PARTITION_KEY "toYYYYMMDD(toDateTime(ReceivedAt / 1000000000))"
ENGINE_TTL "toDateTime(if(ReceivedAt < 1801440000000000000 AND RetentionExpiresAt - ReceivedAt > 2505600000000000, 4102444800, intDiv(RetentionExpiresAt, 1000000000))) + toIntervalDay(0)"

TOKEN trace_flow_proxy_spans_append APPEND
```

### Schema Design Decisions

#### Sorting Key: `ApiKey, ReceivedAt, TraceId, SpanId`

The sorting key determines physical data layout and query performance:

1. **ApiKey first**: Every query is scoped to a user's API keys (row-level security), so reads touch only their keys' ranges.
2. **ReceivedAt second**: Within those keys, most queries filter by time range.
3. **TraceId, SpanId last**: For drilling into specific traces after filtering.

#### Partition Key: Daily Partitions

```
ENGINE_PARTITION_KEY "toYYYYMMDD(toDateTime(ReceivedAt / 1000000000))"
```

Daily partitions provide:

- **Query isolation**: Date range queries only scan relevant partitions
- **Manageable count**: about 30 live partitions under Pro retention, plus one per day of Unlimited history

Retention does not drop whole partitions. Hobby and Pro rows share a day's partition and expire at
different times, so ClickHouse removes them row by row under the TTL below.

#### TTL: Per-Row Retention

```
ENGINE_TTL "toDateTime(if(ReceivedAt < 1801440000000000000 AND RetentionExpiresAt - ReceivedAt > 2505600000000000, 4102444800, intDiv(RetentionExpiresAt, 1000000000))) + toIntervalDay(0)"
```

The Proxy Consumer stamps each span with `RetentionExpiresAt` from the organization's Subscription
Tier at capture time: 7 days for Hobby, 30 days for Pro and 50 years for Unlimited
(`RETENTION_DAYS` in `packages/types/src/billing.ts`). ClickHouse removes rows once that moment
passes. The stamp cannot be larger because `DateTime` ends in 2106 and wraps past it, which would
expire the row at once.

Rows received before 2027-02-01 with the 30-day Pro stamp are kept until 2100 instead, for every Pro
organization. Pro reads still stop at 30 days. The rows predate the Unlimited tier, and a TTL-only change preserves them in place without rewriting the table. Keep
that condition for as long as those rows should exist: removing it deletes them.

#### LowCardinality Columns

Columns with few unique values use `LowCardinality(String)`:

- `SpanName`, `SpanKind`, `ServiceName`: Repeated per span
- `StatusCode`: Only a few possible values (OK, ERROR, UNSET)
- `ApiKey`: Each user has few keys

This provides dictionary encoding, reducing storage and improving query performance.

#### JSON Attributes as Strings

`ResourceAttributes` and `SpanAttributes` are stored as JSON strings:

```
`SpanAttributes` String `json:$.SpanAttributes`
```

This enables:

- Flexible schema evolution (new attributes without migrations)
- Query-time extraction via ClickHouse JSON functions
- No column explosion from dynamic attributes

Common attributes are extracted into the materialized view for indexed access.

### Materialized View: `otel_genai_spans`

[The GenAI span materialization](../../materializations/materialize_otel_genai_spans.pipe)
indexes spans whose source is `proxy` or `imported_execution`. Dashboard lists filter on typed
`Source`, `Provider`, `Model` and `BaggageOperation`. Raw trace detail, including child spans,
events and links, comes from `otel_trace_spans`.

`llm_request_facts` provides typed request metrics to the MCP list and summary pipes. It also feeds
`trace_filter_options`, which groups API key, provider, model, status and operation dimensions by
ingestion month and expires them five years after they were last seen, like `llm_usage_monthly`.

### LLM Usage Rollups

The hourly, daily and monthly `llm_usage_*` tables aggregate proxy request facts by bucket,
API key, provider, model, operation name, baggage operation and status. They retain 90 days,
two years and five years respectively. Each bucket stores a mergeable distinct-user state that
excludes empty user IDs. The operations leaderboard merges these states across buckets to estimate
distinct users. Per-user breakdowns and baggage-user filters read scoped `llm_request_facts`.

The TRA-519 cardinality migration projected each live rollup row's existing aggregate states and
derived its distinct-user state from the old user ID via Tinybird's
[forward-query backfill](https://www.tinybird.co/docs/forward/guides/evolve-data-source#materialized-data-sources),
preserving buckets older than the request facts. After promotion on production and Dev, all three
rollups were restored to `FORWARD_QUERY SELECT *` so future upstream rewrites copy directly from
the compacted schema. Any retained pre-TRA-519 workspace (such as a preserved `local-stack.sh`
volume or `trace_flow_preview`) must deploy `d10163f1` once before deploying the restored
`SELECT *` to preserve rollup history, or recreate the local stack with
`scripts/dev/local-stack.sh down --purge` followed by `scripts/dev/local-stack.sh up` (which
deletes all local stack data).

### Span Attributes

Traces store rich metadata in `SpanAttributes` following OpenTelemetry GenAI semantic conventions:

| Attribute                              | Purpose                            |
| -------------------------------------- | ---------------------------------- |
| `gen_ai.system`                        | Provider name (openai, anthropic)  |
| `gen_ai.request.model`                 | Requested model                    |
| `gen_ai.response.model`                | Actual model used                  |
| `gen_ai.operation.name`                | Operation type (chat, embeddings)  |
| `gen_ai.usage.input_tokens`            | Prompt tokens                      |
| `gen_ai.usage.output_tokens`           | Completion tokens                  |
| `gen_ai.usage.reasoning_tokens`        | Reasoning tokens (o1, etc.)        |
| `gen_ai.usage.cache_read_input_tokens` | Cached input tokens                |
| `gen_ai.server.time_to_first_token`    | TTFT in milliseconds               |
| `gen_ai.tokens_per_second`             | Generation speed                   |
| `gen_ai.cost.total`                    | Computed cost in microdollars      |
| `gen_ai.finish_reason`                 | Why generation stopped             |
| `baggage.*`                            | W3C baggage propagated from client |

### Events

Span events capture significant moments within a span:

| Event Name                   | Purpose                      |
| ---------------------------- | ---------------------------- |
| `output.time_to_first_token` | First content chunk received |
| `input.system`               | System prompt provided       |
| `input.text`                 | User text content            |
| `input.tool_result`          | Tool result provided         |
| `output.text`                | Text content generated       |
| `output.thinking`            | Reasoning content            |
| `output.tool_use`            | Tool call generated          |

## Tinybird (Agent Analytics Storage)

Agent Conversation Analytics uses separate typed datasources. Agent conversations are not proxied LLM requests, so they are not forced through `otel_trace_spans`.

### Canonical fact tables

The agent consumer writes six versioned `ReplacingMergeTree` fact tables:

| Datasource                                | Grain                                           | Purpose                                                               |
| ----------------------------------------- | ----------------------------------------------- | --------------------------------------------------------------------- |
| `agent_message_fact_versions`             | one agent message or model-call turn            | Tokens, model labels, coverage, estimated cost                        |
| `agent_tool_event_fact_versions`          | one reconciled tool invocation                  | Tool names, command families, status, duration, redacted excerpts     |
| `agent_file_event_fact_versions`          | one repo-relative file touch                    | File attention and hotspots without absolute local paths              |
| `agent_capability_snapshot_fact_versions` | one conversation-visible capability observation | Privacy-safe counts and hashes for later context-surface analysis     |
| `agent_pull_request_fact_versions`        | one canonical Pull Request link observation     | Passive PR attribution evidence without local GitHub or provider auth |
| `agent_review_unit_attribution_versions`  | one review-unit attribution decision            | Versioned attribution evidence                                        |

The ingest worker stamps `OrgId`, `UserId`, `collector_id`, stable `session_pk`, row `*_pk`, and `repo_fingerprint` before staging encrypted R2 deliveries and enqueueing their references. The collector sends source-visible IDs and parsed facts only; it never sends trusted tenancy, final primary keys, or cost.

### Agent Serving Tables

Nine snapshot targets keep dashboard and MCP reads bounded. Their published generations provide
session summaries, usage, tool, repository, context-health, and file-attention serving data. Representative
read models include:

| Datasource                                                               | Grain                                       | Purpose                                           |
| ------------------------------------------------------------------------ | ------------------------------------------- | ------------------------------------------------- |
| `agent_session_summaries_snapshots`                                      | one Agent Session per event date            | Session outliers, cost totals, duration, coverage |
| `agent_usage_hourly_snapshots` / `agent_usage_daily_snapshots`           | time bucket by org/source/repo/model        | Cost, token, cache, message, and session trends   |
| `agent_tool_usage_hourly_snapshots` / `agent_tool_usage_daily_snapshots` | time bucket by org/source/repo/tool         | Tool mix and failure-rate trends                  |
| `agent_repositories_snapshots`                                           | one normalized repo identity per event date | Repo lookup and filter support                    |
| `agent_context_call_buckets_hourly_snapshots`                            | hour, session, dimensions, and context bin  | Weighted context percentiles and overage          |

ADR 0019 adds the next derived signal layer (`agent_session_signals`, file-attention signals, repo rollups, and daily baselines). Product endpoints should read bounded serving models instead of broad raw fact scans.

### Agent Schema Decisions

- Agent fact tables use stable source-derived identities so duplicate collector uploads do not inflate counts.
- The organization coordinator assigns accepted delivery revisions. Later revisions replace the same
  natural fact identity; event-date corrections tombstone the previous date.
- Canonical snapshot reads apply `FINAL` within the organization and captured dates. Product reads
  select the latest published snapshot generation per date. Usage and tool reads prune snapshot
  days to the date ranges needed for current, prior, or baseline values. Runaway scoring prunes
  candidate discovery to the selected days, then aggregates retained history for those sessions.
- Session summaries merge messages, tool events, and file events across all retained days before
  filtering by the last event. Review-unit decisions follow the retained evidence window because
  PR links can precede or follow the activity used in a session summary.
- Context copies round input and cache tokens down to the nearest 1,000 before grouping calls.
  Reads apply the same bins after deduplicating retained snapshots so older exact keys preserve
  their call weights. Tinybird's forward queries preserve the original replacement keys during
  [schema migration](https://www.tinybird.co/docs/forward/guides/evolve-data-source).
- `AGENT_DEAD_LETTERS` preserves dead letters in the shared `__dlq__` instance. Recovery uses only
  shardId `"__dlq__"`; `retire-dead-letter` resolves records while retaining their payloads. The
  retirement migration deletes the old fact-ledger class and all its storage.
- Numeric token and cache columns are non-null. Missing source data is represented by `token_coverage` and `cache_coverage`.
- `cost_usd` is the only nullable metric column because pricing can be missing or coverage can be insufficient.
- File paths are repo-relative or coarse categories such as `outside_repo`; no stored path should contain a home directory or username.
- Agent Ingest is fact-only. Serialized envelopes do not carry raw transcript content or a raw-upload request flag.

## Convex (User/Config Storage)

Convex provides real-time backend-as-a-service with strong consistency and reactive queries.

### Schema Overview

Defined in `packages/convex/schema.ts`. The **Convex data model** view in the
[architecture map](../../docs/architecture/README.md) groups every table by domain and shows which
Convex component reads or writes each group; its coverage test fails CI when a table is missing.
The sections below cover the tables other systems depend on.

### Users Table

```typescript
users: defineTable({
  tokenIdentifier: v.string(), // Auth0 subject identifier
  email: v.string(),
  name: v.optional(v.string()),
  picture: v.optional(v.string()),
  enabled: v.boolean(),
}).index('by_token_identifier', ['tokenIdentifier']);
```

Created on first login via Auth0. The `enabled` flag allows soft-disabling users.

### API Keys Table

```typescript
apiKeys: defineTable({
  permissions: v.optional(v.array(apiKeyPermissionValidator)),
  key: v.string(),
  expiresAt: v.number(),
  userId: v.optional(v.id('users')),
  orgId: v.optional(v.id('organizations')),
  name: v.optional(v.string()), // User-assigned label
})
  .index('by_key', ['key'])
  .index('by_user_id', ['userId'])
  .index('by_org_id', ['orgId']);
```

API keys serve as the bridge between databases:

1. **Created in Convex**: User generates key via dashboard
2. **Authorized by Convex**: The Proxy posts each key to `/worker/authorize-api-key` and caches a grant in the isolate for 30 seconds. Keys are never copied to Workers KV
3. **Stored in traces as analytics key IDs**: the `ApiKey` column holds `sha256:` and the hex SHA-256 of the key (`analyticsKeyId` in `packages/utils/src/analytics-key.ts`), never the key itself
4. **Used for row-level security**: Tinybird JWT `fixed_params` limit reads to the caller's analytics key IDs

### Model Pricing Table

```typescript
modelPricing: defineTable({
  provider: v.string(),
  model: v.string(),
  promptCostPerMillion: v.number(),
  completionCostPerMillion: v.number(),
  cacheReadCostPerMillion: v.optional(v.number()),
  cacheWriteCostPerMillion: v.optional(v.number()),
  reasoningCostPerMillion: v.optional(v.number()),
  source: v.union(v.literal('manual'), v.literal('openrouter'), v.literal('default')),
  updatedAt: v.number(),
})
  .index('by_provider', ['provider'])
  .index('by_provider_model', ['provider', 'model']);
```

Pricing data is used by the Proxy Consumer and Agent Consumer to calculate costs. Sources:

- **manual**: Admin-entered pricing
- **openrouter**: Auto-fetched from OpenRouter API
- **default**: Fallback defaults

Pricing is synced to a KV namespace for fast lookup during queue processing.

### Cost Alert Tables

Organization-scoped cost alerts live in `costAlerts`, `costAlertChannels`, `costAlertMonitors`,
`costAlertStates`, and `costAlertDeliveries` in `packages/convex/schema.ts`. The legacy user-scoped
`alerts` table was emptied in production and removed from `packages/convex/schema.ts` in `TRA-518`
(deleting the empty physical table in the Convex dashboard is a separate step).

### Year Recap Table

`yearRecaps` holds one row per organization, user and year: build status, the person's time zone and
the finished aggregates (`packages/convex/recapSchema.ts`). Signing in calls `recap.ensure`, which
schedules one build. The build reads the `agent_recap_*` and `llm_recap_usage` pipes with a
two-minute token fixed to that organization, user, API keys, time zone and year, so the recap covers
the full year on every Subscription Tier. A failed build retries twice, and a person can start ten
builds a day. Agent totals use the person's time zone; API totals use UTC days,
because their rollup is daily. Deleting an API key clears its owner's API totals. On January 2 of
the following year `recap.buildMissing` runs four times and builds recaps for everyone still without
one, in UTC when their time zone is unknown. Builds stop on January 3, just before the weekly history sweep first deletes agent facts from the recap
year, and a daily job deletes rows a year after they were requested.

### MCP Tables

Tables supporting Model Context Protocol (MCP) server functionality:

```typescript
mcpSessions: defineTable({ ... })      // Active MCP sessions
mcpRefreshTokens: defineTable({ ... }) // OAuth refresh tokens
mcpClients: defineTable({ ... })       // Registered OAuth clients
mcpAuthCodes: defineTable({ ... })     // OAuth authorization codes
```

These support Claude Desktop and other MCP clients accessing trace data.

## Data Relationships

### API Keys as Foreign Keys

API keys connect the two databases:

```
┌─────────────────────────┐
│         Convex          │
├─────────────────────────┤
│ users                   │
│   └─> apiKeys (userId)  │
└───────────┬─────────────┘
            │
            │ sha256:<hex of key>
            │
            ▼
┌─────────────────────────┐
│        Tinybird         │
├─────────────────────────┤
│ otel_trace_spans        │
│   ApiKey column         │
└─────────────────────────┘
```

### Row-Level Security Flow

1. The user signs in through Auth0, and Web asks Convex for a read grant (`generateWebReadToken`).
   Convex signs a Pipes access grant naming the user, organization and, optionally, one pipe. It
   is an HS256 JWT with issuer `trace-flow-convex` and audience `trace-flow-pipes-api`, valid for
   five minutes (`packages/convex/pipesAccessGrant.ts`).
2. Web calls the Pipes API with that grant. The Pipes API posts it to Convex's
   `/worker/authorize-pipes-query` with its shared secret.
3. Convex (`authorizePipesQuery`) checks the grant and the user's membership, hashes the user's API
   keys into analytics key IDs and returns a Tinybird JWT for the one pipe, valid for 60 seconds.
4. Tinybird pipes filter on its fixed parameters, for example
   `WHERE ApiKey IN splitByChar(',', {api_keys})`.

```typescript
// packages/convex/integrations/tinybird.ts
export function visibilityDaysForPipe(resource: string, tier: SubscriptionTier): number {
  if (resource.startsWith('agent_')) return AGENT_VISIBILITY_DAYS[tier];
  if (LLM_ROLLUP_PIPES.has(resource)) return LLM_ROLLUP_VISIBILITY_DAYS[tier];
  return RETENTION_DAYS[tier];
}

export function withRowSecurityParams(
  scopes: TinybirdScope[],
  params: RowSecurityParams, // { apiKeyString, tier, orgId }
): TinybirdScope[] {
  return scopes.map((scope) => ({
    ...scope,
    fixed_params: {
      ...scope.fixed_params,
      api_keys: params.apiKeyString || NO_KEYS_SENTINEL,
      retention_days: visibilityDaysForPipe(scope.resource, params.tier),
      org_id: params.orgId || NO_ORG_SENTINEL,
    },
  }));
}
```

The sentinels `__NO_KEYS__` and `__NO_ORG__` keep an empty value from matching rows when a caller
has no API keys or organization. `retention_days` caps reads at the Subscription Tier's Visibility
Window for the data the pipe reads. Hobby gets 7 days across all three data classes. Pro gets 30 days
on raw span and request fact pipes, 365 days on rollup-backed LLM usage pipes, and 366 days on
`agent_*` pipes to cover the one calendar year of agent facts they keep. User-filtered branches of rollup
pipes cap their fact scans at 7 days on Hobby and 30 on Pro. Only Unlimited has a `retention_days`
above 366, which reads everything still stored. Convex derives the window from the organization's tier.

Agent pipes also receive `org_id` as a fixed parameter. Agent rows are scoped by organization rather than by user-facing API key because Collector Credentials are not API keys and never appear in API-key filters.

### Collector Credentials And Agent Ownership

Collector Credentials are hidden credentials for the CLI/Desktop collector. They are separate from user-facing API keys:

```typescript
collectorCredentials: defineTable({
  hashedSecret: v.string(),
  orgId: v.id('organizations'),
  userId: v.id('users'),
  collectorId: v.string(),
  status: v.union(v.literal('active'), v.literal('revoked')),
  scopes: v.optional(v.array(v.literal('provider_quota'))),
  expiresAt: v.number(),
});
```

`scopes` holds what the user approved beyond fact upload. A credential without it can only upload facts.

Convex syncs active credential hashes and their scopes to the `COLLECTOR_CREDS` KV namespace for Agent Ingest lookup. The plaintext secret is returned once at mint time and lives in the collector's credential store.

Agent Session ownership is claimed separately:

```typescript
agentSessionOwners: defineTable({
  orgId: v.id('organizations'),
  sessionPk: v.string(),
  userId: v.id('users'),
  collectorId: v.string(),
  claimedAt: v.number(),
}).index('by_org_session', ['orgId', 'sessionPk']);
```

This keeps session identity stable across credential rotation while preventing the same `OrgId + session_pk` from being silently overwritten by another user.

### Provider Quota

How much of a user's coding subscriptions is left ([ADR 0016](../../docs/adr/0016-provider-usage-tracking.md)). Fields are in `packages/convex/providerQuotaSchema.ts`.

| Table                  | One row per                                   | Written when                                                         |
| ---------------------- | --------------------------------------------- | -------------------------------------------------------------------- |
| `providerQuotas`       | organization, user and provider account       | Every accepted reading; it replaces the row                          |
| `providerQuotaSamples` | recorded change to one account's quota window | The whole-number percentage or the reset time changed since the last |

Both are private to the user and never join agent facts. Accounts are a SHA-256 key and a redacted email. Convex stamps the time. A weekly cron deletes rows older than 370 days, and organization deletion removes both tables.

## Query Patterns

### Time-Range Aggregation (Tinybird)

```sql
SELECT
  toStartOfHour(toDateTime(Timestamp / 1000000000)) as hour,
  count() as requests,
  avg(Duration / 1000000) as avg_latency_ms
FROM otel_trace_spans
WHERE ReceivedAt BETWEEN {start} AND {end}
  AND ApiKey IN splitByChar(',', {api_keys})
GROUP BY hour
ORDER BY hour
```

### Trace Lookup (Tinybird)

```sql
SELECT *
FROM otel_trace_spans
WHERE TraceId = {trace_id}
  AND ApiKey IN splitByChar(',', {api_keys})
ORDER BY Timestamp
```

### User Data (Convex)

```typescript
// Real-time reactive query
const apiKeys = useQuery(api.apiKeys.list);

// Point mutation
await ctx.db.insert('apiKeys', {
  key: crypto.randomUUID(),
  expiresAt: args.expiresAt,
  userId: user._id,
});
```

### Agent Sessions (Tinybird)

```sql
SELECT session_pk, maxMerge(LastEventAt) AS last_event_at
FROM agent_session_summaries_published
WHERE OrgId = {org_id}
GROUP BY session_pk
ORDER BY last_event_at DESC
LIMIT 100
```

Agent dashboard and MCP surfaces should prefer serving tables and bounded pipes over broad scans of base facts. Versioned `agent_*_fact_versions` reads are for diagnostics and derivation, not the default product contract.

## Data Lifecycle

### Trace Data

1. **Creation**: Consumer worker inserts via Tinybird Events API
2. **Retention**: 7 days on Hobby, 30 days on Pro (with the exception under
   [TTL](#ttl-per-row-retention)), indefinite on Unlimited, stamped per row as `RetentionExpiresAt`
3. **Deletion**: ClickHouse TTL at `RetentionExpiresAt`, API key removal, or organization
   deletion. Both deletions remove rows through the Datasources API by analytics key ID

Removing an API key deletes its rows from every API key datasource, including
`trace_filter_options`. The deletion runs when the key is removed and again an hour later,
after spans the Proxy had already accepted have landed. Organization deletion does the same for
the keys the organization still has. A span that reaches Tinybird after the last pass, replayed
from the Proxy Consumer's dead-letter queue or flushed late by a TraceBatcher that could not reach
Tinybird, can still land; dropping those at ingestion is tracked in TRA-460.

### User Data

1. **Creation**: On first Auth0 login
2. **Updates**: Via Convex mutations (real-time)
3. **Deletion**: Organization deletion, run by an admin or 30 days after a subscription is canceled

### Organization Deletion

1. **Start**: `deletionStartedAt` is set, which refuses new sign-ins to the organization, Analyst
   answers, Collector session claims, usage snapshots, auto top-ups and add-on credits
2. **Analytics**: Agent ingestion is drained and erased, then Tinybird rows are deleted for the
   organization's API keys
3. **Records**: Convex records are deleted in bounded batches, and the Stripe subscription is
   canceled
4. **Analyst conversations**: An Analyst answer that started before deletion can write until Convex
   ends its action, 30 minutes later. A scheduled job erases each conversation from the Agent
   component 31 minutes after deletion starts, then its `analystThreads` row
5. **Finalization**: Records written since step 3 are swept again, then the subscription record is
   deleted and `deletedAt` is set, immediately when the organization has no Analyst
   conversations, otherwise once their erasure finishes

### API Keys

1. **Creation**: User generates via dashboard
2. **Authorization**: Convex checks the key, its expiry and the owner's active membership on each Proxy authorization call
3. **Deletion**: User revokes in Convex; cached Proxy grants lapse within 30 seconds. The key's
   Tinybird rows are deleted at once and again an hour later (see Trace Data)

### Agent Facts

1. **Creation**: Agent Consumer inserts versioned facts under an organization write permit
2. **Retention**: One calendar year on Hobby and Pro, indefinite on Unlimited. The Tinybird TTL is 50
   years because a table cannot vary it by tier. A weekly Convex job (`agentHistoryExpiry`) deletes older
   facts, snapshots and manifest rows for every organization that is not Unlimited. Ingestion rejects
   facts older than one year on every tier
3. **Retries**: Delivery receipts prevent repeating completed writes
4. **Corrections**: Later revisions replace matching identities and tombstone old event dates
5. **Publication**: A manifest exposes captured dates only after every snapshot target succeeds

### Collector Credentials

1. **Creation**: Convex mints a hidden Collector Credential for CLI/Desktop
2. **Sync**: Convex syncs the hashed secret to `COLLECTOR_CREDS` KV
3. **Use**: Agent Ingest authenticates the raw secret against the hash
4. **Revocation**: Convex marks the credential revoked and removes it from KV

## Schema Evolution

### Tinybird

New attributes can be added to `SpanAttributes` JSON without schema changes. For new indexed columns:

1. Create new materialized view with additional columns
2. Use `FORWARD_QUERY` for zero-downtime migration
3. Switch queries to new view
4. Drop old view

### Convex

Schema changes are managed via Convex's migration system:

1. Add new optional fields first
2. Backfill data if needed
3. Make fields required after backfill
4. Convex validates schema at deploy time
