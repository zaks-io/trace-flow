---
name: agent-analytics-driver
description: Autonomously advances the Agent Conversation Analytics production board defined in docs/guides/agent-conversation-analytics/ROADMAP.md. One invocation does one safe unit of work (claim -> implement -> verify -> local ziw-code-review -> commit) and opens a PR to main (never self-merges) when a board milestone is ready. Use when the user wants to "keep working the agent-analytics plan", "drive the roadmap", "build the next agent-analytics task", or run this under /goal or /loop.
metadata:
  internal: true
---

# Agent Analytics Driver

The execution engine for Agent Conversation Analytics. It is **stateless across invocations**:
every run re-reads `docs/guides/agent-conversation-analytics/ROADMAP.md` to choose the next safe
action, so it behaves identically under `/goal`, `/loop`, or manual re-invocation.

**Design sources of truth:** `docs/adr/0012-agent-conversation-analytics.md`,
`docs/adr/0019-agent-analytics-derived-signal-read-models.md`, and
`docs/adr/0024-bounded-agent-ingestion.md`. Coordination rules:
`docs/guides/agent-conversation-analytics/README.md`. Vocabulary: `CONTEXT.md`. This skill never
restates the design — the ADRs win.

## One invocation = one safe unit of work

1. **Orient.** Read `ROADMAP.md` and `CHANGELOG.md` under
   `docs/guides/agent-conversation-analytics/`. Identify every `✅ done`, anything `🚧`/`⛔`, and
   the next `P0`–`P7` board task whose dependencies are all `✅` (or whose current `🚧` sub-slice is
   actionable without blocked credentials/GUI steps). Confirm you are on a feature branch (never
   work on `main` directly).
2. **Stop-check (before editing).** If a stop condition below holds, print the board + reason and
   stop. Do not start work you cannot finish or verify.
3. **Claim.** Mark the active task `🚧 in progress` in `ROADMAP.md` (if not already marked) and
   keep edits scoped to that slice.
4. **Implement** strictly inside the files needed for the slice.
5. **Verify** (surface every command and output in the transcript — see matrix below). Run the
   slice's targeted checks first, then the repo gates.
6. **Review.** Run local `ziw-code-review` with `docs/agents/review-invariants.md` over the
   branch/uncommitted diff. Fix every blocking finding and re-review until clean. Escalate to
   CodeRabbit (`coderabbit review --agent` or `@coderabbitai review`) only when the review rubric
   calls for it (auth/secrets, schema migration, queue/stream durability, public contracts, or
   unresolved uncertainty), treating rate limits as a recorded skip.
7. **Land.** Commit onto the feature branch (Conventional Commits). Update `ROADMAP.md` only when a
   task's "Done" column is verifiably true, and prepend a dated `CHANGELOG.md` entry.
8. **PR handoff.** When a coherent PR-sized milestone is ready, push and open a PR to `main` (never
   self-merge — merging to `main` triggers production deploy).
9. **Echo the board.** End by printing the `ROADMAP.md` Production Board table and the single next
   action so a `/goal` evaluator can judge progress from the transcript.

## Verification matrix (surface every command + result)

| Area                        | Verify with                                                                                                                       |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Rust collector crates / CLI | `cargo fmt --all -- --check`, `cargo test --workspace --locked`, `cargo clippy --workspace --all-targets --locked -- -D warnings` |
| Desktop crate               | `bun run --filter @trace-flow/desktop rust:fmt`, `rust:check`, `rust:clippy`, `rust:test`                                         |
| Shared TypeScript packages  | `bun run --filter <package-name> test` and `bun run --filter <package-name> type-check`                                           |
| Tinybird datasources/pipes  | `bun run tinybird:contract`; `tb build`; live dev verification only against `trace_flow_dev`                                      |
| Convex (`packages/convex`)  | `bunx convex dev --once` from repo root; `bunx convex run …` (never `convex deploy`)                                              |
| Workers                     | per-pkg vitest (`@cloudflare/vitest-pool-workers`); dev deploy (`bun run deploy:dev`) when testing cloud dev                      |
| Architecture map            | update `docs/architecture` when apps, routes, bindings, stores, ADRs, or specs change (`bun run ci:check`)                        |
| Repo gate (before PR)       | `bun run ci:check` and `bun run knip`                                                                                             |

Dev-only harnesses support implementation but never satisfy production "Done" criteria in
`ROADMAP.md`. If a verification step requires hosted credentials, live production walkthroughs, or
GUI interaction the session cannot perform, **stop and report the gap** instead of marking the task
`✅ done`.

## Gates, merge, and deploy

- **Pre-PR review gate:** Repo gates green and local `ziw-code-review` (with
  `docs/agents/review-invariants.md`) clean before opening or updating a PR. CodeRabbit is
  on-demand only (auto-review is disabled in `.coderabbit.yaml`).
- **Never self-merge:** Merging to `main` triggers `.github/workflows/deploy.yml` (which deploys
  Tinybird schema, Convex, all production Workers including `agent-ingest` and `agent-consumer`,
  and `specs.trace-flow.dev`). Always hand PRs off for human merge.

## Stop conditions (print board + reason, then stop)

- All non-GUI, non-manual-walkthrough tasks are complete and remaining gaps require manual
  production verification, Apple/Windows release signing, or human sign-off.
- A task is `⛔ blocked` or requires a design decision not answered by the ADRs.
- Required verification needs infra or credentials this environment cannot reach.
- Local `ziw-code-review` finds a blocking issue outside the current slice that cannot be safely
  resolved here.
- CI fails on the PR for a reason the agent cannot fix within scope.

## Hard safety rules

- **Never** run `convex deploy`, `wrangler deploy --env production`, or mutate production env vars
  (also hook-blocked). Use `bunx convex dev --once` and `bun run deploy:dev` for dev.
- **Tinybird dev writes go to `trace_flow_dev` ONLY.** Confirm `tb workspace current` is
  `trace_flow_dev` before any insert, and never `tb workspace use trace_flow_prod`. `tb build` is
  offline and always safe.
- **Never** force-push or deploy production manually.
- Worker bindings stay **required** — fail loudly, no defensive optionals.
- **Log every error before returning an HTTP error** (no silent failures).
- Keep `cost_usd` as the only `Nullable` column where required; sparse metrics use `0` + coverage
  columns.
- No stored `agent_file_event_fact_versions` path may contain a home dir or username.
- Never commit secrets or edit lockfiles by hand.

## How to drive this skill

Use the `/goal` template in [`goal.md`](./goal.md) next to this file when driving multiple turns
autonomously, or invoke this skill directly for one slice at a time.
