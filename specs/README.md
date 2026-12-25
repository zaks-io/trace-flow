# Trace Flow Specs

Architectural decisions, technology choices, and contextual information for Trace Flow's model API
and coding-agent observability tooling.

The [architecture map](https://specs.trace-flow.dev/view/specIndex/) maps every spec here to the
components it describes and, where available, the diagrams that show them. Its
[decision records view](https://specs.trace-flow.dev/view/decisionRecords/) does the same for ADRs.

## Quick Reference

**What is Trace Flow?** One team's tooling, in private alpha, for proxied model API requests and
locally collected coding-agent sessions. It stores model calls as OpenTelemetry spans and agent
activity as redacted typed facts, then exposes both through the dashboard and MCP.

**Core Stack:**

- **Runtime**: Cloudflare Workers (edge deployment)
- **Storage**: R2 (Body Objects), Tinybird/ClickHouse (traces and agent facts), Convex (control plane)
- **Queue**: Cloudflare Queues (async processing)
- **Frontend**: Next.js + React + Shadcn + Tailwind
- **Auth**: Auth0 + Convex JWT tokens

**Data Flow:**

```
Client → Proxy Worker → LLM Provider
              ↓
         R2 + Queue
              ↓
   Proxy Consumer Worker
              ↓
      Tinybird otel_*
              ↓
    Web Dashboard ← Pipes API (queries) + Raw API (bodies)

Collector CLI/Desktop → Agent Ingest Worker → Agent Consumer (RPC)
                                                   ↓
                                           R2 + Agent Queue
                                                   ↓
                                          Agent Consumer (queue)
                                                   ↓
                                           Tinybird agent_*
                                                   ↓
                                              /app/agents

MCP → Convex for scoped tokens → Tinybird Pipes
```

## Documentation

### Architecture

High-level system design and data models.

- [Architecture map](../docs/architecture/README.md) - LikeC4 diagrams of containers, data stores, calls, scenarios and environments; CI checks app, package and table coverage and source links
- [Overview](architecture/overview.md) - System architecture and data flow
- [Workers](architecture/workers.md) - Worker responsibilities and boundaries
- [Data Model](architecture/data-model.md) - Tinybird + Convex schema decisions

### Decisions

Why we chose specific technologies and patterns.

- [Cloudflare Workers](../docs/adr/0001-cloudflare-workers.md) - Edge-first serverless platform
- [Tinybird Analytics](../docs/adr/0009-tinybird-analytics.md) - Managed ClickHouse for traces
- [Queue-Based Processing](../docs/adr/0007-queue-based-processing.md) - Decoupling proxy from observability
- [R2 Body Storage](../docs/adr/0008-r2-body-storage.md) - Separate storage for request/response bodies
- [OpenTelemetry Conventions](../docs/adr/0005-otel-semantic-conventions.md) - GenAI semantic conventions
- [JWT Tinybird Auth](../docs/adr/0002-jwt-tinybird-auth.md) - Original direct-query design
- [Read-side secret boundaries](../docs/adr/0020-read-side-secret-boundaries.md) explains the split between analytics and body reads
- [Next.js + OpenNext Frontend](../docs/adr/0004-nextjs-opennext-frontend.md) - Next.js on Cloudflare Workers
- [Proxy KV Caching](../docs/adr/0006-proxy-kv-caching.md) - Two-layer cache for KV/DO cost control

### Components

What each part of the system does.

- [Proxy](components/proxy.md) - Streaming LLM proxy worker
- [Proxy Consumer](components/consumer.md) - LLM trace queue consumer and trace builder
- [Agent Ingest](components/agent-ingest.md) - Collector credential auth, validation, session claims and submission to Agent Consumer
- [Agent Consumer](components/agent-consumer.md) - Agent fact pricing, dedupe, and Tinybird writes
- [API](components/api.md) - Body retrieval service
- [Web](components/web.md) - Dashboard frontend
- [Convex](components/convex.md) - Backend services

Pipes API and MCP are implemented services without standalone files in `specs/components/`. Their
current boundaries are defined in [threat-model.md](security/threat-model.md),
[CONTEXT.md](../CONTEXT.md), [AGENTS.md](../AGENTS.md), and the source entrypoints under `apps/`.

### Security

Canonical threat model and encryption/credential boundaries.

- [Security Threat Profile](security/threat-model.md) - Protected assets, adversaries, trust boundaries tied to LikeC4 views, non-goals, and automated guardrails
- [Encryption at Rest](security/encryption-at-rest.md) - AES-256-GCM / HKDF-SHA-256 body, agent-delivery, and Convex field encryption
- [API Key Sanitization (historical)](security/api-key-sanitization.md) - Pre-SHA-256 cutover design; superseded by [analytics-credentials.md](../docs/guides/analytics-credentials.md) and the threat profile

### Features

Planned and implemented feature specs.

- [Invite System](features/invite-system.md) - Admin invites and public waitlist
- [Stripe Billing](features/stripe-billing.md) - Subscriptions, payments, and usage billing
- [LLM Usage Reporting](features/llm-usage-reporting.md) - Usage and cost analytics
- [Signup & Onboarding](features/signup-onboarding.md) - User registration flow
- [Agent Analytics Query Engine](features/agent-analytics-query-engine.md) - Generic statistical queries over agent facts
- [Local Agent Monitoring](features/local-agent-monitoring.md) - Near-realtime supervision of concurrent local agents
- [Multi-Org RBAC](features/multi-org-rbac.md) - Organizations, roles, and access control

### Integrations

How we connect to external services.

- [LLM Providers](integrations/providers.md) - OpenAI, Anthropic, Google, etc.
- [Tinybird](integrations/tinybird.md) - Datasources, pipes, and queries
- [Auth0](integrations/auth0.md) - Authentication flow

## Related Documentation

- [README.md](../README.md) - Project overview and quick start
- [CLAUDE.md](../CLAUDE.md) - Development commands and patterns
- [SETUP.md](../SETUP.md) - Cloudflare resources setup
- [agents.md](../apps/web/public/agents.md) - Integration guide for AI agents
- [Collector guide](../apps/web/public/docs/collector.md) - Desktop/CLI sources, privacy, and status
