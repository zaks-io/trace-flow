# Trace Flow

[![CI](https://github.com/zaks-io/trace-flow/actions/workflows/ci.yml/badge.svg)](https://github.com/zaks-io/trace-flow/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](./LICENSE)
[![CLI Release](https://img.shields.io/github/v/release/zaks-io/trace-flow?label=CLI%20release)](https://github.com/zaks-io/trace-flow/releases)

Trace Flow helps developers investigate model API calls and coding-agent sessions. Find a request
that failed after streaming began, see how much of a prompt came from cache, or track how tool
failures and estimated costs change as a conversation grows.

A **Cloudflare Worker** sits between your SDK and the model provider. A separate **Rust collector**
reads coding-agent history on your machine and uploads usage and tool activity. You can use either
path independently and query both through the dashboard or the read-only MCP server.

[Product overview](https://trace-flow.dev/#product) · [Documentation](https://trace-flow.dev/docs) · [Architecture map](https://specs.trace-flow.dev) · [Security](./SECURITY.md) · [Contributing](./CONTRIBUTING.md)

Trace Flow began as internal tooling at Zaks.io. The hosted service is in **private alpha**.
See the [remaining production checks](./docs/guides/agent-conversation-analytics/ROADMAP.md)
for coding-agent analytics.

## Reproduce a failure after HTTP 200

The [first test](./apps/proxy/src/__tests__/stream-outcome.test.ts) simulates an Anthropic
Messages stream. The provider returns HTTP 200, reports 120 input tokens, then sends an
`overloaded_error`. Trace Flow marks the transaction as failed while preserving the HTTP
status, model and token count. Counting HTTP errors alone would miss it.

Run the tests from the root of a Git clone with **Node.js 24** and the **Bun** version
pinned in `package.json`.
They use the local Workers runtime and synthetic data. No API keys, Docker or live model calls
are required.

```bash
bun install --frozen-lockfile
bun run --filter @trace-flow/proxy test stream-outcome.test.ts --reporter=verbose
```

Follow the event from the [Anthropic parser](./packages/llm-providers/src/providers/anthropic.ts)
through [stream completion checks](./packages/llm-providers/src/providers/stream-failure.ts) to
[the recorded transaction](./apps/proxy/src/transaction.ts). The
[span builder](./apps/proxy-consumer/src/spans.ts) uses the transaction error to set the
OpenTelemetry span status. The suite also covers missing terminal events and client cancellation.

## Architecture

The two ingestion paths share an analytics store. Convex manages organizations, access and
billing. The [Next.js dashboard](./apps/web/) reads analytics through the Pipes API and fetches
stored bodies separately.

```mermaid
flowchart TD
  SDK["SDK or OTLP exporter"] --> Proxy["Proxy Worker"]
  Proxy -->|R2 and queue| Consumer["Proxy Consumer"]
  Consumer --> Batcher["TraceBatcher"]
  Batcher -->|Spans| Tinybird["Tinybird"]
  Collector["Desktop or CLI"] --> Ingest["Agent Ingest"]
  Ingest -->|RPC| Agent["Agent Consumer"]
  Agent -->|R2 and queue| Writer["Fact writer"]
  Writer -->|Versioned facts| Tinybird
```

### When is a captured request durable?

The [proxy](./apps/proxy/src/index.ts) buffers up to 10 MiB of request data before forwarding
and runs the recording decision alongside the provider call. For a recorded response, the
[stream transform](./apps/proxy/src/streaming/capture.ts) holds back the last byte and end of
stream until R2 accepts the trace metadata and optional encrypted bodies. This adds storage
latency at completion. A failed write breaks the stream, even if the client received earlier bytes.

The queue carries a reference to the stored data. If publication fails, a scheduled sweep can
publish it again. The [consumer](./apps/proxy-consumer/src/index.ts) copies any encrypted body,
stages spans in a SQLite-backed Durable Object and removes the envelope before acknowledging
the message. The Durable Object batches writes to Tinybird.

[Streaming sequence](https://specs.trace-flow.dev/view/llmRequestCapture/) · [Final byte test](./apps/proxy/src/__tests__/streaming/capture.test.ts) · [Consumer retry tests](./apps/proxy-consumer/src/__tests__/index.integration.test.ts) · [Recovery guarantees and limits](./docs/guides/trace-delivery-recovery.md)

### Why run storage and quota checks in parallel?

For OpenTelemetry spans sent to `POST /v1/traces`, the [OTLP handler](./apps/proxy/src/otlp/index.ts)
starts a provisional R2 write while it checks quota. The response can finish once both operations
succeed. The tradeoff is [extra recovery logic](./apps/proxy/src/otlp/__tests__/provisional-sweep.integration.test.ts)
to keep the sweep from publishing an export that exceeded quota.

In [two 48-hour production windows](./docs/guides/proxy-latency-report-2026-12-11.md), the
estimated p95 time from handler entry through storage and quota checks fell from **866 ms to
433 ms** for accepted exports. The same release added an authorization cache, so the comparison
includes both changes. It measures trace ingestion and excludes model inference.

### How many tokens belong to one agent turn?

Claude Code can write several records for one assistant message. Summing their usage would
overcount tokens. The [Rust parser](./packages/collector-parser/src/claude_usage.rs) groups records
by message ID and keeps the latest usage snapshot in the original turn order. One test repeats
a record eight times and checks that it contributes once.

With stable Rust, run the accounting tests and the collector's redaction checks from the repository root.

```bash
cargo test --locked -p collector-parser claude_usage
cargo test --locked -p collector-parser --test redaction_canary
```

The [Rust collector](./packages/collector-parser/tests/redaction_canary.rs) and
[TypeScript ingest Worker](./apps/agent-ingest/src/__tests__/redaction.test.ts) check their
redaction rules against the same synthetic examples. See the [upload envelope](./packages/collector-contracts/src/envelope.rs)
and [individual fields](./packages/collector-contracts/src/facts.rs).

## Connect a data source

### Model API requests

Keep your provider key, point your SDK at a [gateway route](https://trace-flow.dev/docs/sdk-reference)
and add your organization's `X-Trace-Flow-Api-Key` header. For example, the gateway forwards
`POST /anthropic/v1/messages` to `https://api.anthropic.com/v1/messages`. The proxy keeps
Trace Flow credentials and W3C trace context out of the upstream request.

The gateway supports Anthropic, OpenAI, Google, Meta, OpenRouter, Groq and TypeSafe. The
consumer estimates cost from [model pricing](./packages/pricing/src/) and records provider-reported
cost when available. Set **`X-Trace-Flow-Omit-Body: true`** to keep metrics and trace metadata
without storing request or response bodies. Otherwise the proxy applies best-effort redaction
to the stored copy and encrypts it with a per-organization key.

[Quick start](https://trace-flow.dev/docs/quick-start) · [OpenTelemetry](https://trace-flow.dev/docs/opentelemetry) · [CLIProxyAPI exports](./docs/guides/imported-executions.md)

### Coding-agent sessions

The [CLI](./apps/cli/README.md) and [desktop app](./apps/desktop/README.md) share a
[Rust sync engine](./packages/collector-embedder/). They support Claude Code, Codex CLI,
Antigravity and Muse Code, plus Cursor on macOS. Desktop runs on macOS arm64 and Windows x64.
The CLI runs on macOS and Linux and supports headless login and systemd.

The collector uses a separate Collector Credential. Source transcripts stay on the machine.
Message records contain identifiers, repository metadata, roles, models and usage counts. Tool
activity can include repository-relative paths, redacted command excerpts up to 1 KiB and redacted
error excerpts up to 4 KiB. **Redaction is best effort.** Review the [collector guide](https://trace-flow.dev/docs/collector)
before connecting a source.

### Explore the results

- The [dashboard](https://trace-flow.dev) shows traces, usage, costs and agent sessions. Configure
  email or [webhook alerts](./docs/guides/cost-alert-webhooks.md) for unusual spend.
- The [MCP server](https://trace-flow.dev/docs/mcp) at `https://mcp.trace-flow.dev/mcp` accepts
  OAuth or API keys with MCP read access. Tools can query analytics and trace metadata. They
  cannot retrieve request or response bodies.
- [Trace Flow Analyst](./docs/adr/0022-trace-flow-analyst-convex-runtime.md) uses the same
  [tool implementations](./packages/mcp-core/) from a private dashboard conversation on Pro.

## Data retention and security

The dashboard uses separate Workers for [analytics queries](./apps/pipes-api/) and
[body reads](./apps/api/). Convex authorizes both. Only the body reader needs decryption keys
on the read path. See the [threat model](./specs/security/threat-model.md) and
[security diagrams](https://specs.trace-flow.dev/view/securityBoundaries/).

| Data                       | Stored for                      | Visible on Hobby | Visible on Pro |
| -------------------------- | ------------------------------- | ---------------- | -------------- |
| Individual model traces    | 7 days on Hobby, 30 days on Pro | 7 days           | 30 days        |
| Hourly model usage totals  | 90 days                         | 7 days           | 30 days        |
| Daily model usage totals   | 2 years                         | 7 days           | 30 days        |
| Monthly model usage totals | 5 years                         | 7 days           | 30 days        |
| Coding-agent analytics     | 1 year                          | 7 days           | 1 year         |
| Personal year recap        | 1 year                          | Full year        | Full year      |

## Development

Start with the [system overview](./specs/architecture/overview.md), [repository map](./docs/agents/repo-navigation.md)
or [architecture decisions](./docs/adr/). The [interactive map](./docs/architecture/README.md)
links components to source, data stores, failure paths and deployment environments.

| Task                                                              | From the repository root after installing dependencies |
| ----------------------------------------------------------------- | ------------------------------------------------------ |
| Browse the architecture map locally                               | `bun run dev:architecture`                             |
| Run a package's tests                                             | `bun run --filter @trace-flow/llm-providers test`      |
| Check scripts, imports, formatting, lint, types, tests and builds | `bun run ci:check`                                     |
| Test Rust clients and libraries                                   | `cargo test --workspace --locked`                      |
| Check Tinybird schemas and fixtures with Tinybird Local           | `bun run test:tinybird`                                |

For web development, follow [SETUP.md](./SETUP.md) to configure `apps/web/.env.local`, then
run `bun run dev:web` against the deployed development services. The
[self-contained stack](./docs/agents/local-environment.md) has separate prerequisites and mock sign-in.

Forks need their own resources, secrets and deployment configuration. Collector binaries default to
production. Set `TRACE_FLOW_INGEST_URL`, `TRACE_FLOW_CONVEX_SITE_URL` and, for desktop,
`TRACE_FLOW_WEB_URL` to [development endpoints](./CONTEXT.md#environments) before testing.

[CI](./.github/workflows/ci.yml) checks pull requests. The owner dispatches
[previews](./.github/workflows/preview.yml) manually. Merges to `main` trigger
[production deployment](./.github/workflows/deploy.yml). Download the
[CLI releases](https://github.com/zaks-io/trace-flow/releases) or the desktop installer for
[macOS](https://downloads.zaks.sh/trace-flow/desktop/latest/trace-flow-desktop.dmg) or
[Windows](https://downloads.zaks.sh/trace-flow/desktop/latest/trace-flow-desktop-setup.exe).

## Contributing and license

Use synthetic fixtures in issues and pull requests. Report suspected vulnerabilities privately
through [SECURITY.md](./SECURITY.md). See [Contributing](./CONTRIBUTING.md) and the
[Code of Conduct](./CODE_OF_CONDUCT.md).

Original code and documentation are licensed under [Apache 2.0](./LICENSE).
See [NOTICE](./NOTICE) and [third-party notices](./THIRD_PARTY_NOTICES.md) for attribution.
Third-party components retain their own licenses. The license does not grant trademark rights.
