# Proxy Consumer Worker

The Proxy Consumer Worker processes queue messages from the proxy, transforms them into OpenTelemetry traces, and sends them to Tinybird for storage. It uses Durable Objects to batch writes, reducing the number of API calls to Tinybird.

## What It Does

The proxy consumer receives delivery references, loads their R2 envelopes, copies encrypted bodies to
canonical Body Object keys, builds spans, and stages them in TraceBatcher Durable Objects. Legacy
inline queue messages remain readable during cutover.

## Queue Processing

Cloudflare Queues deliver messages in batches of up to 100 messages. The consumer processes each message:

1. Resolves a delivery reference or legacy inline message
2. Copies an envelope's encrypted body to `bodies/{requestId}` (or `bodies-unlimited/{orgId}/{requestId}` for the Unlimited tier) when present
3. Looks up pricing data and builds OpenTelemetry spans
4. Routes spans to the appropriate Durable Object shard
5. Removes the delivery envelope and acknowledges only after durable shard handoff

## Message Types

The consumer handles two message types:

**Delivery Reference Messages**: Current Proxy output. They point to R2 envelopes containing LLM or
OTLP capture data and an optional encrypted Body Object.

**Legacy Inline Messages**: Pre-cutover LLM and OTLP messages. They remain supported until old queue
retries and backlogs are drained.

## Trace Building

For LLM requests, the consumer builds a hierarchical trace structure following OpenTelemetry GenAI semantic conventions:

**Root Span**: Represents the overall LLM request with attributes:

- `gen_ai.system`: Provider name (openai, anthropic, etc.)
- `gen_ai.request.model`: Model identifier
- `gen_ai.usage.input_tokens` / `gen_ai.usage.output_tokens`: Token counts
- `gen_ai.cost.total`: Calculated cost in dollars
- `gen_ai.server.time_to_first_token`: TTFT for streaming responses

**Content Block Spans** (streaming only): Child spans for each content block:

- `gen_ai.response.thinking`: Extended thinking blocks
- `gen_ai.response.text`: Text content blocks
- `gen_ai.response.tool_use`: Tool call blocks

**Response Span** (non-streaming): Single child span for the complete response.

## Sharding Strategy

[The consumer](../../apps/proxy-consumer/src/index.ts) chooses a shard key for each delivery.
Model requests and ordinary OTLP exports use the analytics key identifier. Imported executions
use the organization ID so [retries under different keys](../../apps/proxy-consumer/src/__tests__/index.integration.test.ts)
reach the same ledger.

[Hashing the key](../../apps/proxy-consumer/src/sharding.ts) modulo the shard count selects a
TraceBatcher instance. The default is ten shards. This keeps retries on the same shard while the
shard count stays fixed. Messages can arrive out of order.

## TraceBatcher Durable Object

The TraceBatcher accumulates traces in SQLite storage and flushes them to Tinybird in batches. This reduces API calls from potentially thousands per minute to a handful of batch writes.

**Batching Thresholds**:

- Size-based: Flushes at 10,000 traces
- Time-based: [Schedules a flush](../../apps/proxy-consumer/src/batcher.ts) after 60 seconds plus up to one second of jitter

**SQLite Storage**: Uses the Durable Object's built-in SQLite to persist traces between flushes. This ensures traces survive worker restarts or Tinybird temporary failures.

## Pricing Calculation

The consumer calculates costs for each request using pricing data from KV:

1. Looks up pricing by `pricing:{provider}:{model}` key
2. Falls back to model prefix match (strips date suffix like `-20250929`)
3. Checks the published OpenRouter catalog on a miss, except for direct TypeSafe requests
4. Calculates cost breakdown (input, output, cache, reasoning)

Costs are stored in microdollars (1/1,000,000 of a dollar) for precision, then converted to dollar strings in span attributes.

## OpenRouter Pricing Fallback

Convex publishes the validated OpenRouter catalog to `catalog:openrouter:v1` every five minutes.
The Proxy Consumer reads the catalog on an exact and family price miss. Qualified IDs, canonical slugs
and unique bare names resolve on the first request after publication. Anthropic's dashed versions
(`claude-opus-5-6`) match OpenRouter's dotted ones (`claude-opus-5.6`). Prices include OpenRouter's
long-context rates. Unknown or ambiguous names remain unpriced. If the catalog read fails, the batch still stages its spans with unknown fallback
prices. The next batch reads KV again. The last successful publication expires after 24 hours. Direct TypeSafe requests
use the official TypeSafe rate. The Agent Consumer uses the same catalog on a miss, but only for
Anthropic, OpenAI and Meta models, whose OpenRouter prices follow the provider's own.

## Tinybird Integration

Traces are sent to Tinybird using their Events API:

- Endpoint: `{host}/v0/events?name={datasource}`
- Format: NDJSON (newline-delimited JSON)
- Timeout: 60 seconds

Writes use `wait=true` and require an HTTP 200 receipt confirming every row and zero quarantine rows.
The batcher persists an in-flight record before sending. Only outcomes documented as definitely not
written are retried automatically; timeouts, partial receipts, and other ambiguous results remain in
recovery storage for explicit reconciliation.

## Dead Letter Queue

Messages that exhaust the main queue are preserved through the DLQ consumer. A failed preservation
attempt retries the DLQ message and emits a fatal signal rather than acknowledging it.

Common failure scenarios:

- Malformed message data
- Persistent Tinybird failures
- Pricing lookup errors for non-OpenRouter providers

## Bindings

| Binding               | Type           | Purpose                                                              |
| --------------------- | -------------- | -------------------------------------------------------------------- |
| `STORAGE`             | R2 Bucket      | Loads/completes delivery envelopes and copies encrypted Body Objects |
| `TRACE_BATCHER`       | Durable Object | Batches traces before Tinybird writes                                |
| `MODEL_PRICING`       | KV Namespace   | Stores model pricing data                                            |
| `TINYBIRD_TOKEN`      | Secret         | Auth token for Tinybird API                                          |
| `TINYBIRD_HOST`       | Variable       | Tinybird API endpoint                                                |
| `TINYBIRD_DATASOURCE` | Variable       | Target datasource name                                               |

## Key Files

- [Queue handling and acknowledgement](../../apps/proxy-consumer/src/index.ts)
- [SQLite staging, batching and recovery](../../apps/proxy-consumer/src/batcher.ts)
- [OpenTelemetry span construction](../../apps/proxy-consumer/src/spans.ts)
- [Shard selection](../../apps/proxy-consumer/src/sharding.ts)
- [OpenRouter catalog lookup](../../packages/pricing/src/openrouter-pricing.ts)
- [Capture during a catalog outage](../../apps/proxy-consumer/src/openrouter-pricing.ts)
- [Tinybird writes](../../apps/proxy-consumer/src/tinybird.ts)
- [Cost calculation](../../packages/pricing/src/pricing.ts)
