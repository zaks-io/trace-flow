# System Architecture Overview

Trace Flow is an LLM observability platform that captures, processes, and visualizes two kinds of data:

- proxied LLM request/response traces and OpenTelemetry exports (`POST /v1/traces`)
- local AI-agent conversation facts from the Trace Flow collector

The proxy lets clients read a response while it captures the trace. Recording adds a storage
dependency at the end of the stream. Tinybird insertion runs separately so a slow analytics write
does not hold a client connection open.

OpenTelemetry exporters use the same gateway and API-key authorization as model calls.
The collector uses its own credential, Workers and `agent_*` tables. Agent Conversation Analytics
still has [open production readiness checks](../../docs/guides/agent-conversation-analytics/ROADMAP.md).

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
Web Dashboard -> Convex -> Pipe Access Grant -> Pipes API -> Tinybird Pipes
Web Dashboard -> Convex -> Body Access Token -> Raw API -> R2 Body Objects
MCP -> Convex -> scoped Tinybird JWT -> Tinybird Pipes
```

## Core Design Principles

### Streaming and durability

The [proxy](../components/proxy.md) buffers and validates each request before forwarding it.
It overlaps the recording decision with the upstream call. A recorded response can stream while
the model generates, but the proxy withholds the final byte and end of stream until R2 accepts
the delivery envelope. If that write fails, the client sees a stream error. A queue failure
after storage leaves a recovery copy in R2.

See [the failure cases](../../docs/guides/trace-delivery-recovery.md) and
[production latency measurements](../../docs/guides/proxy-latency-report-2026-12-11.md).

### Queue-Based Decoupling

The Proxy enqueues a reference after recording a delivery in R2. Agent Ingest calls Agent
Consumer directly for admission and storage. Agent Consumer then enqueues references for fact
processing. Both queues deliver batches of up to 100 messages and route exhausted retries to
dead-letter queues. The [agent admission limits](../../docs/adr/0024-bounded-agent-ingestion.md)
allow a backlog to slow new uploads before it overwhelms the consumer.

### Canonical analytics

Analytics data flows in one direction: ingest worker to queue to Tinybird. There are no distributed transactions in the hot path.

- The LLM path writes OTel-shaped spans into `otel_*` datasources.
- The agent path writes versioned canonical facts and bounded snapshots into `agent_*` datasources.
- Agent delivery receipts keep retries from repeating completed writes.
- Later accepted revisions replace same-identity facts; cross-date corrections include old-day tombstones.
- Product endpoints select the latest published snapshot generation per date.

## Data Flow

### 1. Request Capture (Proxy Worker)

1. [Validate](../../apps/proxy/src/pipeline/validateRequest.ts) the caller, provider route and
   request body. Convex authorizes API keys. KV supplies subscription data.
2. [Forward](../../apps/proxy/src/pipeline/forwardToUpstream.ts) with the provider credentials.
   The proxy strips its own credentials and trace context.
3. [Capture](../../apps/proxy/src/pipeline/attachCapture.ts) the upstream response through a
   bounded transform. For server-sent events the parser can read usage and errors even after
   the retained body reaches its limit.
4. For recorded traffic, [persist](../../apps/proxy/src/transaction.ts) the metadata and optional
   encrypted bodies. Release the stream and enqueue a reference once the write succeeds.

### 2. Queue Processing (Proxy Consumer Worker)

The [consumer](../../apps/proxy-consumer/src/index.ts) loads the referenced envelope and copies
any encrypted body to `bodies/{requestId}`. It builds OpenTelemetry spans with pricing where
available, then stages them by message ID in a TraceBatcher shard. After staging succeeds,
it removes the envelope and acknowledges the queue message. A retry can complete an interrupted
handoff without inserting those spans again.

### 3. Trace Batching (Durable Object)

[TraceBatcher](../../apps/proxy-consumer/src/batcher.ts) buffers spans in SQLite and sends
bounded batches to Tinybird. It automatically retries writes known to have failed before
insertion. An uncertain outcome needs [reconciliation](../../docs/guides/trace-delivery-recovery.md)
because retrying a successful append could double-count usage.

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

### 6. Dashboard and MCP queries

1. Convex issues a short-lived Pipe Access Grant to the browser.
2. [Pipes API](../../apps/pipes-api/src/authorization.ts) exchanges the grant with Convex for
   a scoped Tinybird token and forwards dashboard queries, including agent analytics.
3. To read captured bodies, the browser sends a request-specific Body Access Token to
   [Raw API](../../apps/api/src/index.ts). Raw API rechecks authorization with Convex and
   enforces organization and retention limits.
4. [MCP tools](../../packages/mcp-core/src/tinybird.ts) query Tinybird directly with scoped
   tokens from Convex. They have no body access.

## Key Architectural Patterns

### Streaming With Capture

The [capture test](../../apps/proxy/src/__tests__/streaming/capture.test.ts) makes the
durability boundary observable. Given `complete` as the response, the client reads `complet`
while persistence is pending. Only after release does it receive the final `e` and end of stream.

### Sharded Trace Batching

The [shard selection](../../apps/proxy-consumer/src/index.ts) keeps a delivery and its retries
on the same message ledger. Model requests and generic OTLP exports use the analytics key
identifier. Imported executions use organization identity so a retry with a different API key
in that organization reaches the same ledger.

### Agent delivery coordination

Each encrypted delivery has bounded receipt metadata in `AgentDelivery`. The organization
coordinator assigns its revision and serializes canonical writes. It tracks dirty dates and
coordinates snapshot publication without retaining historical fact bodies.

`AgentDeadLetters` preserves agent DLQ records in the shared `__dlq__` instance. Recovery accepts
only shardId `"__dlq__"`; `retire-dead-letter` resolves a record while keeping its payload. The
retirement migration permanently deletes the old fact-ledger class and its storage.

### Row-Level Security

Convex [sets fixed query parameters](../../packages/convex/integrations/tinybird.ts) on
Tinybird tokens for the caller's analytics key identifiers, organization and visibility window.
The browser holds only the grant used to request a query.

Collector Credentials are not API keys. They do not appear in API-key filters and cannot call the Proxy. They authenticate only the Agent Ingest Worker.

## Infrastructure

### Cloudflare Resources

| Resource          | Purpose                                                                               | Environment Separation               |
| ----------------- | ------------------------------------------------------------------------------------- | ------------------------------------ |
| Workers           | Proxy, Proxy Consumer, Agent Ingest, Agent Consumer, Pipes API, Raw API, MCP, Web     | Env-specific names and bindings      |
| Queue             | LLM trace message passing                                                             | `trace-flow-requests-{env}`          |
| Queue             | Agent delivery references                                                             | `agent-ingest-{env}`                 |
| Dead Letter Queue | Failed LLM trace messages                                                             | `trace-flow-requests-dlq-{env}`      |
| Dead Letter Queue | Failed agent deliveries or off-contract messages                                      | `agent-ingest-dlq-{env}`             |
| R2 Bucket         | Trace delivery envelopes and encrypted request/response bodies                        | `trace-flow-storage-{env}`           |
| R2 Bucket         | Encrypted agent deliveries                                                            | `trace-flow-agent-deliveries-{env}`  |
| KV Namespace      | Subscription snapshots                                                                | `trace-flow-api-keys-{env}`          |
| KV Namespace      | Model pricing cache                                                                   | Separate namespace                   |
| KV Namespace      | Collector Credential lookup                                                           | Separate `COLLECTOR_CREDS` namespace |
| Durable Objects   | Trace batching, agent delivery and snapshot coordination, shared dead-letter recovery | Per-worker instances                 |
| Rate Limit        | Agent ingest org burst guard                                                          | `AGENT_INGEST_LIMITER`               |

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
- **Preview**: The repository owner dispatches [PR previews](../../.github/workflows/preview.yml) manually
- **Production**: Uses production resources, auto-deployed on merge to main

Workers share the same codebase but connect to different queues, buckets, and KV namespaces based on the deployment environment. The agent analytics production path is tracked separately in `docs/guides/agent-conversation-analytics/ROADMAP.md`; production bindings exist, but the feature remains blocked until the user-facing collector, production smoke, observability, CI, and dashboard truth gates are complete.
