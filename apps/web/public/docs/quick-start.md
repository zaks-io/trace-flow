# Quick Start

Send your first traced LLM request through the Trace Flow gateway in a few minutes.

These examples target the hosted Trace Flow service (`https://gateway.trace-flow.dev`). If you are
testing a development, preview, or self-hosted deployment, set `TRACE_FLOW_GATEWAY_URL` so your key
and test traffic stay on that deployment instead of going to production (see
[Self-hosted deployments](#self-hosted-deployments)).

Trace Flow Analyst, the in-app chat for investigating your analytics, requires an active Pro
subscription and is not available on Hobby.

To observe a local coding agent (Claude Code, Codex CLI, Cursor, Antigravity, or Muse Code),
install the separate [coding-agent collector](/docs/collector). If you want a coding agent to wire
your application's model calls through the gateway, give it [`/agents.md`](/agents.md).

## Prerequisites

- Node.js 24 or newer (`node -v`) with `npm`
- A Trace Flow account with access
- An upstream provider API key (this guide uses OpenAI; see [SDK Reference](/docs/sdk-reference)
  for Anthropic, Google, Meta, OpenRouter, Groq, and TypeSafe)

## 1) Get a Trace Flow API key

Open [Getting Started](/app?view=api) in Trace Flow. For a new organization with no traces yet,
Trace Flow generates a default API key automatically and shows the full key once.

If you already dismissed that one-time key, lost it, or want a separate key for this app, open
[API Keys](/app/api-keys) and create a new key. Full keys cannot be revealed again after creation.

Make sure the key has **Send traces** enabled (checked by default). Keys with only **MCP read
access** cannot send gateway requests and return `403`.

## 2) Create a project and install dependencies

```bash
mkdir trace-flow-quickstart && cd trace-flow-quickstart
npm init -y
npm install ai @ai-sdk/openai
```

## 3) Set your environment variables

Keep your upstream provider API key configured normally and add `TRACE_FLOW_API_KEY` alongside it.
Replace `gpt-4o-mini` with any OpenAI model available on your account.

```bash
export TRACE_FLOW_API_KEY="your-trace-flow-key"
export OPENAI_API_KEY="your-openai-key"
export OPENAI_MODEL="gpt-4o-mini"
```

If you are targeting a dev, preview, or self-hosted deployment, also export its gateway origin so
requests do not go to production:

```bash
export TRACE_FLOW_GATEWAY_URL="https://your-gateway-origin"
```

## 4) Save `first-trace.mjs` and run it

Save this complete program as `first-trace.mjs`. Using the `.mjs` extension runs as standard ES
modules in Node.js 24 even with the default `package.json` from `npm init -y`.

```javascript
import { createOpenAI } from '@ai-sdk/openai';
import { generateText } from 'ai';

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

const gatewayUrl = (
  process.env.TRACE_FLOW_GATEWAY_URL?.trim() || 'https://gateway.trace-flow.dev'
).replace(/\/+$/, '');

const openai = createOpenAI({
  baseURL: `${gatewayUrl}/openai/v1`,
  apiKey: requireEnv('OPENAI_API_KEY'),
  headers: {
    'X-Trace-Flow-Api-Key': requireEnv('TRACE_FLOW_API_KEY'),
    // Uncomment to keep token, latency, and cost metrics without storing request/response bodies:
    // 'X-Trace-Flow-Omit-Body': 'true',
  },
});

const result = await generateText({
  model: openai(requireEnv('OPENAI_MODEL')),
  prompt: 'Say hello from Trace Flow in one short sentence.',
});

console.log(result.text);
```

Run the script:

```bash
node first-trace.mjs
```

If you saved your variables in `.env.local` instead of exporting them in your shell, run:

```bash
node --env-file=.env.local first-trace.mjs
```

You should see the model's reply printed to your terminal.

## 5) Confirm your first trace in Trace Flow

A sparse first request can take up to about a minute to flush from the ingestion batcher into
[Requests](/app/requests) and [Traces](/app/traces). If [API Usage](/app?view=api) was already
open before you sent the request, a cached empty poll can add roughly another minute before the
page switches automatically from Getting Started to your usage dashboard (refreshing or checking
Requests/Traces shows it once flushed):

- [Requests](/app/requests): individual LLM requests, token usage, cost, and stored bodies
- [Traces](/app/traces): trace list and timeline view
- [API Usage](/app?view=api): usage dashboard (switches automatically from Getting Started once a
  trace is visible)

## Sensitive data and body storage

By default, when recording is enabled for your organization, Trace Flow stores encrypted request
and response bodies so you can inspect prompts and outputs in `/app/requests` and `/app/traces`.

For requests with sensitive prompts or outputs, or if you only want metrics (tokens, latency,
model metadata, status codes, and cost estimates) without storing bodies, pass the
`X-Trace-Flow-Omit-Body: true` header on those requests. Use a synthetic prompt for your initial
setup check rather than private user data.

## Troubleshooting

- **`Missing required environment variable: ...`**: export the variable in the same terminal before
  running `node first-trace.mjs`, or load your env file with
  `node --env-file=.env.local first-trace.mjs`.
- **HTTP `401` (`Missing API key`, `Invalid API key`, or `Expired API key`)**: Trace Flow rejected
  `X-Trace-Flow-Api-Key`. Confirm you copied the full key, create a fresh key at
  [API Keys](/app/api-keys) if needed, and verify `TRACE_FLOW_GATEWAY_URL` matches the deployment
  where that key was created.
- **HTTP `403` (`Insufficient API key permissions` / `This API key does not allow sending traces`)**:
  the key only has **MCP read access**. Create or update a key with **Send traces** enabled at
  [API Keys](/app/api-keys).
- **Upstream provider error (such as OpenAI `401 Incorrect API key provided`, `404` unknown model,
  or `429` quota/rate limit)**: Trace Flow accepted your gateway key and forwarded the request, and
  OpenAI rejected it. Check `OPENAI_API_KEY`, `OPENAI_MODEL`, and your provider account quota.
- **Model printed output, but no trace appears yet**: the ingestion batcher flushes sparse traffic
  on roughly a 60-second interval, and an already-open [API Usage](/app?view=api) tab can lag by
  another minute if it cached an empty poll just before the flush. Check [Requests](/app/requests)
  or [Traces](/app/traces), and to distinguish skipped recording from normal ingestion delay,
  inspect `result.response.headers?.['x-trace-flow-recording']` (and
  `result.response.headers?.['x-trace-flow-recording-reason']`): `true` means the proxy accepted
  the trace for recording, while `false` indicates recording was skipped (for example due to
  billing status or monthly quota). Also confirm `TRACE_FLOW_GATEWAY_URL` points to the same
  deployment you are viewing.

## Optional: Link requests to your app traces

Once `first-trace.mjs` succeeds, you can group multiple LLM calls into one trace and attach
filterable metadata with W3C `traceparent` and `baggage` headers.

This standalone script (`linked-trace.mjs`) uses only built-in `node:crypto` and requires no extra
packages:

```javascript
import { randomBytes } from 'node:crypto';
import { createOpenAI } from '@ai-sdk/openai';
import { generateText } from 'ai';

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

const gatewayUrl = (
  process.env.TRACE_FLOW_GATEWAY_URL?.trim() || 'https://gateway.trace-flow.dev'
).replace(/\/+$/, '');

const openai = createOpenAI({
  baseURL: `${gatewayUrl}/openai/v1`,
  apiKey: requireEnv('OPENAI_API_KEY'),
  headers: {
    'X-Trace-Flow-Api-Key': requireEnv('TRACE_FLOW_API_KEY'),
  },
});

const traceId = randomBytes(16).toString('hex');
const parentSpanId = randomBytes(8).toString('hex');

const result = await generateText({
  model: openai(requireEnv('OPENAI_MODEL')),
  prompt: 'Plan a short afternoon walk in Portland.',
  headers: {
    traceparent: `00-${traceId}-${parentSpanId}-01`,
    baggage: 'operation=chat,user_id=user_123',
  },
});

console.log({ traceId, text: result.text });
```

Run it with `node linked-trace.mjs`, then filter by the baggage operation at
[`/app/traces?operation=chat`](/app/traces?operation=chat).

Already instrumenting your service with OpenTelemetry? Follow the
[OpenTelemetry guide](/docs/opentelemetry) to install `@opentelemetry/api` and
`@opentelemetry/sdk-node`, initialize a `tracer`, export application spans to `/v1/traces`, and
inject active trace context with `propagation.inject`.

## Headers

| Header                   | Format     | Purpose                                                               |
| ------------------------ | ---------- | --------------------------------------------------------------------- |
| `X-Trace-Flow-Api-Key`   | string     | Required. Your Trace Flow API key with **Send traces** enabled        |
| `X-Trace-Flow-Omit-Body` | `'true'`   | Optional. Keep metrics and trace metadata while skipping body storage |
| `traceparent`            | W3C format | Optional. Join an existing trace                                      |
| `baggage`                | W3C format | Optional. Add filterable trace metadata                               |

## What can be tracked

- Request and response bodies when recording is enabled and `X-Trace-Flow-Omit-Body` is not `'true'`
- Token usage reported by the provider, including cached or reasoning tokens where available
- Timing metrics, including time to first token for streaming responses
- Model/provider metadata and finish reason
- Errors and status codes
- Cost estimates

## Next docs

- [SDK Reference](/docs/sdk-reference) (Anthropic, Google, Meta, OpenRouter, Groq, TypeSafe, cURL)
- [OpenTelemetry](/docs/opentelemetry)
- [AI Agents](/docs/agents)
- [Coding-Agent Collector](/docs/collector)
- [MCP Server](/docs/mcp)

## Self-hosted deployments

For your own, dev, or preview deployment, set `TRACE_FLOW_GATEWAY_URL` (or replace
`https://gateway.trace-flow.dev`) with your deployment's gateway origin and use an API key created
in that deployment. Requests and captured activity go to the deployment you configure. Use
synthetic data when testing your setup.
