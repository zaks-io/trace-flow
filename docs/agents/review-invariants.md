# Trace Flow Review Invariants

Repo-specific review rules for `ziw-code-review` (the org skill's bug taxonomy is
generic; these are the traps that have actually bitten this codebase). Load this alongside
the skill's checklist and the canonical [security threat profile](../../specs/security/threat-model.md)
when reviewing Trace Flow diffs or PRs.

## CF Workers stream handling

- **Persist the encrypted `trace-deliveries/` envelope before terminal response EOF.**
  The response-capture `TransformStream` withholds the final byte until R2 persistence
  succeeds. Release the capture only after that write; fail the stream if persistence
  fails. Queue publication and recovery can run in `c.executionCtx.waitUntil()`;
  deferring durability without holding the final byte and EOF is unsafe. See
  `apps/proxy/src/index.ts`, `apps/proxy/src/streaming/capture.ts`, and the release-gate
  regression in `apps/proxy/src/__tests__/streaming/capture.test.ts`.

## Queue consumer

- **Consumer must call `message.ack()` after processing.** A missing `ack()` causes
  redelivery loops. Flag any batch handler path that returns without acking processed
  messages.

## Tinybird / ClickHouse schema

- `LowCardinality(String)` for enums / low-cardinality strings (< 10k unique).
- Avoid `Nullable` — it adds a UInt8 column and degrades performance.
- Sorting-key order matters 10–100x; highest-cardinality filter columns first.
- Every datasource has a `_quarantine` table; rows that don't match schema land there.
- Use `FORWARD_QUERY` for zero-downtime migrations; validate with `tb build`.
- Flag schema changes that add `Nullable`, reorder sorting keys without justification, or
  skip `_quarantine`/migration considerations.

## Convex auth boundary

- Convex is the sole holder of `TINYBIRD_ADMIN_TOKEN`. The browser receives a 5-minute HS256
  Pipe Access Grant (never a Tinybird JWT), which `apps/pipes-api` exchanges with Convex for
  a 60-second HS256 Tinybird JWT stamped with `fixed_params` (`api_keys`, `org_id`, and
  `retention_days`). 403 triggers grant refresh. Flag any path that exposes the admin token,
  issues Tinybird JWTs directly to browsers, or signs tokens client-side.
- Public read-side Workers are split by secret boundary: `apps/pipes-api` may forward Pipe
  Tokens to Tinybird but must not bind R2/KV body credentials or `TINYBIRD_ADMIN_TOKEN`;
  `apps/api` may read/decrypt Body Objects but must not contain Tinybird Pipe forwarding.
  `bun run imports:check` enforces the import side of this split, that no Worker loads
  Convex code, and that Web imports Convex only through `_generated/*` and `apiKeyPermissions.ts`
  (`.dependency-cruiser.runtime.js`); bindings still need review.
- Dev only: `bunx convex dev --once`. Never `convex deploy` or mutate Convex env vars
  (`convex deploy` is hook-blocked).

## Secret-redaction boundary

- Secrets, tokens, credentials, customer payloads, and signed URLs must be redacted before
  they enter model context, logs, the tracker, or PR bodies. Flag any new code path that
  logs or forwards raw request/response bodies without redaction.

## Required bindings

- Worker bindings stay **required**, not defensively optional. Misconfigs should fail loud
  at startup, not degrade silently. Flag new optional/guarded bindings that hide
  misconfiguration.

## R2 body keys

- Single object per request holds both request and response. `buildTierBodyKey` picks the key:
  `bodies/${requestId}` never expires (Unlimited), and `bodies-30d/${requestId}` expires after
  30 days (Hobby and Pro). Encryption always binds to `bodies/${requestId}`. Flag divergence from
  these key shapes.

## Error handling

- Log errors before returning HTTP error responses — never return errors silently.

## Trace propagation

- Cloudflare Queues carry no HTTP headers; queue tracing travels in `sentry_trace_context`.
- Match `enableRpcTracePropagation` on both the calling Worker and Durable Object RPC endpoint,
  or DO methods receive a stray trailing argument.
- Set `tracePropagationTargets` (`TRACE_FLOW_PROPAGATION_TARGETS`) so automatic trace headers
  never leak to providers, Tinybird, or Convex; authenticated Convex endpoints we own receive
  explicit minimal context with receiver continuation and never customer baggage.

## Architecture map

- A change to an app, binding, store, table, cross-service call, route behavior, schedule, user
  flow, ADR or spec updates `docs/architecture` in the same PR, and the PR description names the
  views it updated or says none are affected
  ([CONTRIBUTING](../../CONTRIBUTING.md#keep-the-architecture-map-current)). The map's tests catch
  structural drift only. Flag scenario steps, status codes, retries, limits and schedules the diff
  makes wrong, and diffs that change behavior a view shows without touching the map.

## CodeRabbit escalation rubric

CodeRabbit is on-demand only (auto + incremental disabled in `.coderabbit.yaml`). Default to
SKIP after a clean local review. Escalate (CLI `coderabbit review --agent` or
`@coderabbitai review` PR comment) only for genuinely high-risk changes:

- auth, secrets, or credential handling
- destructive data paths
- Tinybird or Convex schema changes
- queue concurrency / ack behavior
- proxy streaming or capture (final-byte release / R2 durability)
- public contracts (`@trace-flow/types`)
- broad refactors, or unresolved local-review uncertainty
