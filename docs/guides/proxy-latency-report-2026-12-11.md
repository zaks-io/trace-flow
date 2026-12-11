# Proxy and Consumer Latency Verification Report (TRA-398)

Measured 2026-12-11 UTC against production telemetry in Axiom (`cloudflare` dataset, native
Cloudflare Workers Observability spans and structured logs) and Sentry (`zaksio/trace-flow`,
`environment:prod`). No production writes, deployments, or synthetic load injections were run;
all data comes from read-only aggregates with no customer payloads, API keys, or tenant IDs.

This report establishes comparable pre-change and post-change latency distributions for the three
paths optimized in PR #604 (`014c09a1`, deployed `2026-10-09T03:07:42Z` in GitHub Actions run
`37877227817`). For the TRA-398 provisional-acceptance fix in this PR (not yet deployed), Section 4
documents by code inspection that the steady-state OTLP hot path preserves the R2/`UsageTracker`
overlap with zero added serial round trips, with post-merge production verification to confirm.

## Executive summary

Every percentile below is computed strictly over positive-duration observations (`duration > 0` or
`pre_ms > 0`). Zero-duration observations are audited and excluded from all percentile calculations.

| Metric (strictly positive observations only)                                                                       | Pre-PR #604 matched baseline                                                                | Post-PR #604 immediate (`Oct 9–11`, 48h)                                                  | Post-PR #604 7d (`Oct 9–16`)                                                      | Sustained current (`Dec 4–11`, 7d)                                                        | Change (matched pre → post)                                                                       |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| OTLP `POST /v1/traces` response-facing accepted exports (Axiom span join, HTTP 200 + `queue_send`, no `r2_delete`) | `pre_48h` (`Oct 7–9`), `n=17,814`: p50 **441.7 ms**, p95 **865.9 ms**                       | `n=22,319` (`1` `r2_delete` excl.): p50 **216.5 ms**, p95 **432.9 ms**                    | _(Oct 11–15 100% quota-rejected; excluded)_                                       | `n=98,529` (`0` `r2_delete`): p50 **220.8 ms**, p95 **407.7 ms**                          | **-51.0% p50**, **-50.0% p95** (`pre_48h → post_48h`)                                             |
| OTLP `POST /v1/traces` full invocation incl. `waitUntil` (Axiom)                                                   | `pre_48h` (`Oct 7–9`), `n=17,814`: p50 **648.5 ms**, p95 **1,129.4 ms**                     | `n=22,320`: p50 **419.3 ms**, p95 **715.6 ms**                                            | _(Oct 11–15 100% quota-rejected; excluded)_                                       | `n=100,177`: p50 **402.9 ms**, p95 **687.9 ms**                                           | **-35.3% p50**, **-36.6% p95** (`pre_48h → post_48h`)                                             |
| LLM Proxy pre-upstream overhead (`/anthropic/v1/messages`, `pre_ms > 0`)                                           | `pre_48h` `n_pos=70`: p50 **253.7 ms**, p95 **1,055.3 ms** (`pre_7d` `n_pos=276`: 399.7 ms) | `n_pos=89` (`64` zero-clock auth hits excl. of `153`): p50 **126.8 ms**, p95 **285.6 ms** | `n_pos=447` (`251` zero-clock excl. of `698`): p50 **160.7 ms**, p95 **416.0 ms** | `n_pos=220` (`137` zero-clock excl. of `357`): p50 **145.7 ms**, p95 **341.1 ms**         | **-50.0% p50 / -72.9% p95** (`pre_48h → post_48h`)                                                |
| LLM Proxy pre-upstream overhead (`/openrouter/v1/chat/completions`, `pre > 0`)                                     | `pre_48h` `n_pos=250`: p50 **192.0 ms**, p95 **527.7 ms** (`pre_7d` `n_pos=697`: 303.0 ms)  | `n_pos=5` (`13` zero-clock excl. of `18`; small-`n`): p50 **1.0 ms**, p95 **188.0 ms**    | `n_pos=99` (`79` zero-clock excl. of `178`): p50 **160.7 ms**, p95 **424.4 ms**   | `n_pos=22` (`12` zero-clock excl. of `34`; small-`n`): p50 **192.0 ms**, p95 **418.0 ms** | **-16.3% p50 / -19.6% p95** (`pre_48h → post_7d`; **-47.0% / -50.0%** vs `pre_7d`, incl. PR #588) |
| Queue consumer batch duration — all batches (Axiom, `duration > 0`)                                                | `pre_7d` (`Oct 2–9`), `n=23,723`: p50 **1,023.6 ms**, p95 **2,047.3 ms**                    | `n=8,933`: p50 **674.5 ms**, p95 **1,043.9 ms**                                           | _(combined in `post_48h` / `recent_7d`)_                                          | `n=35,851`: p50 **611.2 ms**, p95 **1,003.6 ms**                                          | **-34.1% p50**, **-49.0% p95** (`pre_7d → post_48h`)                                              |
| Queue consumer batch duration — `2–5` envelopes/batch (controlled)                                                 | `pre_48h` (`Oct 7–9`), `n=4,882`: p50 **1,236.3 ms**, p95 **2,110.7 ms**                    | `n=6,360`: p50 **682.1 ms**, p95 **1,034.5 ms**                                           | _(controlled across `pre_48h`, `post_48h`, `recent_7d`)_                          | `n=24,887`: p50 **606.1 ms**, p95 **975.7 ms**                                            | **-44.8% p50**, **-51.0% p95** (`pre_48h → post_48h`)                                             |
| Queue consumer batch duration — `6–15` envelopes/batch (controlled)                                                | `pre_48h` (`Oct 7–9`), `n=272`: p50 **2,330.7 ms**, p95 **3,134.6 ms**                      | `n=311`: p50 **865.9 ms**, p95 **1,212.2 ms**                                             | _(controlled across `pre_48h`, `post_48h`, `recent_7d`)_                          | `n=2,114`: p50 **723.8 ms**, p95 **1,165.3 ms**                                           | **-62.8% p50**, **-61.3% p95** (`pre_48h → post_48h`)                                             |

## Methodology, windows, and data quality controls

### Separating PR #604 from earlier deploys

Two proxy performance fixes shipped within three days of each other:

1. **PR #588 (`e7fff36a`, merged `2026-10-06T19:30Z`, TRA-344):** removed per-request synchronous
   Convex billing-period rollovers from `UsageTracker`.
2. **PR #604 (`014c09a1`, deployed `2026-10-09T03:07:42Z`, TRA-398):** added the 30-second
   isolate-local API-key grant cache, overlapped LLM upstream forwarding with usage evaluation,
   overlapped OTLP provisional R2 writes with usage evaluation, and raised Proxy Consumer R2
   resolve/delete concurrency to 6 (followed by PR #605 `1607cb6c` at `2026-10-09T03:54Z` adding
   the 24 MiB in-flight envelope byte budget).

To avoid attributing PR #588's gains to PR #604, this report isolates a clean **48-hour post-TRA-344,
pre-PR #604 baseline** (`pre_48h`: `2026-10-07T03:00Z` to `2026-10-09T03:00Z`) alongside the full
7-day pre-PR #604 window (`pre_7d`: `2026-10-02T03:00Z` to `2026-10-09T03:00Z`), and compares them
against three cleanly labeled post-change windows (excluding the `03:00Z–03:15Z` deploy transition):

- **`post_48h`** (`2026-10-09T03:15Z` to `2026-10-11T03:15Z`): immediate 48h post-PR #604 window.
- **`post_7d`** (`2026-10-09T03:15Z` to `2026-10-16T03:15Z`): full 7d post-PR #604 window (used for
  LLM proxy routes where `post_48h` volume is smaller).
- **`recent_7d`** (`2026-12-04T00:00Z` to `2026-12-11T00:00Z`): sustained current production window.

### Zero-duration span audit and exclusions

Cloudflare Workers only advance wall-clock timers (`Date.now()` / `performance.now()`) across
external I/O boundaries. Spans or elapsed intervals that execute only local compute, isolate
memory cache reads, or DO SQLite work frequently emit `0 ms` and cannot establish how much local
CPU time elapsed. Every latency percentile in this report strictly filters `duration > 0` (or
`pre_ms > 0`) and reports excluded zero counts explicitly:

- **Axiom native OTLP server spans (`POST /v1/traces`, HTTP 200):** `0` zero-duration spans out of
  `38,888` (`Oct 2–7`), `17,814` (`Oct 7–9`), `22,320` (`Oct 9–11`), and `100,177` (`Dec 4–11`).
- **Axiom custom `trace_flow.proxy_request` spans (`Dec 4–11`):** `4,244` zero-duration spans out of
  `103,251` total (`4.1%`, mainly `/healthz` and fast rejections) were excluded; including them shifts
  p50 down from `222.6 ms` to `218.2 ms`.
- **Axiom LLM pre-upstream intervals (`upstream_fetch_start - root_span_start`):** `0` zero-clock
  observations pre-PR #604 (`0 / 973`), while post-PR #604 `36–72%` of requests had `pre_ms == 0`
  because auth cache hits + cached billing status performed zero external I/O before launching the
  upstream `fetch`. Those zero-clock observations are **excluded** from all reported pre-upstream
  percentiles and shown in dedicated `n_zero` / `n_pos` columns alongside the auth L1 hit rate.
- **Axiom `proxy.capture_metrics` structured logs:** `0` of `1,279` rows (`Oct 2–16`) had
  `data.ttfbMs == 0`, while **`1,279` of `1,279` (`100%`)** had `data.prepLatencyMs == 0` because
  `requestStart` and `requestSent` in `forwardToUpstream.ts` bracket synchronous header assembly
  with no I/O. Therefore `prepLatencyMs` is discarded as invalid and not used.
- **Axiom queue consumer spans (`name == "queue"`, `kind == "consumer"`):** `0` zero-duration spans
  across `23,723` (`Oct 2–9`), `8,933` (`Oct 9–11`), and `35,851` (`Dec 4–11`).
- **Sentry `environment:prod` spans (`90d`):** Sentry had `0` nonzero `POST /v1/traces` spans from
  `2026-10-03` through `2026-11-08` (making Sentry alone unusable for the immediate Oct 9–15 check),
  while high-volume DO/RPC transactions such as `POST /check` (`103,232` zero-duration spans) and
  `addMessageTraces` (`48,960` zero-duration spans) report `duration: 0`. In `recent_7d` (`Dec 4–11`),
  Sentry `POST /v1/traces` (`is_transaction:true`, `span.duration:>0`) has `98,580` nonzero spans and
  `0` zero-duration spans, corroborating Axiom (`221.9 ms` vs `220.8 ms` p50).

### Workload control: quota-rejected days (`Oct 11–15`) and population reconciliation

In `2026-10-11` through `2026-10-15`, OTLP traffic dropped to `18–198` HTTP 200 responses/day with
native p50 of `61–107 ms`. Checking `otlp.payload_received` vs `otlp.reject` shows `0` accepted
exports and `421` quota-rejected exports (`100%` returning HTTP 200 with
`X-Trace-Flow-Recording: false` and skipping R2 persistence). Including those rejected-only days in
an unfiltered OTLP HTTP 200 aggregate would artificially depress latency; they are excluded from the
comparable accepted-export OTLP windows below. The same quota exhaustion explains why LLM
`proxy.capture_metrics` (emitted only on recorded captures) had `153` Anthropic and `18` OpenRouter
rows in `post_48h` (`Oct 9–11`, matching the `post_48h` span join 1-to-1) and `0` rows during
`Oct 11–16` even as LLM proxying continued serving `545` Anthropic and `160` OpenRouter HTTP 200
requests unrecorded.

Population reconciliation across telemetry tables for OTLP `post_48h` (`Oct 9–11`):

- `22,491` `r2_put` spans: all `POST /v1/traces` invocations that started a provisional write,
  including requests that were subsequently quota-rejected, failed, or retried.
- `22,320` HTTP 200 traces with both a nonzero `r2_put` span and a nonzero `USAGE_TRACKER` DO span:
  joining explicit acceptance (`queue_send` present) vs discard (`r2_delete` present) identifies
  **`22,319` accepted exports** and **`1` quota-rejected trace** (excluded from the accepted-export
  percentiles below; `pre_48h` had `0` `r2_delete` traces and `recent_7d` had `0` `r2_delete`
  traces across all `98,529` accepted spans).
- `22,312` `otlp.payload_received` structured logs: `7` fewer than the `22,319` native accepted
  traces (`0.03%`), reflecting occasional `waitUntil` structured-log upload drops relative to
  Cloudflare's native span stream.

## 1. OTLP ingest (`POST /v1/traces`)

### Workload controls (accepted HTTP 200 exports)

| Window                   | Accepted exports (`otlp.payload_received`) | Payload bytes p50 / p95 | Spans per export p50 / p95 / avg | Encoding mix (protobuf / JSON) |
| ------------------------ | -----------------------------------------: | ----------------------: | -------------------------------: | -----------------------------: |
| `pre_48h` (`Oct 7–9`)    |                                     17,814 |       1,419 B / 2,953 B |                     1 / 2 / 1.14 |                   98.4% / 1.6% |
| `post_48h` (`Oct 9–11`)  |                                     22,312 |       1,419 B / 2,953 B |                     1 / 2 / 1.11 |                   99.3% / 0.7% |
| `recent_7d` (`Dec 4–11`) |                                     98,571 |       1,448 B / 2,895 B |                     1 / 2 / 2.99 |                   99.7% / 0.3% |

### Response-facing OTLP latency estimate (`max(r2_put_end, usage_do_end) - root_start`, `> 0`, accepted exports only)

Estimates the handler response-facing critical path up to completion of durable R2 persistence and
`UsageTracker` quota evaluation (excluding final JSON response serialization and asynchronous
`waitUntil` queue send/log upload), restricted strictly to accepted exports (`queue_send` present
and `r2_delete` absent):

| Window                   |      n | `r2_delete` excl. | Zero excluded | Auth L1 hit rate | R2/DO overlap |      avg |      p50 |      p75 |      p90 |      p95 |        p99 |
| ------------------------ | -----: | ----------------: | ------------: | ---------------: | ------------: | -------: | -------: | -------: | -------: | -------: | ---------: |
| `pre_48h` (`Oct 7–9`)    | 17,814 |                 0 |             0 |             0.0% |          0.0% | 493.8 ms | 441.7 ms | 517.2 ms | 668.8 ms | 865.9 ms | 1,120.1 ms |
| `post_48h` (`Oct 9–11`)  | 22,319 |                 1 |             0 |           ~89.2% |        100.0% | 257.7 ms | 216.5 ms | 263.8 ms | 361.9 ms | 432.9 ms |   606.1 ms |
| `recent_7d` (`Dec 4–11`) | 98,529 |                 0 |             0 |            90.4% |        100.0% | 252.8 ms | 220.8 ms | 263.8 ms | 347.9 ms | 407.7 ms |   594.3 ms |

### Full Worker invocation latency including `waitUntil` (Axiom `POST /v1/traces`, HTTP 200, `duration > 0`)

| Window                                    |       n | Zero excluded |      avg |      p50 |      p75 |        p90 |        p95 |        p99 |
| ----------------------------------------- | ------: | ------------: | -------: | -------: | -------: | ---------: | ---------: | ---------: |
| `pre_oct02_07` (pre-TRA-344 + transition) |  38,888 |             0 | 856.3 ms | 790.0 ms | 908.4 ms | 1,064.4 ms | 1,175.1 ms | 1,611.8 ms |
| `pre_48h` (`Oct 7–9`)                     |  17,814 |             0 | 717.3 ms | 648.5 ms | 774.5 ms |   964.5 ms | 1,129.4 ms | 1,549.0 ms |
| `post_48h` (`Oct 9–11`)                   |  22,320 |             0 | 486.4 ms | 419.3 ms | 511.8 ms |   623.4 ms |   715.6 ms |   983.9 ms |
| `recent_7d` (`Dec 4–11`)                  | 100,177 |             0 |        — | 402.9 ms |        — |          — |   687.9 ms |   945.4 ms |

### Child-span decomposition (`Oct 7–9` vs `Oct 9–11`, all `duration > 0`)

| Operation                  | `pre_48h` count (p50 / p95)      | `post_48h` count (p50 / p95)     | Interpretation                                                               |
| -------------------------- | -------------------------------- | -------------------------------- | ---------------------------------------------------------------------------- |
| Convex `authorize-api-key` | 18,142 (`106.9 ms` / `227.1 ms`) | 2,426 (`127.9 ms` / `299.6 ms`)  | 30s L1 cache cut Convex auth calls by **89.2%** per request                  |
| `USAGE_TRACKER` DO         | 18,521 (`70.6 ms` / `172.0 ms`)  | 23,067 (`65.2 ms` / `106.9 ms`)  | Runs in parallel with `r2_put` (`0%` → `100%` overlap); hidden behind R2 RTT |
| `r2_put`                   | 18,141 (`246.0 ms` / `532.2 ms`) | 22,491 (`213.9 ms` / `311.7 ms`) | Dominates the overlapped critical path (`recent_7d` p50 `218.2 ms`)          |
| `queue_send` (`waitUntil`) | 18,141 (`82.7 ms` / `241.1 ms`)  | 22,491 (`73.4 ms` / `213.9 ms`)  | Asynchronous after HTTP 200; explains the ~180–200 ms delta vs response time |

Same-window Sentry corroboration (`Dec 4–11`, `environment:prod`, `is_transaction:true`,
`span.duration:>0`): `POST /v1/traces` (`n=98,580`, `0` zero-duration spans) measures **p50 221.9 ms /
p95 419.1 ms**, closely matching Axiom's `recent_7d` response-facing p50 (`220.8 ms`) and p95
(`407.7 ms`). Last 24h Sentry (`n=12,820`): `POST /v1/traces` p50 `223.2 ms`, `r2_put` p50
`216.1 ms`, Convex auth called on `1,540 / 12,820` (`12.0%`). Because Sentry had `0` nonzero
`POST /v1/traces` spans from `Oct 3–Nov 8`, Sentry is used strictly as a same-window `recent_7d`
corroboration check rather than a pre/post baseline comparison.

## 2. LLM Proxy pre-upstream overhead and TTFB

For proxied LLM calls (`POST /{provider}/*`, HTTP 200), `apps/proxy/src/index.ts` runs
`Promise.all([forwardToUpstream(...), validated.decision])` before returning response headers.
Worker-side time to first response headers (excluding client↔edge network transit included in
end-to-end client-observed TTFB) therefore equals:

```text
worker_ttfb = max(upstream_headers_end, decision_end) - root_start
            = pre_upstream_overhead + upstream_provider_ttfb + max(0, decision_end - upstream_headers_end)
```

Across all **1,303** observed post-PR #604 HTTP 200 LLM traces (`698` Anthropic + `178` OpenRouter +
`36` OpenAI in `Oct 9–16`, plus `357` Anthropic + `34` OpenRouter in `Dec 4–11`),
`do_end > upstream_end` occurred on **`0 / 1,303` (`0.0%`)** of requests — `USAGE_TRACKER` always
completed before the upstream provider response finished, so the decision gate added `0 ms` beyond
the upstream response on observed production traffic.

Because provider model generation time varies with prompt size, model, and provider load, we report:

1. **Positive-only pre-upstream proxy overhead (`pre_ms = upstream_fetch_start - root_start > 0`):**
   strictly excludes `pre_ms == 0` observations (reported separately in `n_zero`) and also isolates
   auth-miss positive requests (`has_auth == 1`).
2. **Upstream provider TTFB (`proxy.capture_metrics`, `data.ttfbMs > 0`):** controlled by provider
   and SSE share as context.

### Pre-upstream proxy overhead (Axiom trace join to upstream provider `fetch`, strictly `pre_ms > 0`)

| Route                             | Window                    | Total `n` | `n_zero` (excl.) | `n_pos` | Auth L1 hit rate | DO overlap | Positive-only p50 |   Positive-only p75 / p95 | Positive-only avg |  Auth-miss `n` / p50 / p95 |
| --------------------------------- | ------------------------- | --------: | ---------------: | ------: | ---------------: | ---------: | ----------------: | ------------------------: | ----------------: | -------------------------: |
| `/anthropic/v1/messages`          | `pre_7d` (`Oct 2–9`)      |       276 |                0 |     276 |             0.0% |       0.0% |      **399.7 ms** | 582.6 ms / **1,212.2 ms** |          495.2 ms | `276` / 399.7 / 1,212.2 ms |
| `/anthropic/v1/messages`          | `pre_48h` (`Oct 7–9`)†    |        70 |                0 |      70 |             0.0% |       0.0% |      **253.7 ms** | 376.5 ms / **1,055.3 ms** |          414.5 ms |  `70` / 253.7 / 1,055.3 ms |
| `/anthropic/v1/messages`          | `post_48h` (`Oct 9–11`)   |       153 |               64 |      89 |            62.7% |     100.0% |      **126.8 ms** |   192.0 ms / **285.6 ms** |          122.7 ms |    `57` / 179.0 / 379.0 ms |
| `/anthropic/v1/messages`          | `post_7d` (`Oct 9–16`)    |       698 |              251 |     447 |            53.2% |     100.0% |      **160.7 ms** |   239.2 ms / **416.0 ms** |          174.9 ms |   `327` / 199.8 / 459.7 ms |
| `/anthropic/v1/messages`          | `recent_7d` (`Dec 4–11`)  |       357 |              137 |     220 |            57.4% |     100.0% |      **145.7 ms** |   203.9 ms / **341.1 ms** |          142.5 ms |   `152` / 180.9 / 384.1 ms |
| `/openrouter/v1/chat/completions` | `pre_7d` (`Oct 2–9`)      |       697 |                0 |     697 |             0.0% |       0.0% |      **303.0 ms** |   432.9 ms / **848.8 ms** |          385.7 ms |   `697` / 303.0 / 848.8 ms |
| `/openrouter/v1/chat/completions` | `pre_48h` (`Oct 7–9`)     |       250 |                0 |     250 |             0.0% |       0.0% |      **192.0 ms** |   315.2 ms / **527.7 ms** |          247.8 ms |   `250` / 192.0 / 527.7 ms |
| `/openrouter/v1/chat/completions` | `post_48h` (`Oct 9–11`)†  |        18 |               13 |       5 |            88.9% |     100.0% |        **1.0 ms** |    40.0 ms / **188.0 ms** |           45.8 ms |     `2` / 188.0 / 188.0 ms |
| `/openrouter/v1/chat/completions` | `post_7d` (`Oct 9–16`)    |       178 |               79 |      99 |            65.2% |     100.0% |      **160.7 ms** |   291.3 ms / **424.4 ms** |          159.2 ms |    `62` / 215.0 / 489.0 ms |
| `/openrouter/v1/chat/completions` | `recent_7d` (`Dec 4–11`)† |        34 |               12 |      22 |            55.9% |     100.0% |      **192.0 ms** |   257.0 ms / **418.0 ms** |          155.1 ms |    `15` / 218.0 / 421.0 ms |
| `/openai/v1/responses`            | `post_7d` (`Oct 9–16`)†   |        36 |               24 |      12 |            77.8% |     100.0% |       **70.0 ms** |   251.0 ms / **434.0 ms** |          119.3 ms |     `8` / 224.0 / 434.0 ms |

† Small positive sample sizes (`n_pos <= 70`); treat p95 estimates on those rows as directional only.

Notes on interpretation:

- **Pre-change:** `0%` of requests hit an auth cache, `0%` overlapped `USAGE_TRACKER` with the
  provider `fetch`, and `0` requests had `pre_ms == 0`. Even after PR #588 (`pre_48h`), every LLM
  request waited serially on Convex auth + `USAGE_TRACKER` (`253.7 ms` p50 on Anthropic, `192.0 ms`
  p50 on OpenRouter).
- **Post-change (excluding zero-clock observations):**
  - On Anthropic, positive-only pre-upstream p50 fell from `253.7 ms` (`pre_48h`) / `399.7 ms`
    (`pre_7d`) to **`126.8 ms`** (`post_48h`, **-50.0%**), **`160.7 ms`** (`post_7d`, **-59.8%** vs
    `pre_7d`), and **`145.7 ms`** (`recent_7d`, **-63.6%** vs `pre_7d`), while p95 fell **60–73%**.
    Even restricted strictly to Convex auth misses (`has_auth == 1`), removing the serial
    `USAGE_TRACKER` wait cut Anthropic p50 from `253.7 ms` (`pre_48h`) to **`179.0–199.8 ms`**.
  - On OpenRouter (`post_7d` `n_pos=99`, the largest post-change sample), positive-only p50 fell
    from `303.0 ms` (`pre_7d`) / `192.0 ms` (`pre_48h`) to **`160.7 ms`** (**-47.0%** vs `pre_7d`,
    **-16.3%** vs `pre_48h`) and p95 fell from `848.8 ms` / `527.7 ms` to **`424.4 ms`**.
  - Separately, an additional **`36–72%`** of post-change requests (`n_zero`: `64/153` on Anthropic
    `post_48h`, `137/357` on Anthropic `recent_7d`, `79/178` on OpenRouter `post_7d`) hit both the
    isolate auth cache and cached billing status, performing zero external I/O before launching the
    upstream provider `fetch` (making their true pre-upstream local CPU time unmeasurable under
    Cloudflare's I/O-only clock, so they are excluded from the positive-only percentiles above).

### Upstream provider TTFB (`proxy.capture_metrics`, recorded captures only, `data.ttfbMs > 0`)

| Provider   | Window                    | Total | Zero TTFB | SSE count |  Upstream TTFB p50 / p95 | Total request latency p50 |
| ---------- | ------------------------- | ----: | --------: | --------: | -----------------------: | ------------------------: |
| Anthropic  | `pre_7d` (`Oct 2–9`)      |   276 |         0 |       140 |  1,731.8 ms / 7,503.5 ms |                3,826.8 ms |
| Anthropic  | `post_48h` (`Oct 9–11`)   |   153 |         0 |        39 |  1,188.5 ms / 7,355.6 ms |                1,476.6 ms |
| Anthropic  | `recent_7d` (`Dec 4–11`)  |   357 |         0 |        90 |  1,364.3 ms / 7,653.8 ms |                2,153.2 ms |
| OpenRouter | `pre_7d` (`Oct 2–9`)      |   700 |         0 |       165 |    919.4 ms / 5,906.5 ms |                1,838.8 ms |
| OpenRouter | `post_48h` (`Oct 9–11`)†  |    18 |         0 |         0 | 1,106.0 ms / 10,315.0 ms |                6,641.0 ms |
| OpenRouter | `recent_7d` (`Dec 4–11`)† |    35 |         0 |         0 |  1,297.0 ms / 3,045.0 ms |                1,297.0 ms |

† Small sample size (`n <= 35`). Upstream TTFB is dominated by external provider generation time and
workload mix (note the shift in SSE share); the controlled proxy TTFB improvement is demonstrated by
the positive-only pre-upstream proxy overhead table and 100% DO overlap above.

## 3. Queue consumer batch duration (`trace-flow-consumer`)

### Overall distribution (`name == "queue"`, `kind == "consumer"`, `duration > 0`)

| Window                   |      n | Zero excluded |        avg |        p50 |        p75 |        p90 |        p95 |        p99 |
| ------------------------ | -----: | ------------: | ---------: | ---------: | ---------: | ---------: | ---------: | ---------: |
| `pre_7d` (`Oct 2–9`)     | 23,723 |             0 | 1,130.5 ms | 1,023.6 ms | 1,375.9 ms | 1,780.8 ms | 2,047.3 ms | 2,751.8 ms |
| `post_48h` (`Oct 9–11`)  |  8,933 |             0 |   739.1 ms |   674.5 ms |   805.9 ms |   945.4 ms | 1,043.9 ms | 1,349.1 ms |
| `recent_7d` (`Dec 4–11`) | 35,851 |             0 |   702.4 ms |   611.2 ms |   759.3 ms |   890.4 ms | 1,003.6 ms | 1,246.8 ms |

Sentry corroboration (`Dec 4–11`, `process trace-flow-requests-prod`, `span.duration:>0`): `n=46,267`,
p50 **558.0 ms**, p95 **951.3 ms** (excludes post-handler `waitUntil` log flush included in Axiom's
native consumer span).

### Controlled by exact R2 envelope count per batch (`r2_get` spans joined by `trace_id`)

Because PR #604 changed R2 envelope resolution and deletion from sequential (`1`) to bounded
concurrent (`6`), stratifying by exact envelope count per batch isolates the concurrency effect:

| Envelopes/batch bucket | Window                   |      n | Avg envs | Zero excluded |        avg |        p50 |        p75 |        p90 |        p95 |        p99 | Change vs `pre_48h` p50 / p95 |
| ---------------------- | ------------------------ | -----: | -------: | ------------: | ---------: | ---------: | ---------: | ---------: | ---------: | ---------: | ----------------------------: |
| `1_env` (control)      | `pre_48h` (`Oct 7–9`)    |  1,935 |     1.00 |             0 |   784.2 ms |   709.6 ms |   865.9 ms | 1,076.6 ms | 1,212.2 ms | 2,110.7 ms |                      baseline |
| `1_env` (control)      | `post_48h` (`Oct 9–11`)  |  2,260 |     1.00 |             0 |   698.1 ms |   643.0 ms |   753.1 ms |   901.2 ms | 1,014.7 ms | 1,286.0 ms |                -9.4% / -16.3% |
| `1_env` (control)      | `recent_7d` (`Dec 4–11`) |  8,832 |     1.00 |             0 |   719.5 ms |   618.1 ms |   783.6 ms |   919.4 ms | 1,034.5 ms | 1,286.0 ms |               -12.9% / -14.7% |
| `2_to_5_envs`          | `pre_48h` (`Oct 7–9`)    |  4,882 |     2.94 |             0 | 1,313.3 ms | 1,236.3 ms | 1,536.4 ms | 1,875.8 ms | 2,110.7 ms | 2,675.3 ms |                      baseline |
| `2_to_5_envs`          | `post_48h` (`Oct 9–11`)  |  6,360 |     2.84 |             0 |   745.9 ms |   682.1 ms |   799.4 ms |   937.9 ms | 1,034.5 ms | 1,311.5 ms |           **-44.8% / -51.0%** |
| `2_to_5_envs`          | `recent_7d` (`Dec 4–11`) | 24,887 |     3.05 |             0 |   675.2 ms |   606.1 ms |   738.3 ms |   865.9 ms |   975.7 ms | 1,188.5 ms |           **-51.0% / -53.8%** |
| `6_to_15_envs`         | `pre_48h` (`Oct 7–9`)    |    272 |     6.51 |             0 | 2,366.3 ms | 2,330.7 ms | 2,675.3 ms | 3,012.4 ms | 3,134.6 ms | 4,570.3 ms |                      baseline |
| `6_to_15_envs`         | `post_48h` (`Oct 9–11`)  |    311 |     6.82 |             0 |   895.3 ms |   865.9 ms |   995.1 ms | 1,120.1 ms | 1,212.2 ms | 1,664.0 ms |           **-62.8% / -61.3%** |
| `6_to_15_envs`         | `recent_7d` (`Dec 4–11`) |  2,114 |     6.79 |             0 |   955.1 ms |   723.8 ms |   848.8 ms | 1,014.7 ms | 1,165.3 ms | 3,134.6 ms |           **-68.9% / -62.8%** |

Speedup scales monotonically with batch parallelism (`-9.4%` for single-envelope batches → `-44.8%`
for 2–5 envelopes → `-62.8%` for 6–15 envelopes). Because grouped envelope buckets have minor
average-count differences across windows and PR #605 also introduced the 24 MiB in-flight byte
budget during the post window, these measurements demonstrate a strong association consistent with
the 6-way bounded concurrency in `apps/proxy-consumer/src/index.ts` rather than isolating it as the
sole cause of the entire reduction.

## 4. Provisional discard safety and expected latency neutrality of this fix

- Production Axiom query for `service == "proxy" and event == "otlp.provisional_delivery_discard_failed"`
  across `2026-10-09T00:00:00Z` through `2026-12-11T01:11:58Z` returned **`0` occurrences**.
- By code inspection (this fix has not yet been deployed to production), the TRA-398 change closes
  the reachable provisional-envelope replay gap without removing the OTLP R2/`UsageTracker` overlap:
  - `handleOTLPTraces` writes the provisional envelope under
    `trace-deliveries/provisional-{namespace}-{uuid}` with `customMetadata: { provisional: '1', orgId }`
    in parallel with `UsageTracker` `/check` (still one R2 `put` and one DO `/check`, **zero added
    serial round trips** on the steady-state hot path).
  - `UsageTracker` records `provisional_deliveries` inside the same SQLite `transactionSync` as the
    usage increment and returns `provisionalAccepted: true` only when `allowed === true`. Rolling
    deploy against a pre-upgrade `UsageTracker` (missing `provisionalAccepted: true`) or a slow R2
    write approaching the 5-minute safe margin before the 10-minute GC window falls back to a
    standard committed envelope before acknowledging HTTP 200.
  - `TraceDeliverySweep` scans committed envelopes (`trace-deliveries/{namespace}-`) and provisional
    envelopes (`trace-deliveries/provisional-{namespace}-`) in separate checkpointed passes,
    isolating per-org `UsageTracker` failures and capping provisional subrequests per run while
    keeping provisional envelopes invisible to a rolled-back sweep.
  - `UsageTracker`'s alarm cleans up accepted keys asynchronously via an R2 object-existence check
    (`STORAGE.head`), removing acceptance records only after the R2 object no longer exists
    (whether consumed by Proxy Consumer or never persisted after a failed write).
- Post-merge production verification after deployment will confirm OTLP response-facing p50 remains
  near the `~216–221 ms` steady state with `100%` R2/DO overlap.
