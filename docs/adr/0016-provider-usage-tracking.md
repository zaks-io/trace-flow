# Provider Usage Tracking

Status: accepted

Captured: 2026-05-25. Accepted and revised: 2026-12-25.

Provider Usage Tracking is a separate feature from [Agent Conversation Analytics](./0012-agent-conversation-analytics.md) and the [Trace Flow Desktop Collector](./0015-trace-flow-desktop-collector.md). It observes how much of a user's own coding subscription is left, such as the share of a weekly Codex limit already used, and shows it in Trace Flow Desktop. The history it builds also supports the longer-term question: at what usage level does pay-as-you-go beat a flat subscription.

The first proposal depended on the third-party `codexbar` tool and was not committed to a build. This revision replaces that dependency with each provider's own CLI and records what ships first.

## Why Separate

Conversation analytics answers "what did agents do and what did it cost to attribute." Provider usage answers "what does my provider say I have left." The inputs differ (transcripts vs. a provider account query), the attribution differs (Repo, Session and Pull Request vs. user-private with no project attribution), and the cadence differs (transcript-driven vs. a periodic poll). Keeping them separate means the Collector's transcript pipeline, ingest contract and Tinybird storage stay focused on transcripts.

## Decision

### Source: the provider's own signed-in CLI

The Collector asks the CLI the user already signed in to. It never reads, stores or forwards a provider token, cookie or API key, and it never calls a provider endpoint itself.

| Provider | Request                                                                         | Status                               |
| -------- | ------------------------------------------------------------------------------- | ------------------------------------ |
| Codex    | `account/read` and `account/rateLimits/read` over `codex app-server`            | Ships first                          |
| Claude   | `get_usage` control request to Claude Code, falling back to its `/usage` report | Next, behind a day-long polling test |

Neither request spends a model turn. If a CLI is missing, signed out or using an API key, the menu says so. A limit the provider does not report is shown as not reported, never as 0% used or 100% left. An unexpected response is an error that keeps the last reading and its time.

Rejected sources:

- **Provider OAuth tokens read from the OS keychain.** Anthropic does not permit developers to [collect, store or intermediate](https://code.claude.com/docs/en/legal-and-compliance) Claude.ai credentials, and Trace Flow should not hold a secret it does not need.
- **`codexbar`.** It adds an external dependency and tries browser cookies first for Claude and Codex.
- **Codex session logs.** They carry `rate_limits` but no account identity, so a reading cannot be attributed safely when a gateway pools accounts.
- **CLIProxyAPI as a requirement.** It may become an optional source later. The readers, storage and menu do not depend on it, and first-run setup never mentions it.

### Scope

The first version reads one account per provider on each machine: the account that provider's CLI is signed in to. For Codex that means the user's `CODEX_HOME`. An app opened from Finder does not inherit that variable, so it uses the last Codex folder the sync engine learned that still exists. A user's readings from several machines are combined by account. Readings are private to the user inside the Organization and are never mixed into Repo, Project, Agent Session or Pull Request attribution.

### Consent and cadence

Tracking is off until the user turns it on in the Trace Flow Desktop window. The tray menu shows limits only while it is on. That choice is stored apart from the transcript sync settings, and the poll loop is independent of the sync loop. It reads once when enabled, every 5 minutes after that, and on request. After a new sign-in it first waits five seconds: Workers KV remembers for about a minute that a credential was missing, so a request that arrives before the credential does would keep failing. Turning it off, pausing or signing in again drops a read or save in progress. Pause remains a full local-work pause, so tracking does not run while the Collector is paused. Each read is bounded by a timeout and cannot block the app.

### Permission

Writing and reading Provider Quota needs the `provider_quota` scope on the Collector Credential. The user approves it on the sign-in consent page. Credentials minted without it, including every credential that predates scopes, can still upload transcript facts but cannot touch quota. Agent Ingest checks the scope from Workers KV and Convex checks it again from its own record.

### Transport and storage

`POST /v1/provider-quota` on Agent Ingest accepts this machine's readings and returns the user's current accounts, at most the 32 read last, so one request both saves and refreshes. An empty report only refreshes. The answer can name providers an older Collector does not know, because another of the user's machines may run a newer one, so a Collector leaves those accounts out. Readings are small, idempotent and replaced within minutes, so they skip the queue, R2 and Tinybird and go straight to Convex:

- `providerQuotas` holds the latest reading per user and account.
- `providerQuotaSamples` holds history. A sample is written only when the whole-number percentage or the reset time changes.

Convex stamps the observation time, so a wrong clock on one machine cannot hide readings from another. Codex reports reset times that move by a few seconds within one window, so a reset within two minutes of the stored one counts as the same reset. Samples and accounts not seen for 370 days are pruned, and Organization deletion removes both tables.

## Privacy

Accounts are grouped by a SHA-256 hash of the provider and the provider's own account ID, computed on the user's machine. The only label uploaded is a redacted hint such as `u***@example.com`, and Agent Ingest rejects a report whose hint is not redacted. Raw provider emails, account IDs, cookies and tokens never leave the machine.

## Build order

1. Codex, from the CLI through to the desktop menu.
2. Claude through a direct sign-in.
3. A tray-style popover, alerts and web history.
4. CLIProxyAPI as an optional source, if it is still wanted.

## Open Questions

- Whether Claude's usage endpoint tolerates a 5-minute poll. [Users report 429s](https://github.com/anthropics/claude-code/issues/31637), so Claude ships only after a day-long test.
- Whether provider percentages are granular enough to support the pay-as-you-go crossover, or only a coarse trend.

## Consequences

Trace Flow gains a second, smaller ingest path and its first Collector Credential scope. The readers depend on provider CLI interfaces that can change: `codex app-server` generates a versioned schema, while Claude's `get_usage` is undocumented. Existing users must sign in again once to approve the new scope. The CLI shares the desktop's credential store and never asks for the scope, so `trace-flow login` replaces a credential that has it with one that does not, and the menu asks again.
