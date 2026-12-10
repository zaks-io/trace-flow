# Trace Flow

Model API and coding-agent observability on Cloudflare Workers.

## Commands

Run from the repo root. Use the package's name from its `package.json` for scoped checks.

| Task                              | Command                                |
| --------------------------------- | -------------------------------------- |
| Install dependencies              | `bun install --frozen-lockfile`        |
| Start Web against dev             | `bun run dev:web`                      |
| Approved stack with mock login    | `scripts/dev/local-stack.sh up`        |
| Lint / types                      | `bun run lint` / `bun run type-check`  |
| Test all / watch                  | `bun run test` / `bun run test:watch`  |
| Test one package                  | `bun run --filter <package-name> test` |
| Check formatting for edited files | `bun run prettier --check <files>`     |
| Full local CI gate                | `bun run ci:check`                     |
| Deploy development Workers        | `bun run deploy:dev`                   |

Other scripts, bindings, and environment values belong in `package.json` and each app's
`wrangler.toml` or `wrangler.jsonc`. Read those instead of maintaining copies here.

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
- Dev deploys (`bun run deploy:dev`, `bunx convex dev --once`) are allowed without
  asking. Never deploy production manually (`convex deploy`, `wrangler deploy --env
production`, or `apps/web`'s `deploy:prod` / unflagged `opennextjs-cloudflare deploy`):
  production changes require explicit approval, GitHub Actions deploys on merge to `main`,
  and the repository owner manually dispatches PR previews.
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
- **Verification honesty:** Verify behavioral UI changes in the running app when a
  browser or runtime is available; when a live check cannot be run, state what was not
  verified rather than treating unit tests as live proof.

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

## Maintaining agent instructions

Keep shared instructions in `AGENTS.md`, directory-scoped `AGENTS.md` files (with sibling
`CLAUDE.md` importing `@AGENTS.md`), `docs/agents/`, and `.agents/skills/`. Shared
`ziw-*` skills are managed by `vercel-labs/skills` (`skills.config.yaml` and
`skills-lock.json`), which maintains `.claude/skills/` symlinks pointing into
`.agents/skills/`; do not hand-edit generated `ziw-*` copies or add ad-hoc symlinks
outside `npx skills`. Remind the user to restart their agent session after editing agent
config or hooks.

Every line in this file must earn its place: include only repo-wide commands, approval
and security boundaries, and non-obvious invariants (with why) that tooling or adjacent
code cannot convey. Put subsystem-specific rules in that directory's `AGENTS.md` or guide;
do not append session logs, code inventories, or configuration copies here.
