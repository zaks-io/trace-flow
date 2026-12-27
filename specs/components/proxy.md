# Proxy Worker

The Proxy Worker is the entry point for model requests and direct OTLP exports. It streams provider
responses while capturing observability data, then makes accepted captures durable before reporting
terminal success.

## Request Flow

1. The proxy rate-limits the caller and checks the Trace Flow API key with Convex. Successful
   grants are cached within the isolate for up to 30 seconds.
2. It validates the route and buffers the request within a 10 MiB limit before checking the
   organization rate limit.
3. Forwarding to the provider overlaps the recording decision. The proxy awaits that decision
   before attaching response capture. If recording is skipped, the response carries
   `X-Trace-Flow-Recording: false` and the reason.
4. For recorded responses, the proxy streams bytes while it collects metadata. It holds the final
   byte and end of stream until R2 accepts a delivery envelope under `trace-deliveries/`.
5. The proxy releases the response and publishes a small queue reference independently.
   A scheduled sweep republishes stale references.

See the [streaming sequence](https://specs.trace-flow.dev/view/llmRequestCapture/) and
[failure paths](https://specs.trace-flow.dev/view/captureRejections/).

## Provider Routing

The proxy uses path-based routing to determine the target provider. The first path segment identifies the provider, and the remaining path is appended to the provider's base URL.

| Path Prefix     | Target Base URL                             |
| --------------- | ------------------------------------------- |
| `/openai/*`     | `https://api.openai.com`                    |
| `/anthropic/*`  | `https://api.anthropic.com`                 |
| `/openrouter/*` | `https://openrouter.ai/api`                 |
| `/groq/*`       | `https://api.groq.com/openai`               |
| `/google/*`     | `https://generativelanguage.googleapis.com` |
| `/meta/*`       | `https://api.meta.ai`                       |
| `/typesafe/*`   | `https://api.typesafe.ai`                   |

Example: A request to `/openai/v1/chat/completions` forwards to `https://api.openai.com/v1/chat/completions`.

## Request size and response capture

[Validation](../../apps/proxy/src/pipeline/validateRequest.ts) checks both the declared length
and the bytes read from the stream. A [chunked request over the limit](../../apps/proxy/src/__tests__/request-limits.test.ts)
gets a 413 before the provider receives any bytes or the usage check charges a unit.
[Forwarding](../../apps/proxy/src/pipeline/forwardToUpstream.ts) uses the validated buffer and
gives capture an independent stream over those bytes.

The [response transform](../../apps/proxy/src/streaming/capture.ts) records the first nonempty
chunk time and the total byte count. It stops retaining chunks once the next chunk would exceed
20 MiB or 5,000 chunks. Forwarding and bounded event parsing continue, so the proxy can still
[collect terminal token usage](../../apps/proxy/src/__tests__/transaction.test.ts).

## Durable intake and `waitUntil`

The [request handler](../../apps/proxy/src/index.ts) uses `waitUntil()` to keep capture running
after returning a streaming response. The transform itself waits for persistence before releasing
the final byte. The proxy removes `Content-Length` on recorded streams so clients must observe
the stream ending. If persistence fails, the stream errors. For a response with no body, the
handler awaits persistence directly and can return a retryable 503.

Once R2 accepts the envelope, a failed queue send can be [recovered](../../docs/guides/trace-delivery-recovery.md)
without holding the client connection open.

## SSE Streaming Support

For Server-Sent Events (SSE) responses (`Content-Type: text/event-stream`), the proxy parses individual events to extract detailed timing and token data. It tracks:

- Message boundaries (message_start, message_stop)
- Content blocks (thinking, text, tool_use)
- Token usage accumulated across events
- Per-block timing for Gantt chart visualization

The delivery envelope retains only bounded event identity/timing summaries, aggregate usage, and
metadata presence flags. When body storage is enabled, the encrypted Body Object can include raw
event data, refusal text and reasoning text within the capture limits.

## R2 Storage

Request and response bodies are encrypted together inside the pending delivery envelope. Proxy
Consumer later copies that encrypted payload to the canonical Body Object key:

- Pending delivery: `trace-deliveries/{environment-namespace}-{uuid}` (or `trace-deliveries/provisional-{environment-namespace}-{uuid}` with `customMetadata` for OTLP exports written alongside `UsageTracker` evaluation, which is invisible to the committed sweep prefix and only republished by the provisional sweep pass when `UsageTracker` recorded the key as accepted)
- Combined body payload: `bodies/{requestId}`, or `bodies-unlimited/{orgId}/{requestId}` for the Unlimited tier

When body storage is omitted, the envelope contains metadata only. A failed envelope write is a
retryable intake failure, not a body-less queue success.

Body objects are encrypted before storage using `BODY_ENCRYPTION_ROOT_KEY`, `BODY_ENCRYPTION_KEY_ID`,
and the owning organization id. The Proxy refuses to store bodies when the encryption context is
missing.

## Queue Message Structure

After capture, the proxy enqueues a [`TraceDeliveryMessage`](../../packages/types/src/queue.ts)
with a type tag, the R2 envelope key and optional Sentry trace context. Request metadata, tokens,
errors, bounded SSE timing summaries, W3C context and the optional encrypted Body Object remain
in the referenced envelope.

## W3C Trace Context Support

The proxy supports distributed tracing through W3C Trace Context headers:

- `traceparent`: Extracts trace ID and parent span ID
- `tracestate`: Preserved for vendor-specific context
- `baggage`: Parsed into span attributes

If no traceparent is provided, the proxy generates a new trace ID.

## OTLP Ingestion

In addition to LLM proxying, the worker exposes a `/v1/traces` endpoint for direct OpenTelemetry trace ingestion. This allows external services to send traces that appear alongside LLM requests in the dashboard.

## Bindings

| Binding         | Type         | Purpose                                     |
| --------------- | ------------ | ------------------------------------------- |
| `REQUEST_QUEUE` | Queue        | Sends delivery references to Proxy Consumer |
| `STORAGE`       | R2 Bucket    | Stores pending delivery envelopes           |
| `API_KEYS`      | KV Namespace | Reads organization subscription snapshots   |

Secrets and variables:

- `BODY_ENCRYPTION_ROOT_KEY` - root key for encrypted body objects
- `BODY_ENCRYPTION_KEY_ID` - write key id recorded in encrypted envelopes

## Caching

Billing status KV reads use a two-layer cache (module-scope Map + Cache API) to avoid per-request KV billing. Convex API key grants are cached for 30 seconds in the module-scope Map only. See [Proxy KV Caching](../../docs/adr/0006-proxy-kv-caching.md) for the full cost analysis, architecture, and revocation window.

## Key Files

- [HTTP handler and capture lifecycle](../../apps/proxy/src/index.ts)
- [API key authorization and subscription checks](../../apps/proxy/src/auth.ts)
- [Usage checks](../../apps/proxy/src/usage.ts)
- [Subscription and grant caches](../../apps/proxy/src/cache.ts)
- [Response capture and release](../../apps/proxy/src/streaming/capture.ts)
- [Server-sent event parsing](../../apps/proxy/src/streaming/sse.ts)
- [Transaction construction and persistence](../../apps/proxy/src/transaction.ts)
- [Envelope storage and queue publication](../../apps/proxy/src/delivery.ts)
- [Recovery of unpublished references](../../apps/proxy/src/delivery-sweep.ts)
- [Provider routing](../../packages/llm-providers/src/routing.ts)
