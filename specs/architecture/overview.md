# System Architecture Overview

Trace Flow is an LLM observability platform that captures, processes, and visualizes two kinds of data:

- proxied LLM request/response traces and OpenTelemetry exports (`POST /v1/traces`)
- local AI-agent conversation facts from the Trace Flow collector

The LLM proxy path is designed around a single guiding principle: **never add latency to the user's LLM requests**. OpenTelemetry exporters (from applications, local proxies, or coding agents) share the Proxy Worker's generic `POST /v1/traces` endpoint and API-key auth. The local collector's agent conversation path uses the same edge, queue, and Tinybird posture, but it is a separate Collector Credential-authenticated ingest path with its own workers and `agent_*` tables.

Agent Conversation Analytics is not production-ready until the gates in `docs/guides/agent-conversation-analytics/ROADMAP.md` are complete.

## System Diagram

LLM request and OpenTelemetry ingest path:

```text
Client/SDK ------------------------------> Proxy Worker (/{provider}/*) -> LLM Provider
                                               ^
OpenTelemetry exporters (apps, agents) --------+ (POST /v1/traces, OTLP/HTTP spans)
                                               |
                                               | durable intake before terminal EOF / 200 (recorded traffic)
                                               v
                                        R2 Trace Delivery Envelope
                                               |
                                               | queue reference + scheduled recovery
                                               v
                                        Proxy Consumer Worker
                                           |              |
                                           v              v
                                    R2 Body Object   TraceBatcher Durable Object
                                    (proxy only)            |
                                                            v
                                                   Tinybird otel_* tables
```

Agent conversation path (local Collector; agent telemetry exported over OpenTelemetry instead hits the Proxy Worker's generic `POST /v1/traces` endpoint above using an org API Key):

```text
Trace Flow CLI/Desktop -> Agent Ingest Worker
          |                       |
          |                       +-> Convex compatibility policy and session ownership
          |                       v
          |              Agent Consumer acceptance RPC
          |                       v
          |              Encrypted R2 Agent Delivery
          |                       |
          |              Registered delivery reference
          |                       v
          |               agent-ingest Queue
          |                       |
          |                       v
          |               Agent Consumer Worker
          |                       |
          |              AgentDelivery Durable Object
          |                       |
          |              AgentDeliveryCoordinator
          |                       |
          |                       v
          |          Tinybird versioned facts and snapshots
          +-> Collector Credential in COLLECTOR_CREDS KV
```

Read path:

```text
Web Dashboard -> Convex -> Pipe Token -> Pipes API -> Tinybird Pipes
Web Dashboard -> Convex -> Body Access Token -> Raw API -> R2 Body Objects
MCP -> Convex OAuth/JWT -> Pipes API -> Tinybird Pipes
```

## Core Design Principles

### Zero-Latency LLM Capture

The proxy worker streams responses to clients immediately while capturing data asynchronously. This is achieved through:

- **Stream duplication**: Using `ReadableStream.tee()` to duplicate the request body
- **Transform streams**: Capturing response chunks without blocking the stream
- **Durable intake**: the response may stream immediately, but captured responses do not reach
  terminal EOF until the R2 delivery envelope exists
- **Deferred publication**: queue publication and recovery run through `c.executionCtx.waitUntil()`;
  the R2 envelope remains available if publication is lost or uncertain

### Queue-Based Decoupling

The proxy and agent ingest paths are decoupled from their consumers via Cloudflare Queues. This separation provides:

- **Failure isolation**: Consumer failures do not affect proxy latency or collector upload acceptance after enqueue
- **Batching efficiency**: Consumers process up to 100 messages at a time
- **Retry semantics**: Automatic retries with dead-letter queues for failed messages
- **Independent scaling**: Proxy and ingest workers scale for request volume; consumers scale for processing load

### Canonical analytics

Analytics data flows in one direction: ingest worker to queue to Tinybird. There are no distributed transactions in the hot path.

- The LLM path writes OTel-shaped spans into `otel_*` datasources.
- The agent path writes versioned canonical facts and bounded snapshots into `agent_*` datasources.
- Agent delivery receipts keep retries from repeating completed writes.
- Later accepted revisions replace same-identity facts; cross-date corrections include old-day tombstones.
- Product endpoints select the latest published snapshot generation per date.

## Data Flow

### 1. Request Capture (Proxy Worker)

When a client sends an LLM request through the proxy:

1. **Authentication**: Validate API key against KV namespace
2. **Route resolution**: Map path prefix, such as `/openai/`, to provider base URL
3. **Stream duplication**: Split request body into proxy stream and capture stream
4. **Forward request**: Send to the LLM provider and stream all but the terminal response byte
5. **Durable intake**: Capture the complete response and persist its R2 delivery envelope
6. **Deferred publication**: Release terminal EOF and publish the envelope reference through `waitUntil()`

The proxy handles both streaming (SSE) and non-streaming responses, extracting timing metrics like time-to-first-token from SSE events.

### 2. Queue Processing (Proxy Consumer Worker)

The proxy consumer receives batches of queue messages and:

1. **Route messages**: Shard by API key hash for Durable Object affinity
2. **Build traces**: Transform queue messages into OpenTelemetry-format traces
3. **Calculate costs**: Look up model pricing from KV and compute costs
4. **Batch to Durable Object**: Send traces to a `TraceBatcher` Durable Object

### 3. Trace Batching (Durable Object)

Each `TraceBatcher` instance:

1. **Buffers traces**: Store in SQLite until batch is full or timeout triggers
2. **Flush to Tinybird**: Send batches of up to 10,000 traces via Events API
3. **Handle failures**: Retry with exponential backoff, preserve traces in SQLite on failure

### 4. Agent Collector Ingest

The local collector in the CLI or desktop app parses supported local transcript stores into typed facts and posts them to Agent Ingest:

1. **Collector Credential authentication**: Validate `X-Trace-Flow-Collector-Secret` against the Convex-synced `COLLECTOR_CREDS` KV namespace
2. **Compatibility policy**: Fetch the Convex-owned desktop/parser version policy and fail closed when no recent policy is available
3. **Rate limiting**: Apply the per-org `AGENT_INGEST_LIMITER`
4. **Validation and redaction**: Validate the envelope, inflate gzip bodies, and re-redact free-text excerpts as a server-side backstop
5. **Session ownership**: Claim `OrgId + session_pk` in Convex so duplicate uploads from another user do not overwrite ownership
6. **Durable staging**: Agent Ingest submits groups to Agent Consumer, which stores bounded encrypted R2 deliveries and reserves their acceptance revisions
7. **Queue publication**: Agent Consumer enqueues small tenant-bound delivery references

### 5. Agent Fact Processing

The agent consumer receives queue batches and:

1. **Validate queue contract**: Off-contract messages log an error, retry, and eventually dead-letter
2. **Price messages**: Read `MODEL_PRICING` KV and compute `cost_usd` only where usage and pricing coverage are sufficient
3. **Map rows**: Convert typed facts into Tinybird row shapes for messages, tool events, file events, capability snapshots, pull request links, and review-unit attributions
4. **Serialize writes**: Use the organization coordinator to acquire a canonical write permit
5. **Insert facts**: Write immutable versioned rows, reconciling uncertain outcomes through delivery receipts
6. **Publish snapshots**: Capture dirty dates and publish their manifest after every Copy succeeds

### 6. Visualization (Web Dashboard)

The web dashboard queries trace and agent data:

1. **Scoped authorization**: Convex mints short-lived Pipe Tokens and Body Access Tokens
2. **Trace queries**: Frontend sends Pipe Tokens to Pipes API, which forwards queries to Tinybird
3. **Body retrieval**: Frontend sends request-scoped Body Access Tokens to Raw API
4. **Agent analytics**: `/app/agents` reads org-scoped `agent_*` pipes through Pipes API

## Key Architectural Patterns

### Streaming With Capture

```typescript
const validated = await validateRequest(c);
const forwarded = await forwardToUpstream(c, validated);
const attached = attachCapture(forwarded);

const durableCapture = async () => {
  const drained = await drainCapture(attached);
  const transaction = buildTransaction(drained, logger);
  const persisted = await persistTransaction(c.env, transaction, options);
  c.executionCtx.waitUntil(enqueuePersistedTransaction(c.env, persisted, logger));
  attached.capture.release();
};

c.executionCtx.waitUntil(durableCapture());
return respond(attached);
```

### Sharded Trace Batching

Queue messages are sharded across multiple `TraceBatcher` instances to prevent hot spots:

```typescript
const shardId = calculateShardId(apiKey, NUM_SHARDS);
const batcherId = env.TRACE_BATCHER.idFromName(`batcher-${shardId}`);
const batcher = env.TRACE_BATCHER.get(batcherId);
await batcher.addTraces(traces);
```

### Agent delivery coordination

Each encrypted delivery has bounded receipt metadata in `AgentDelivery`. The organization
coordinator assigns its revision and serializes canonical writes. It tracks dirty dates and
coordinates snapshot publication without retaining historical fact bodies.

`AgentDeadLetters` preserves agent DLQ records in the shared `__dlq__` instance. Recovery accepts
only shardId `"__dlq__"`; `retire-dead-letter` resolves a record while keeping its payload. The
retirement migration permanently deletes the old fact-ledger class and its storage.

### Row-Level Security

Pipe Tokens include `fixed_params` that restrict query results. LLM trace scopes use API keys. Agent scopes use org identity.

```typescript
const scopesWithApiKeys = args.scopes.map((scope) => ({
  ...scope,
  fixed_params: {
    api_keys: userApiKeys.join(','),
  },
}));
```

Collector Credentials are not API keys. They do not appear in API-key filters and cannot call the Proxy. They authenticate only the Agent Ingest Worker.

## Infrastructure

### Cloudflare Resources

| Resource          | Purpose                                                                                            | Environment Separation               |
| ----------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Workers           | Proxy, Proxy Consumer, Agent Ingest, Agent Consumer, Pipes API, Raw API, MCP, Analyst Sandbox, Web | Env-specific names and bindings      |
| Queue             | LLM trace message passing                                                                          | `trace-flow-requests-{env}`          |
| Queue             | Agent delivery references                                                                          | `agent-ingest-{env}`                 |
| Dead Letter Queue | Failed LLM trace messages                                                                          | `trace-flow-requests-dlq-{env}`      |
| Dead Letter Queue | Failed agent deliveries or off-contract messages                                                   | `agent-ingest-dlq-{env}`             |
| R2 Bucket         | Request/response bodies                                                                            | `trace-flow-storage-{env}`           |
| R2 Bucket         | Encrypted agent deliveries                                                                         | `trace-flow-agent-deliveries-{env}`  |
| KV Namespace      | API key validation                                                                                 | `trace-flow-api-keys-{env}`          |
| KV Namespace      | Model pricing cache                                                                                | Separate namespace                   |
| KV Namespace      | Collector Credential lookup                                                                        | Separate `COLLECTOR_CREDS` namespace |
| Durable Objects   | Trace batching, agent delivery and snapshot coordination, shared dead-letter recovery              | Per-worker instances                 |
| Rate Limit        | Agent ingest org burst guard                                                                       | `AGENT_INGEST_LIMITER`               |

### External Services

| Service  | Purpose                                                                                   |
| -------- | ----------------------------------------------------------------------------------------- |
| Tinybird | Managed ClickHouse for trace spans, agent facts, rollups, and analytics                   |
| Convex   | Backend for users, API keys, collector credentials, session ownership, alerts, MCP server |
| Auth0    | Authentication for web dashboard and API                                                  |
| Sentry   | Error monitoring across all workers                                                       |

## Deployment Architecture

The system uses environment separation at the Cloudflare resource level:

- **Development**: Uses `-dev` suffixed resources, deployed via `bun run deploy:dev`
- **Preview**: Uses preview resources where configured, auto-deployed on PRs
- **Production**: Uses production resources, auto-deployed on merge to main

Workers share the same codebase but connect to different queues, buckets, and KV namespaces based on the deployment environment. The agent analytics production path is tracked separately in `docs/guides/agent-conversation-analytics/ROADMAP.md`; production bindings exist, but the feature remains blocked until the user-facing collector, production smoke, observability, CI, and dashboard truth gates are complete.
