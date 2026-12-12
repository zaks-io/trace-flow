# Trace Flow

Model API and coding-agent observability on Cloudflare Workers.

## Commands

Run from the repo root. Standard `lint`, `type-check`, `test`, and `prettier` scripts live in
`package.json`; bindings and env values belong in each app's `wrangler.toml` or `wrangler.jsonc`.

| Task                                | Command                                    |
| ----------------------------------- | ------------------------------------------ |
| Start Web against dev               | `bun run dev:web`                          |
| Approved stack with mock login      | `scripts/dev/local-stack.sh up`            |
| Run a script in one package         | `bun run --filter <package-name> <script>` |
| Full local CI gate                  | `bun run ci:check`                         |
| Deploy development Workers (no ask) | `bun run deploy:dev`                       |

## Environment and delivery

- Use the dev environment for everyday development. Only Web runs locally; the `*-dev`
  Workers, Convex dev, and Tinybird dev are in the cloud. Explicit self-contained runs
  use `scripts/dev/local-stack.sh`, the disposable stack with mock sign-in; it starts
  local Docker Convex, Tinybird, and Workers, so get approval before starting it and do
  not use it for everyday development.
- Collectors embed production defaults. Set `TRACE_FLOW_INGEST_URL` and
  `TRACE_FLOW_CONVEX_SITE_URL` (plus `TRACE_FLOW_WEB_URL` for desktop) to dev endpoints
  before CLI or desktop testing. See [SETUP.md](SETUP.md) and
  [endpoint reference](CONTEXT.md#concrete-endpoints-canonical--stop-rediscovering-these).
- Dev deploys (`bun run deploy:dev`, `bunx convex dev --once` from repo root) are allowed
  without asking. Never deploy production manually (`convex deploy`,
  `wrangler deploy --env production`, or `apps/web`'s `deploy:prod` / unflagged
  `opennextjs-cloudflare deploy`): production changes require explicit approval, GitHub
  Actions deploys on merge to `main`, and the repository owner manually dispatches PR
  previews.
- Agent Conversation Analytics is not production-ready until its
  [roadmap gates](docs/guides/agent-conversation-analytics/ROADMAP.md) are complete.
  The Collector derives typed facts from transcript files on each user's machine and uploads
  those facts; Trace Flow does not store source transcript JSONL.

## Rules that prevent regressions

- **Response durability and consumer handoff:** Captured responses must withhold terminal
  EOF until the encrypted `trace-deliveries/` envelope persists in R2, so storage failures
  fail the stream instead of silently dropping traces. Use `waitUntil()` for queue
  publication and recovery, never to defer that durability gate. Consumers copy bodies to
  `bodies/${requestId}`, durably stage spans, and finish envelope handoff before
  `message.ack()` so crashes retry cleanly.
- **Secret boundaries:** Keep Collector Credentials separate from Proxy API keys.
  `apps/pipes-api` must never bind body credentials or `TINYBIRD_ADMIN_TOKEN`; `apps/api`
  must not forward Tinybird Pipes; never expose admin tokens to the frontend.
  `bun run imports:check` enforces the code-import side of this split, while Wrangler
  bindings still need manual review.
- **Trace propagation:** Cloudflare Queues carry no HTTP headers, so queue tracing travels
  in `sentry_trace_context`. Match `enableRpcTracePropagation` on both the calling Worker
  and Durable Object RPC endpoint, or DO methods receive a stray trailing argument. Set
  `tracePropagationTargets` (`TRACE_FLOW_PROPAGATION_TARGETS`) so automatic trace headers
  never leak to providers, Tinybird, or Convex; authenticated Convex endpoints we own
  receive explicit minimal context with receiver continuation and never customer baggage.
- **Architecture map (CI-enforced):** Changes to apps, packages, routes, bindings, stores,
  tables, cross-service calls, flows, ADRs, or specs must update `docs/architecture` in
  the same PR ([update guide](docs/architecture/README.md#update-it)), and the PR
  description must name the updated views or state none are affected.

## Read when relevant

- Finding code: [repo navigation](docs/agents/repo-navigation.md).
- Domain language and design decisions: [CONTEXT.md](CONTEXT.md) and [ADRs](docs/adr/).
- Implementation, tracker, PR, or orchestration work: read
  [workflow config](docs/agents/workflow/config.md) before using `ziw-*` skills.
- Before opening or updating a PR: run local `ziw-code-review` with
  [review invariants](docs/agents/review-invariants.md). CodeRabbit is on-demand only for
  high-risk changes under the review rubric.
- Collector or desktop work: [analytics guide](docs/guides/agent-conversation-analytics/README.md),
  [desktop guide](apps/desktop/README.md), and [desktop agent rules](apps/desktop/AGENTS.md).
- Editing agent instructions, skills, or hooks:
  [maintaining agent instructions](docs/agents/maintaining-instructions.md).
