# Trace Flow

**Keep a history of your AI work. See what it costs.**

[![CI](https://github.com/zaks-io/trace-flow/actions/workflows/ci.yml/badge.svg)](https://github.com/zaks-io/trace-flow/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](./LICENSE)
[![CLI Release](https://img.shields.io/github/v/release/zaks-io/trace-flow?label=CLI%20release)](https://github.com/zaks-io/trace-flow/releases)

[Docs](https://trace-flow.dev/docs) · [Architecture Map](https://specs.trace-flow.dev) · [Releases](https://github.com/zaks-io/trace-flow/releases) · [Contributing](./CONTRIBUTING.md) · [Code of Conduct](./CODE_OF_CONDUCT.md) · [Security](./SECURITY.md)

Trace Flow is a model API and coding-agent observability platform built on Cloudflare Workers, Convex, Tinybird, and Rust. Route your existing SDKs through the edge gateway to track model API traffic, or run the local desktop or CLI collector to analyze coding-agent sessions without uploading raw transcripts. Investigate spend, context growth, latency, and tool failures in the web dashboard, through the MCP server, or with Trace Flow Analyst on Pro.

> **Project status:** Trace Flow grew out of Zaks.io's internal tooling and is available in private alpha. The source is published under [Apache-2.0](./LICENSE). Expect evolving features and setup work; there is no support SLA.

## Contents

- [What Trace Flow observes](#what-trace-flow-observes)
  - [Model API requests](#model-api-requests)
  - [Coding-agent sessions](#coding-agent-sessions)
  - [Dashboard, alerts, MCP, and Analyst](#dashboard-alerts-mcp-and-analyst)
- [Data retention and security](#data-retention-and-security)
- [Architecture](#architecture)
- [Repository structure](#repository-structure)
- [Development](#development)
- [CI, releases, and deployment](#ci-releases-and-deployment)
- [Hosted deployment](#hosted-deployment)
- [Contributing and security](#contributing-and-security)
- [License](#license)

## What Trace Flow observes

### Model API requests

Applications keep their existing provider SDK and provider API key, point the SDK base URL at the Trace Flow gateway, and add an organization-scoped Trace Flow API key header. The gateway forwards provider credentials untouched and streams the upstream response back to the caller while capturing timing, token usage, W3C trace context (`traceparent`, `tracestate`, `baggage`), and optional request and response bodies. The Proxy Consumer estimates cost from model pricing and records provider-reported cost when available (such as OpenRouter).

Implemented provider routes:

| Provider   | Base URL                                       | Proxies to                                   |
| ---------- | ---------------------------------------------- | -------------------------------------------- |
| OpenAI     | `https://gateway.trace-flow.dev/openai/v1`     | `api.openai.com/v1/*`                        |
| Anthropic  | `https://gateway.trace-flow.dev/anthropic/v1`  | `api.anthropic.com/v1/*`                     |
| Google     | `https://gateway.trace-flow.dev/google/v1beta` | `generativelanguage.googleapis.com/v1beta/*` |
| Meta       | `https://gateway.trace-flow.dev/meta/v1`       | `api.meta.ai/v1/*`                           |
| OpenRouter | `https://gateway.trace-flow.dev/openrouter/v1` | `openrouter.ai/api/v1/*`                     |
| Groq       | `https://gateway.trace-flow.dev/groq/v1`       | `api.groq.com/openai/v1/*`                   |
| TypeSafe   | `https://gateway.trace-flow.dev/typesafe/v1`   | `api.typesafe.ai/v1/*`                       |

The gateway also records TypeSafe Jev decision calls through `/typesafe/v1/systemone`, `/openrouter/v1/systemone`, and `/openrouter/alpha/decisions`.

```typescript
import { createOpenAI } from '@ai-sdk/openai';
import { generateText } from 'ai';

const openai = createOpenAI({
  baseURL: 'https://gateway.trace-flow.dev/openai/v1',
  apiKey: process.env.OPENAI_API_KEY,
  headers: {
    'X-Trace-Flow-Api-Key': process.env.TRACE_FLOW_API_KEY,
  },
});

const result = await generateText({
  model: openai(process.env.OPENAI_MODEL!),
  prompt: 'Hello, world!',
});
```

Set `X-Trace-Flow-Omit-Body: true` to record metrics and trace metadata without storing request or response bodies. When body storage is enabled, the proxy runs best-effort PII redaction on the stored copy and encrypts it before writing to R2.

The gateway also accepts OpenTelemetry traces over OTLP/HTTP at `POST https://gateway.trace-flow.dev/v1/traces`, authenticated with `X-Trace-Flow-Api-Key`. Both generic OTLP spans and metadata-only CLIProxyAPI v2 execution exports are supported.

- [Quick Start](https://trace-flow.dev/docs/quick-start)
- [SDK Reference](https://trace-flow.dev/docs/sdk-reference)
- [OpenTelemetry guide](https://trace-flow.dev/docs/opentelemetry)
- [CLIProxyAPI imported execution contract](./docs/guides/imported-executions.md)

### Coding-agent sessions

The local collector reads supported coding-agent stores on the user's machine, derives redacted typed facts, and uploads them with a Collector Credential that is separate from gateway API keys. Message facts carry IDs, roles, models, token counts, and repository metadata, never message text. Tool facts carry redacted command excerpts (up to 1 KB), redacted error excerpts (up to 4 KB), repository-relative file paths, and navigation hints. Capability snapshots and directly linked pull-request references are extracted locally. Raw transcripts are never uploaded, and Agent Ingest re-redacts free-text excerpts before enqueueing.

| Source      | Local store                                                      | Platform support                               |
| ----------- | ---------------------------------------------------------------- | ---------------------------------------------- |
| Claude Code | `~/.claude/projects`                                             | macOS and Windows desktop, macOS and Linux CLI |
| Codex CLI   | `~/.codex/sessions`                                              | macOS and Windows desktop, macOS and Linux CLI |
| Antigravity | `~/.gemini/antigravity*/brain/.../logs/transcript.jsonl`         | macOS and Windows desktop, macOS and Linux CLI |
| Muse Code   | `~/.muse/share/muse/sessions` and `~/.local/share/muse/sessions` | macOS and Windows desktop, macOS and Linux CLI |
| Cursor      | macOS global `state.vscdb` (read in place, read-only)            | macOS only                                     |

Two local clients share the same Rust `collector-embedder` crate:

- **Trace Flow Desktop** (macOS arm64 and Windows x64) runs in the system tray, stores credentials in the OS keychain, supports signed automatic updates, and gates the first upload behind an explicit **Start syncing** action.
- **Collector CLI (`trace-flow`)** publishes prebuilt macOS (Apple Silicon and Intel) and Linux (x86_64 and ARM64) binaries plus a shell installer on [GitHub Releases](https://github.com/zaks-io/trace-flow/releases). Build from source with `cargo install --git https://github.com/zaks-io/trace-flow --locked trace-flow-cli` (or `cargo install --path apps/cli --locked` from a local checkout) for unreleased changes on `main`, including Antigravity and Muse Code support. The CLI also supports headless sign-in (`trace-flow login --no-browser`) and running as a Linux systemd service, per user or host-wide (`--system`).

The **Agents** dashboard reports cost, token, and usage trends with cost projection, per-turn context size, cost as conversations deepen, tool failure rates, spend concentration, and estimated authoring costs for directly linked pull requests and merge requests. Results filter by source, model, and repository.

Agent Conversation Analytics is not production-ready until its [roadmap gates](./docs/guides/agent-conversation-analytics/ROADMAP.md) are complete.

- [Collector guide](https://trace-flow.dev/docs/collector)
- [CLI guide and Linux systemd setup](./apps/cli/README.md)
- [Desktop architecture and release notes](./apps/desktop/README.md)

### Dashboard, alerts, MCP, and Analyst

- **Web dashboard:** Covers traces and spans, requests, usage rollups and upstream-account views, per-operation usage, model pricing, API keys, alerts, billing, and coding-agent analytics.
- **Cost alerts:** Notify by email or webhook on absolute spend thresholds, projected monthly spend, expensive single requests, hourly spend spikes, and use of models outside an approved list. Webhooks configured with a secret are signed with `X-Trace-Flow-Signature` and enforce public-IP and redirect protections. See the [webhook security guide](./docs/guides/cost-alert-webhooks.md).
- **MCP server:** `https://mcp.trace-flow.dev/mcp` supports OAuth for interactive assistants and scoped API keys with **MCP read access** (`Authorization: Bearer <key>`) for headless sandboxes. It exposes 11 read-only tools covering traces, grouped trace summaries, spans, span events, usage summaries, per-operation and per-model usage, agent analytics discovery and queries, and API key listing. MCP tools never return request or response bodies and perform no write operations. See the [MCP guide](https://trace-flow.dev/docs/mcp).
- **Trace Flow Analyst:** In-app sidebar chat for asking questions about collected analytics. Requires an active Pro subscription (unavailable on Hobby). Threads stay private to their creator and can attach page objects as context. The Convex-hosted Analyst Runtime invokes shared tools from `@trace-flow/mcp-core` using the caller's permissions and subscription, while tracking its own model usage and cost.

## Data retention and security

| Data category              | Operational retention         | Query visibility window       |
| -------------------------- | ----------------------------- | ----------------------------- |
| Individual model traces    | 7 days (Hobby), 30 days (Pro) | 7 days (Hobby), 30 days (Pro) |
| Hourly model usage totals  | 90 days                       | 7 days (Hobby), 30 days (Pro) |
| Daily model usage totals   | 2 years                       | 7 days (Hobby), 30 days (Pro) |
| Monthly model usage totals | 5 years                       | 7 days (Hobby), 30 days (Pro) |
| Coding-agent analytics     | 1 year                        | 7 days (Hobby), 1 year (Pro)  |

Key security properties:

- **Encryption at rest:** Stored request and response Body Objects in R2 are encrypted with per-organization AES-256-GCM keys derived via HKDF-SHA-256 from a Worker-only root key.
- **Credential separation:** Proxy API keys (`X-Trace-Flow-Api-Key`), MCP read permissions, and hidden Collector Credentials are strictly separated. Upstream provider credentials pass through the gateway without being persisted.
- **Worker isolation:** Body decryption keys (`apps/api`) and Tinybird Pipe forwarding (`apps/pipes-api`) run in separate Workers ([ADR 0020](./docs/adr/0020-read-side-secret-boundaries.md)). Tinybird reads use short-lived, tenant-scoped JWTs minted by Convex.

See the [security threat profile](./specs/security/threat-model.md), [security boundary diagrams](https://specs.trace-flow.dev/view/securityBoundaries/), [privacy policy](https://trace-flow.dev/privacy), [security overview](https://trace-flow.dev/security), and [SECURITY.md](./SECURITY.md).

## Architecture

Explore the interactive LikeC4 architecture map at [specs.trace-flow.dev](https://specs.trace-flow.dev) for client, application, and data layers, user journeys, data schemas, security boundaries, and linked ADRs and specs. Its source and update instructions live in [docs/architecture](./docs/architecture/README.md).

Two ingress paths feed one control plane and one data plane:

- **Control plane (Convex):** Owns users and organizations (authenticated through Auth0), API keys, Collector Credentials, Stripe subscriptions, Splitch feature flags, session ownership, cost alerts, MCP OAuth and API-key authorization, scoped Tinybird Pipe Token minting, and the Analyst Runtime ([ADR 0022](./docs/adr/0022-trace-flow-analyst-convex-runtime.md)).
- **Data plane (Tinybird and R2):** Tinybird stores OpenTelemetry spans, usage rollups, and coding-agent facts and snapshots. Cloudflare R2 stores encrypted Body Objects and in-flight delivery envelopes.
- **Cloudflare Workers (8 runtime apps):** Each ingress path separates edge intake from queue consumption (Proxy and Proxy Consumer for model calls; Agent Ingest and Agent Consumer for collector uploads) so capture never blocks on Tinybird writes ([ADR 0007](./docs/adr/0007-queue-based-processing.md), [ADR 0024](./docs/adr/0024-bounded-agent-ingestion.md)). Reads split across Raw API and Pipes API ([ADR 0020](./docs/adr/0020-read-side-secret-boundaries.md)). MCP queries Tinybird directly with Convex-minted tokens and never touches bodies. Web is a Next.js app deployed to Workers via OpenNext.
- **Rust workspace:** Contains the collector CLI, Tauri desktop app, transcript parsers, and sync engine.

```mermaid
flowchart LR
  subgraph ModelPath["Model API and OTLP capture"]
    App["App SDK or OTLP exporter"] --> Proxy["Proxy Worker"]
    Proxy --> ProxyEnv["R2 Delivery Envelope"]
    ProxyEnv --> ReqQ["Request Queue"]
    ReqQ --> ProxyConsumer["Proxy Consumer"]
    ProxyConsumer --> Tinybird["Tinybird (spans, rollups, agent facts)"]
    ProxyConsumer --> BodyR2["R2 Body Objects (AES-256-GCM)"]
  end

  subgraph AgentPath["Coding-agent capture"]
    Collector["Desktop or CLI Collector"] --> AgentIngest["Agent Ingest Worker"]
    AgentIngest --> AgentConsumer["Agent Consumer (R2 staging, queue, snapshots)"]
    AgentConsumer --> Tinybird
  end

  subgraph ReadPath["Control plane and read surfaces"]
    Convex["Convex (Auth0, keys, billing, alerts, Analyst)"]
    Web["Web Dashboard (Next.js)"] --> Convex
    Web --> PipesAPI["Pipes API Worker"] --> Tinybird
    Web --> RawAPI["Raw API Worker"] --> BodyR2
    MCP["MCP Server"] --> Convex
    MCP --> Tinybird
    Convex --> Tinybird
  end
```

The proxy consumes both branches of each `ReadableStream.tee()` and withholds terminal EOF until the encrypted delivery envelope is durable in R2; a scheduled sweep republishes stale references, and failed or uncertain Tinybird writes stay available for reconciliation. Agent Ingest checks admission capacity with Agent Consumer before accepting uploads, and Agent Consumer stages encrypted deliveries and acknowledges queue messages only after durable writes succeed. See [delivery guarantees and recovery](./docs/guides/trace-delivery-recovery.md) and [repo navigation](./docs/agents/repo-navigation.md).

## Repository structure

```text
apps/                 Cloudflare Workers, Next.js Web, Collector CLI, Tauri Desktop
packages/             Shared TypeScript packages, Convex backend, Rust collector crates
datasources/          Tinybird datasource schemas
materializations/     Tinybird materialized views
pipes/                Tinybird query endpoints
copies/               Tinybird copy pipes for snapshots and baseline repair
tests/                Tinybird data-project tests
fixtures/             Synthetic sample facts, spans, and contract vectors
skills/               Public Trace Flow agent skill served by Web
docs/adr/             Architecture decision records
docs/architecture/    LikeC4 architecture map published at specs.trace-flow.dev
docs/guides/          Operational and feature guides
docs/agents/          Coding-agent workflow and navigation docs
scripts/              Local environment, CI, verification, and recovery scripts
specs/                Component and feature specifications
```

See [CONTEXT.md](./CONTEXT.md) for the canonical domain vocabulary.

## Development

### Prerequisites

- **Bun 1.3.5** (pinned by `packageManager` in `package.json`)
- **Node.js 24** (`>=24 <25`)
- **Stable Rust toolchain** for collector CLI or desktop work (Linux builds also need system headers; see [apps/cli/README.md](./apps/cli/README.md) and [apps/desktop/README.md](./apps/desktop/README.md))
- **Docker, Compose v2, and the Tinybird CLI** for the self-contained local stack and Tinybird tests

> **Self-hosting and forks:** Checked-in configuration and CI workflows contain Zaks.io resource names, domains, and deployment IDs. A fork requires its own service accounts, cloud resources, secrets, and Wrangler/CI configuration. Review `.mcp.json` before enabling its checked-in agent connection, as it points to a company service. Collector binaries embed production defaults; set `TRACE_FLOW_INGEST_URL`, `TRACE_FLOW_CONVEX_SITE_URL`, and `TRACE_FLOW_WEB_URL` before connecting to another deployment.

### Everyday web development

In the standard development setup, only Web runs locally and talks to deployed dev Workers, Convex dev, and Tinybird dev:

```bash
bun install --frozen-lockfile
cp apps/web/.env.local.example apps/web/.env.local   # fill in your dev environment values (see SETUP.md)
bun run dev:web
```

Point local CLI and desktop collector runs at the dev endpoints listed in [CONTEXT.md](./CONTEXT.md#environments).

### Self-contained local stack

`scripts/dev/local-stack.sh` runs a disposable local stack with mock sign-in, Local Workers, a Docker Convex backend, Tinybird Local, and Web using no cloud credentials. It requires at least 8 GiB of available memory.

```bash
bun install --frozen-lockfile
scripts/dev/local-stack.sh --help
scripts/dev/local-stack.sh doctor
scripts/dev/local-stack.sh up
scripts/dev/local-stack.sh login-url
scripts/dev/local-stack.sh smoke --tinybird-only
scripts/dev/local-stack.sh down
```

See [local-environment.md](./docs/agents/local-environment.md) for seeding, port overrides, private runtime state, resource tuning, and limitations.

### Verification

```bash
bun run ci:check                   # full local gate: script tests, duplicates, imports, format, lint, types, tests, build
bun run test:tinybird              # Tinybird contract checks, local build, and fixture tests
cargo fmt --all -- --check
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
```

Targeted JavaScript workspace tasks run through Turborepo:

```bash
bun run type-check
bun run test
bun run lint
bun run build
bun run dev:architecture           # browse the LikeC4 architecture map locally
```

When the self-contained local stack is running, `scripts/dev/local-stack.sh smoke` exercises the local OTLP/queue/Tinybird path (with `TRACE_FLOW_SMOKE_API_KEY`, or `--tinybird-only` without a key) and `scripts/dev/local-stack.sh verify` runs local Tinybird build/tests alongside repository type checks and tests.

## CI, releases, and deployment

- **Pull request CI (`.github/workflows/ci.yml`):** Runs formatting, unused-code (`knip`), import-boundary (`dependency-cruiser`), duplicate-code (`jscpd`), affected Turborepo lint/type-check/test/build, architecture map coverage, Tinybird Local schema and fixture tests, workflow linting, and cross-platform Rust checks (Linux, macOS, Windows).
- **Production deploys (`.github/workflows/deploy.yml`):** Automated on merge to `main`. Runs checks, deploys the Tinybird schema before consumers, deploys Convex and the Proxy Consumer, deploys the remaining Workers in dependency order (verifying live Tinybird resources between Agent Consumer and Agent Ingest), and publishes the architecture map to `specs.trace-flow.dev`. Maintainers deploy production exclusively through CI, never manually.
- **PR previews (`.github/workflows/preview.yml`):** Manually dispatched by the repository owner for reviewed pull requests.
- **Desktop and CLI releases:** `.github/workflows/desktop-release.yml` signs and notarizes macOS arm64 builds, builds Windows x64 installers, and publishes Tauri updater artifacts. `.github/workflows/cli-release.yml` builds and publishes versioned `trace-flow-cli-v*` GitHub Releases on manual dispatch.

See [SETUP.md](./SETUP.md) for Cloudflare resource ownership, secrets, and environment configuration.

## Hosted deployment

These URLs belong to Zaks.io's deployment. Publishing the source code does not grant access to it or imply availability or support. Use your own endpoints and credentials for an independent deployment.

- **Dashboard:** <https://trace-flow.dev>
- **Documentation:** <https://trace-flow.dev/docs>
- **Agent bootstrap:** <https://trace-flow.dev/agents.md>
- **LLM documentation index:** <https://trace-flow.dev/llms.txt>
- **Architecture map:** <https://specs.trace-flow.dev>
- **Gateway:** <https://gateway.trace-flow.dev>
- **MCP server:** <https://mcp.trace-flow.dev/mcp>
- **Desktop downloads:** [macOS arm64](https://downloads.zaks.sh/trace-flow/desktop/latest/trace-flow-desktop.dmg) · [Windows x64](https://downloads.zaks.sh/trace-flow/desktop/latest/trace-flow-desktop-setup.exe)
- **CLI releases:** [GitHub Releases](https://github.com/zaks-io/trace-flow/releases)

## Contributing and security

See [CONTRIBUTING.md](./CONTRIBUTING.md) for contribution guidelines, local verification expectations, and the CI-enforced architecture map rules. Participation in this repository is governed by [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md). Report suspected security vulnerabilities privately following [SECURITY.md](./SECURITY.md) (`security@trace-flow.dev`).

Never include real prompts, transcripts, credentials, or customer data in GitHub issues or pull requests; use synthetic fixtures.

## License

Original project code and documentation are licensed under the [Apache License, Version 2.0](./LICENSE). See [NOTICE](./NOTICE) and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for attribution. Third-party components retain their own licenses. The license does not grant rights to company or provider trademarks.
