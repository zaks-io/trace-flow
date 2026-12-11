# Proxy and Consumer Latency Verification Report (TRA-398)

Measured 2026-12-11 UTC against production telemetry in Axiom (`cloudflare` dataset, native
Cloudflare Workers Observability spans and structured logs) and Sentry (`zaksio/trace-flow`,
`environment:prod`). No production writes, deployments, or synthetic load injections were run;
all data comes from read-only aggregates with no customer payloads, API keys, or tenant IDs.

This report establishes comparable pre-change and post-change latency distributions for the three
paths optimized in PR #604 (`014c09a1`, deployed `2026-10-09T03:07:42Z` in GitHub Actions run
`37877227817`) and verifies that the TRA-398 provisional-acceptance fix adds zero serial round
trips to the OTLP hot path.

## Executive summary

| Metric (nonzero spans only)                                         | Pre-PR #604 baseline (matched active window)                                                                  | Post-PR #604 immediate (`Oct 9–11`)             | Sustained current (`Dec 4–11`)                   | Change (pre → post)                            |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------ | ---------------------------------------------- |
| OTLP `POST /v1/traces` response-facing (Axiom span join, HTTP 200)  | `n=17,814`: p50 **441.7 ms**, p95 **865.9 ms**                                                                | `n=22,320`: p50 **216.5 ms**, p95 **432.9 ms**  | `n=98,529`: p50 **220.8 ms**, p95 **407.7 ms**   | **-51.0% p50**, **-50.0% p95**                 |
| OTLP `POST /v1/traces` full invocation incl. `waitUntil` (Axiom)    | `n=17,814`: p50 **648.5 ms**, p95 **1,129.4 ms**                                                              | `n=22,320`: p50 **419.3 ms**, p95 **715.6 ms**  | `n=100,177`: p50 **402.9 ms**, p95 **687.9 ms**  | **-35.3% p50**, **-36.6% p95**                 |
| OTLP `POST /v1/traces` handler transaction (Sentry, `duration>0`)   | Pre-change 7d baseline recorded in PR #604: **555 ms** p50 (Sept 13–Oct 2 nonzero daily p50 **592–1,572 ms**) | _(Sentry gap Oct 3–Nov 8; see Data quality)_    | `n=98,580`: p50 **221.9 ms**, p95 **419.1 ms**   | **-60.0% p50** vs 555 ms baseline              |
| LLM Proxy pre-upstream overhead (`/anthropic/v1/messages`)          | `n=70` (`Oct 7–9`): p50 **253.7 ms**, p95 **1,055.3 ms** (`n=276` 7d: p50 **399.7 ms**)                       | `n=603`: p50 **11.1 ms**, p95 **369.1 ms**      | `n=357`: p50 **6.0 ms**, p95 **297.1 ms**        | **-95.6% to -97.6% p50**, **-65% to -72% p95** |
| LLM Proxy pre-upstream overhead (`/openrouter/v1/chat/completions`) | `n=250` (`Oct 7–9`): p50 **192.0 ms**, p95 **527.7 ms** (`n=697` 7d: p50 **303.0 ms**)                        | `n=170`: p50 **<1 ms**, p95 **369.1 ms**        | `n=34`: p50 **2.0 ms**, p95 **418.0 ms**         | **-99% p50**, **-30% to -56% p95**             |
| Queue consumer batch duration — all batches (Axiom, `duration>0`)   | `n=23,723` (`Oct 2–9`): p50 **1,023.6 ms**, p95 **2,047.3 ms**                                                | `n=8,933`: p50 **674.5 ms**, p95 **1,043.9 ms** | `n=35,851`: p50 **611.2 ms**, p95 **1,003.6 ms** | **-34.1% p50**, **-49.0% p95**                 |
| Queue consumer batch duration — `2–5` envelopes/batch (controlled)  | `n=4,882`: p50 **1,236.3 ms**, p95 **2,110.7 ms**                                                             | `n=6,360`: p50 **682.1 ms**, p95 **1,034.5 ms** | `n=24,887`: p50 **606.1 ms**, p95 **975.7 ms**   | **-44.8% p50**, **-51.0% p95**                 |
| Queue consumer batch duration — `6–15` envelopes/batch (controlled) | `n=272`: p50 **2,330.7 ms**, p95 **3,134.6 ms**                                                               | `n=311`: p50 **865.9 ms**, p95 **1,212.2 ms**   | `n=2,114`: p50 **723.8 ms**, p95 **1,165.3 ms**  | **-62.8% p50**, **-61.3% p95**                 |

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
pre-PR #604 baseline** (`2026-10-07T03:00Z` to `2026-10-09T03:00Z`) alongside the full 7-day
pre-PR #604 window (`2026-10-02T03:00Z` to `2026-10-09T03:00Z`), and compares them against both:

- **Immediate post-PR #604 48h window** (`2026-10-09T03:15Z` to `2026-10-11T03:15Z`, excluding the
  deploy transition), and
- **Sustained current 7d window** (`2026-12-04T00:00Z` to `2026-12-11T00:00Z`).

### Zero-duration span audit and exclusions

Cloudflare Workers only advance wall-clock timers (`Date.now()` / `performance.now()`) across
external I/O boundaries. Spans that perform only local compute, in-memory cache reads, or SQLite DO
statements frequently emit `duration == 0`. Every latency distribution in this report explicitly
filters `duration > 0` (except where `pre_upstream_ms == 0` is broken out separately as a verified
cache-hit rate):

- **Axiom native OTLP server spans (`POST /v1/traces`, HTTP 200):** `0` zero-duration spans out of
  `38,888` (`Oct 2–7`), `17,814` (`Oct 7–9`), `22,320` (`Oct 9–11`), and `100,177` (`Dec 4–11`).
- **Axiom custom `trace_flow.proxy_request` spans (`Dec 4–11`):** `4,244` zero-duration spans out of
  `103,251` total (`4.1%`, mainly `/healthz` and fast rejections) were excluded; including them shifts
  p50 down from `222.6 ms` to `218.2 ms`.
- **Axiom `proxy.capture_metrics` structured logs (`Oct 2–16`):** `0` of `1,279` rows had
  `data.ttfbMs == 0`, while **`1,279` of `1,279` (`100%`)** had `data.prepLatencyMs == 0` because
  `requestStart` and `requestSent` in `forwardToUpstream.ts` bracket synchronous header assembly
  with no I/O. Therefore `prepLatencyMs` cannot measure proxy overhead; we measure pre-upstream
  overhead directly from Axiom trace timestamps (`upstream_fetch_start - root_span_start`).
- **Axiom queue consumer spans (`name == "queue"`, `kind == "consumer"`):** `0` zero-duration spans
  across `23,723` (`Oct 2–9`), `8,933` (`Oct 9–11`), and `35,851` (`Dec 4–11`).
- **Sentry `environment:prod` spans (`90d`):** Sentry had `0` nonzero `POST /v1/traces` spans from
  `2026-10-03` through `2026-11-08` (making Sentry alone unusable for the immediate Oct 9–15 check),
  while high-volume DO/RPC transactions such as `POST /check` (`103,232` zero-duration spans) and
  `addMessageTraces` (`48,960` zero-duration spans) report `duration: 0`. In the current `Dec 4–11`
  window, Sentry `POST /v1/traces` (`is_transaction:true`, `span.duration:>0`) has `98,580` nonzero
  spans and `0` zero-duration spans, closely corroborating Axiom (`221.9 ms` vs `220.8 ms` p50).

### Workload control: excluding quota-rejected OTLP days (`Oct 11–15`)

In `2026-10-11` through `2026-10-15`, OTLP traffic dropped to `18–198` HTTP 200 responses/day with
native p50 of `61–107 ms`. Checking `otlp.payload_received` vs `otlp.reject` shows `0` accepted
exports and `421` quota-rejected exports (`100%` returning HTTP 200 with
`X-Trace-Flow-Recording: false` and skipping R2 persistence). Including those rejected-only days in
an unfiltered HTTP 200 latency aggregate would artificially depress latency; they are excluded from
the comparable accepted-export windows below.

## 1. OTLP ingest (`POST /v1/traces`)

### Workload controls (accepted HTTP 200 exports)

| Window                   | Accepted exports (`otlp.payload_received`) | Payload bytes p50 / p95 | Spans per export p50 / p95 / avg | Encoding mix (protobuf / JSON) |
| ------------------------ | -----------------------------------------: | ----------------------: | -------------------------------: | -----------------------------: |
| `pre_48h` (`Oct 7–9`)    |                                     17,814 |       1,419 B / 2,953 B |                     1 / 2 / 1.14 |                   98.4% / 1.6% |
| `post_48h` (`Oct 9–11`)  |                                     22,312 |       1,419 B / 2,953 B |                     1 / 2 / 1.11 |                   99.3% / 0.7% |
| `recent_7d` (`Dec 4–11`) |                                     98,571 |       1,448 B / 2,895 B |                     1 / 2 / 2.99 |                   99.7% / 0.3% |

### Response-facing OTLP latency (`max(r2_put_end, usage_do_end) - root_start`, nonzero)

This measures the exact handler critical path before HTTP 200 is returned (excluding asynchronous
`waitUntil` queue send and log upload):

| Window                   |      n | Zero excluded | Auth L1 hit rate | R2/DO overlap |      avg |      p50 |      p75 |      p90 |      p95 |        p99 |
| ------------------------ | -----: | ------------: | ---------------: | ------------: | -------: | -------: | -------: | -------: | -------: | ---------: |
| `pre_48h` (`Oct 7–9`)    | 17,814 |             0 |             0.0% |          0.0% | 493.8 ms | 441.7 ms | 517.2 ms | 668.8 ms | 865.9 ms | 1,120.1 ms |
| `post_48h` (`Oct 9–11`)  | 22,320 |             0 |           ~89.2% |        100.0% | 257.7 ms | 216.5 ms | 263.8 ms | 361.9 ms | 432.9 ms |   606.1 ms |
| `recent_7d` (`Dec 4–11`) | 98,529 |             0 |            90.4% |        100.0% | 252.8 ms | 220.8 ms | 263.8 ms | 347.9 ms | 407.7 ms |   594.3 ms |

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

Cross-check with Sentry (`Dec 4–11`, `environment:prod`, `is_transaction:true`, `span.duration:>0`):
`POST /v1/traces` (`n=98,580`, `0` zero-duration spans) measures **p50 221.9 ms / p95 419.1 ms**
(last 24h `n=12,820`: `POST /v1/traces` p50 `223.2 ms`, `r2_put` p50 `216.1 ms`, Convex auth called
on `1,540 / 12,820` = `12.0%` of requests).

## 2. LLM Proxy pre-upstream overhead and TTFB

For proxied LLM calls (`POST /{provider}/*`, HTTP 200), total client TTFB equals
`proxy_pre_upstream_overhead + upstream_provider_ttfb`. Because provider model latency varies by
prompt size, model, and provider load, we report **both**:

1. **Pre-upstream proxy overhead (`upstream_fetch_start - root_span_start`):** directly isolates
   the proxy's contribution to TTFB.
2. **Upstream provider TTFB (`proxy.capture_metrics` `data.ttfbMs > 0`):** controlled by provider
   and SSE share as context.

### Pre-upstream proxy overhead (Axiom trace join to upstream provider `fetch`)

| Route                             | Window                   |   n | Auth L1 hit rate | Usage DO overlap | Pre-upstream p50 (all) | Pre-upstream p75 / p95 (all) | Pre-upstream avg | Auth-miss p50 | Auth-hit p50 |
| --------------------------------- | ------------------------ | --: | ---------------: | ---------------: | ---------------------: | ---------------------------: | ---------------: | ------------: | -----------: |
| `/anthropic/v1/messages`          | `pre_7d` (`Oct 2–9`)     | 276 |             0.0% |             0.0% |           **399.7 ms** |    582.6 ms / **1,212.2 ms** |         495.2 ms |      399.7 ms |            — |
| `/anthropic/v1/messages`          | `pre_48h` (`Oct 7–9`)    |  70 |             0.0% |             0.0% |           **253.7 ms** |    376.5 ms / **1,055.3 ms** |         414.5 ms |      253.7 ms |            — |
| `/anthropic/v1/messages`          | `post_7d` (`Oct 9–16`)   | 603 |            55.4% |           100.0% |            **11.1 ms** |      195.9 ms / **369.1 ms** |         111.8 ms |      203.9 ms |       0.0 ms |
| `/anthropic/v1/messages`          | `recent_7d` (`Dec 4–11`) | 357 |            57.4% |           100.0% |             **6.0 ms** |      170.5 ms / **297.1 ms** |          87.8 ms |      180.9 ms |       0.0 ms |
| `/openrouter/v1/chat/completions` | `pre_7d` (`Oct 2–9`)     | 697 |             0.0% |             0.0% |           **303.0 ms** |      432.9 ms / **848.8 ms** |         385.7 ms |      303.0 ms |            — |
| `/openrouter/v1/chat/completions` | `pre_48h` (`Oct 7–9`)    | 250 |             0.0% |             0.0% |           **192.0 ms** |      315.2 ms / **527.7 ms** |         247.8 ms |      192.0 ms |            — |
| `/openrouter/v1/chat/completions` | `post_7d` (`Oct 9–16`)   | 170 |            65.3% |           100.0% |            **<1.0 ms** |      167.2 ms / **369.1 ms** |          88.7 ms |      215.0 ms |       0.0 ms |
| `/openrouter/v1/chat/completions` | `recent_7d` (`Dec 4–11`) |  34 |            55.9% |           100.0% |             **2.0 ms** |      198.0 ms / **418.0 ms** |         100.4 ms |      218.0 ms |       0.0 ms |
| `/openai/v1/responses`            | `post_7d` (`Oct 9–16`)   |  36 |            77.8% |           100.0% |             **0.0 ms** |        1.0 ms / **264.0 ms** |          39.8 ms |      224.0 ms |       0.0 ms |

Notes on interpretation:

- **Pre-change:** `0%` of requests hit an auth cache and `0%` overlapped `USAGE_TRACKER` with the
  provider `fetch`. Even after PR #588 (`Oct 7–9`), every LLM request waited on Convex auth +
  `USAGE_TRACKER` sequentially (`253.7 ms` p50 on Anthropic, `192.0 ms` p50 on OpenRouter).
- **Post-change:** `100%` of recorded requests start the upstream provider `fetch` before
  `USAGE_TRACKER` finishes, and `55–78%` hit the 30-second isolate auth cache. On auth cache hits
  (`pre_ms == 0` under Cloudflare's I/O-only clock), zero external I/O occurs before upstream
  forwarding begins. Even on auth cache misses, removing the serial `USAGE_TRACKER` wait reduced
  Anthropic pre-upstream p50 from `253.7 ms` (`Oct 7–9`) / `399.7 ms` (`Oct 2–9`) to `180.9–203.9 ms`.

### Upstream provider TTFB (`proxy.capture_metrics`, `data.ttfbMs > 0`)

| Provider   | Window                   | Total | Zero TTFB | SSE count |  Upstream TTFB p50 / p95 | Total request latency p50 |
| ---------- | ------------------------ | ----: | --------: | --------: | -----------------------: | ------------------------: |
| Anthropic  | `pre_7d` (`Oct 2–9`)     |   276 |         0 |       140 |  1,731.8 ms / 7,503.5 ms |                3,826.8 ms |
| Anthropic  | `post_7d` (`Oct 9–16`)   |   153 |         0 |        39 |  1,188.5 ms / 7,355.6 ms |                1,476.6 ms |
| Anthropic  | `recent_7d` (`Dec 4–11`) |   357 |         0 |        90 |  1,364.3 ms / 7,653.8 ms |                2,153.2 ms |
| OpenRouter | `pre_7d` (`Oct 2–9`)     |   700 |         0 |       165 |    919.4 ms / 5,906.5 ms |                1,838.8 ms |
| OpenRouter | `post_7d` (`Oct 9–16`)   |    18 |         0 |         0 | 1,106.0 ms / 10,315.0 ms |                6,641.0 ms |
| OpenRouter | `recent_7d` (`Dec 4–11`) |    35 |         0 |         0 |  1,297.0 ms / 3,045.0 ms |                1,297.0 ms |

Upstream TTFB is dominated by external provider generation time and workload mix (note the shift in
SSE share and sample sizes on OpenRouter); the controlled proxy TTFB improvement is proven by the
pre-upstream proxy overhead table above.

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
for 2–5 envelopes → `-62.8%` for 6–15 envelopes), confirming that the 6-way bounded concurrency in
`apps/proxy-consumer/src/index.ts` is the direct causal driver of the queue batch reduction.

## 4. Provisional discard safety and latency neutrality of this fix

- Production Axiom query for `service == "proxy" and event == "otlp.provisional_delivery_discard_failed"`
  across `2026-10-09T00:00:00Z` through `2026-12-11T01:11:58Z` returned **`0` occurrences**.
- The TRA-398 fix eliminates the reachable replay gap without removing the OTLP R2/usage-DO overlap:
  - `handleOTLPTraces` writes the provisional envelope under
    `trace-deliveries/{namespace}-provisional-{uuid}` with `customMetadata: { provisional: '1', orgId }`
    in parallel with `UsageTracker` `/check` (still one R2 `put` and one DO `/check`, **zero added
    serial round trips**).
  - `UsageTracker` records `provisional_deliveries` inside the same SQLite `transactionSync` as the
    usage increment only when `allowed === true`.
  - `TraceDeliverySweep` verifies aged provisional objects against `UsageTracker` before enqueueing
    and discards unaccepted ones. Accepted provisional keys are cleaned up asynchronously by
    `UsageTracker`'s alarm only after `STORAGE.head` confirms the R2 object has been consumed.
- Post-merge production verification after deployment will confirm OTLP response-facing p50 remains
  near the `~216–221 ms` steady state with `100%` R2/DO overlap.
