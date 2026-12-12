# Production bottleneck alarms

Use these queries to configure Axiom monitors after the Worker rollout and after choosing the
notification destination. The windows below are rolling lookbacks. Run warnings and pages every
five minutes unless specified otherwise. Send warnings to the operations channel, pages to on-call
and digests once a day. A result below its minimum sample count stays quiet. New fields use null until their first
production sample arrives.

The Cloudflare queries select structured records with `data.environment == "prod"`. This also
excludes native log copies without that field. Both `trace-flow-agent-ingest` and
`trace-flow-agent-consumer` require the `AXIOM_TOKEN` Worker secret in production so structured
records land in `cloudflare` (see Rollout below). The Convex queries use the native log stream and
filter on `convex.deployment_type == "prod"` and `convex.deployment_name == "laudable-bison-427"`
because the `convex` dataset is shared across multiple deployments. Start with these thresholds and
use the daily digest to review them against normal traffic.

## Collector uploads

| Monitor                 | Lookback   | Trigger                                                             |
| ----------------------- | ---------- | ------------------------------------------------------------------- |
| Upload failures, warn   | 15 minutes | At least 20 uploads and at least 5% HTTP 5xx                        |
| Upload failures, page   | 15 minutes | At least 20 uploads and at least 20% HTTP 5xx                       |
| Rate limiting, warn     | 30 minutes | At least 20 authenticated uploads per org and at least 10% HTTP 429 |
| Upload outcomes, digest | 24 hours   | Counts by status and reason                                         |

Use `failurePct` and `rateLimitedPct` as the monitor values. The denominator comes from
`POST /v1/ingest` completions. Authenticated requests carry top-level `org_id`. A 202 can mean
`accepted`, `all_sessions_conflict`, or `excluded_by_retention`. Break down 503s by reason before
deciding whether to inspect the snapshot gate, Convex claims, or delivery publication.
[Agent pipeline alerts](agent-conversation-analytics/runbook.md#alerts).

```apl
['cloudflare']
| where service == "agent-ingest" and event == "agent_ingest.upload_complete" and ['data.environment'] == "prod"
| extend status = toint(['data.status'])
| summarize uploads = count(), failures = countif(status >= 500)
| where uploads >= 20
| extend failurePct = 100.0 * failures / uploads
```

```apl
['cloudflare']
| where service == "agent-ingest" and event == "agent_ingest.upload_complete" and ['data.environment'] == "prod"
| where isnotempty(org_id)
| summarize uploads = count(), rateLimited = countif(['data.reason'] == "rate_limited") by org_id
| where uploads >= 20
| extend rateLimitedPct = 100.0 * rateLimited / uploads
```

```apl
['cloudflare']
| where service == "agent-ingest" and event == "agent_ingest.upload_complete" and ['data.environment'] == "prod"
| summarize uploads = count() by ['data.status'], ['data.reason']
| sort by uploads desc
```

## Snapshots and coordinator pressure

| Monitor                         | Lookback   | Trigger                                                                                                                  |
| ------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------ |
| Published snapshot timing, warn | 1 hour     | Per org, at least 3 timed publications and p95 drain ≥ 30 seconds, gate closure ≥ 120 seconds, or dirty age ≥ 10 minutes |
| Published snapshot timing, page | 1 hour     | Per org, at least 3 timed publications and p95 gate closure ≥ 240 seconds or dirty age ≥ 30 minutes                      |
| Drain lease expired, warn       | 15 minutes | Any expiration                                                                                                           |
| Drain lease expired, page       | 30 minutes | At least 2 expirations for one coordinator                                                                               |
| Copy retries, warn              | 15 minutes | At least 10 status checks or at least 2 recovery checks for one org and Copy                                             |
| Copy failures, warn             | 15 minutes | Any terminal Copy check with status `error`                                                                              |
| Capacity, warn                  | 15 minutes | At least 3 acquisitions rejected with both slots occupied                                                                |
| Capacity, page                  | 30 minutes | At least 12 acquisitions rejected with both slots occupied                                                               |
| Delivery pressure, warn         | 15 minutes | Any coordinator with ≥ 48 active deliveries                                                                              |
| Delivery pressure, page         | 15 minutes | At least 3 new reservations for one coordinator with ≥ 60 active deliveries                                              |
| Incomplete days, warn           | 15 minutes | Any occurrence                                                                                                           |
| Incomplete days, page           | 30 minutes | At least 3 incomplete days recorded for one coordinator                                                                  |
| Snapshot activity, digest       | 24 hours   | Counts by event and peak timings from the queries below                                                                  |

`gateDurationMs` covers the drain and snapshot phases. An expired drain never enters the snapshot
phase, so its gate and drain durations are equal and end at observed recovery. A publication that
started before the timing change can have null `drainDurationMs`. `dirtyAgeMs` starts when the
coordinator first schedules the outstanding dirty work, resets once publication clears all dirty
days, and retains the older timestamp while dirty days remain. `agent_snapshot.check` records every
consumed status or recovery check attempt, including unsuccessful lookups (`not_found`,
`unavailable`, `lookup_failed`), so `Copy retries, warn` sees retries even when recovery never
succeeds while `Copy failures, warn` matches only terminal `error` outcomes. Use the oldest dirty
work and any persisted Copy intent to guide recovery.
[Snapshot scheduling and recovery](agent-conversation-analytics/runbook.md#snapshot-scheduling-and-recovery).

```apl
['cloudflare']
| where service == "agent-consumer" and event == "agent_snapshot.published" and ['data.environment'] == "prod"
| where isnotnull(column_ifexists('data.drainDurationMs', long(null))) and isnotnull(column_ifexists('data.dirtyAgeMs', long(null)))
| summarize publications = count(),
    p95DrainMs = percentile(column_ifexists('data.drainDurationMs', long(null)), 95),
    p95GateMs = percentile(column_ifexists('data.gateDurationMs', long(null)), 95),
    p95DirtyMs = percentile(column_ifexists('data.dirtyAgeMs', long(null)), 95) by orgId = column_ifexists('data.orgId', string(null))
| where publications >= 3
```

```apl
['cloudflare']
| where service == "agent-consumer" and event == "agent_snapshot.drain_lease_expired" and ['data.environment'] == "prod"
| summarize expirations = count(), longestDrainMs = max(column_ifexists('data.drainDurationMs', long(null))),
    oldestDirtyMs = max(column_ifexists('data.dirtyAgeMs', long(null))) by coordinatorId = column_ifexists('data.coordinatorId', string(null))
```

```apl
['cloudflare']
| where service == "agent-consumer" and event == "agent_snapshot.check" and ['data.environment'] == "prod"
| summarize checks = count(), failed = countif(['data.status'] == "error"),
    maxStatusChecks = max(column_ifexists('data.statusChecks', long(null))), maxRecoveryChecks = max(column_ifexists('data.recoveryChecks', long(null)))
    by orgId = column_ifexists('data.orgId', string(null)),
    generation = column_ifexists('data.generation', long(null)), copyIndex = column_ifexists('data.copyIndex', long(null))
```

```apl
['cloudflare']
| where service == "agent-consumer" and event == "agent_snapshot.capacity_saturated" and ['data.environment'] == "prod"
| summarize denials = count(), peakActiveSlots = max(column_ifexists('data.activeSlots', long(null))) by ['data.reason']
| where ['data.reason'] == "all_slots_in_use"
```

```apl
['cloudflare']
| where service == "agent-consumer" and event == "agent_coordinator.active_deliveries_high" and ['data.environment'] == "prod"
| summarize samples = count(), nearCap = countif(column_ifexists('data.activeDeliveries', long(null)) >= 60),
    peakActive = max(column_ifexists('data.activeDeliveries', long(null))) by coordinatorId = column_ifexists('data.coordinatorId', string(null))
```

```apl
['cloudflare']
| where service == "agent-consumer" and event == "agent_coordinator.incomplete_days_present" and ['data.environment'] == "prod"
| summarize expiries = count(), peakIncompleteDays = max(column_ifexists('data.incompleteDays', long(null))) by coordinatorId = column_ifexists('data.coordinatorId', string(null))
```

## Proxy sweep and TraceBatcher health

| Monitor                           | Lookback   | Trigger                                                      |
| --------------------------------- | ---------- | ------------------------------------------------------------ |
| Eligible envelope age, warn       | 15 minutes | At least 2 completed sweeps and oldest envelope ≥ 15 minutes |
| Eligible envelope age, page       | 15 minutes | At least 2 completed sweeps and oldest envelope ≥ 60 minutes |
| Sweep failures, warn              | 15 minutes | Any failed sweep                                             |
| Sweep failures, page              | 15 minutes | At least 3 failed sweeps                                     |
| Sweep budget or throttles, digest | 24 hours   | Count partial sweeps and R2 throttles                        |
| TraceBatcher backlog, warn        | 15 minutes | A shard reports backlog ≥ 10 minutes in at least 2 samples   |
| TraceBatcher backlog, page        | 30 minutes | A shard reports backlog ≥ 30 minutes in at least 3 samples   |

Envelope age uses the R2 upload timestamp for objects eligible for requeue (at least five minutes
old). A zero means this run saw no eligible envelope. Each run covers the pages it reached, so a
resumed run gives a lower bound on the oldest envelope in the full prefix. Use partial runs and
`passAgeMs` to tell whether a sweep is keeping up. A failed sweep can log an age for the pages it
reached before failing.
[Proxy sweep limits](trace-delivery-recovery.md#proxy-recovery-sweep-limits) and
[Tinybird delivery](trace-delivery-recovery.md#tinybird-delivery).

```apl
['cloudflare']
| where service == "proxy" and event == "proxy.delivery_sweep_completed" and ['data.environment'] == "prod"
| summarize sweeps = count(), oldestMs = max(column_ifexists('data.oldestEnvelopeAgeMs', long(null))),
    throttles = sum(['data.throttles']), longestPassMs = max(['data.passAgeMs']),
    partialRuns = countif(['data.hasMore'] == true)
| where sweeps >= 2
```

```apl
['cloudflare']
| where service == "proxy" and event == "proxy.delivery_sweep_failed" and ['data.environment'] == "prod"
| summarize failures = count()
```

```apl
['cloudflare']
| where service == "proxy-consumer" and event == "consumer.trace_batcher_unhealthy" and ['data.environment'] == "prod"
| summarize warnSamples = countif(['data.backlogAgeMs'] >= 600000),
    pageSamples = countif(['data.backlogAgeMs'] >= 1800000),
    peakAgeMs = max(['data.backlogAgeMs']) by ['data.shardId']
```

## Durable Object SQLite size

Use decimal bytes. Compare each object with its own baseline. Schedule the growth warning daily,
with at least one sample in each of the two preceding 24-hour windows.

| Object                   | Warn                       | Page                                            | Growth warn                                   |
| ------------------------ | -------------------------- | ----------------------------------------------- | --------------------------------------------- |
| AgentDeliveryCoordinator | 100 MB (100,000,000 bytes) | Use delivery pressure and incomplete-day alarms | Daily peak by coordinator ID in the digest    |
| TraceBatcher, per shard  | 2 GB (2,000,000,000 bytes) | 5 GB (5,000,000,000 bytes)                      | Daily peak grows ≥ 200 MB (200,000,000 bytes) |
| AgentDeadLetters         | 2 GB (2,000,000,000 bytes) | 5 GB (5,000,000,000 bytes)                      | Daily peak grows ≥ 200 MB (200,000,000 bytes) |

For size warnings and pages, use a one-hour lookback and a single observed sample. For the daily
digest extend the lookback to 24 hours. AgentDeadLetters samples on preservation, including deduped
retries, and `blockedCount` counts records still blocked. Missing samples give no size or growth
reading. Include the peak blocked count in the digest and use the DLQ runbook for triage.
[Agent DLQ](agent-conversation-analytics/runbook.md#dlq).

```apl
['cloudflare']
| where service == "agent-consumer" and component == "agent-delivery-coordinator" and ['data.environment'] == "prod"
| where event in ("agent_snapshot.published", "agent_snapshot.drain_lease_expired", "agent_coordinator.active_deliveries_high", "agent_coordinator.incomplete_days_present")
| summarize peakBytes = max(column_ifexists('data.databaseSizeBytes', long(null))) by coordinatorId = column_ifexists('data.coordinatorId', string(null))
```

```apl
['cloudflare']
| where service == "agent-consumer" and event == "agent_dead_letters.preserved" and ['data.environment'] == "prod"
| summarize samples = count(), peakBytes = max(column_ifexists('data.databaseSizeBytes', long(null))),
    peakBlocked = max(column_ifexists('data.blockedCount', long(null)))
| where samples > 0
```

```apl
['cloudflare']
| where _time >= ago(48h)
| where service == "agent-consumer" and event == "agent_dead_letters.preserved" and ['data.environment'] == "prod"
| summarize currentSamples = countif(_time >= ago(24h)), previousSamples = countif(_time < ago(24h)),
    currentPeak = maxif(column_ifexists('data.databaseSizeBytes', long(null)), _time >= ago(24h)),
    previousPeak = maxif(column_ifexists('data.databaseSizeBytes', long(null)), _time < ago(24h))
| where currentSamples >= 1 and previousSamples >= 1
| extend growthBytes = currentPeak - previousPeak
| where growthBytes >= 200000000
```

Enable TraceBatcher size and growth thresholds on its per-shard health metric after
[TRA-430](https://linear.app/zaks-io/issue/TRA-430) ships the SQLite-size sample to Analytics
Engine. The existing Axiom health event supports the backlog monitor above. Use the size metric
per shard and the same sample guards when wiring its alarms.
[TraceBatcher reconciliation](trace-delivery-recovery.md#reconciliation).

## Convex claim and Cloudflare KV sync

Run every five minutes with a 30-minute lookback. Warn on at least two failed executions of a
function and page on at least five. Warn on p95 execution time ≥ 2 seconds and page at ≥ 5 seconds,
each with a minimum of 10 executions for that function. Use `guardedP95Ms` for the latency monitor and a 24-hour lookback for the digest of calls,
failures, and latency. A scheduled action can catch an error and report a successful
execution. Include the second query to warn on at least two matching error logs or page on five
over the same window.
[Agent pipeline runbook](agent-conversation-analytics/runbook.md#required-production-resources).

```apl
['convex']
| where ['convex.deployment_type'] == "prod" and ['convex.deployment_name'] == "laudable-bison-427"
| where ['data.topic'] == "function_execution"
| where ['data.function.path'] in (
    "POST /agent-ingest/claim-sessions",
    "agentSessionOwners:claimSessionsBatch",
    "integrations/cloudflare:syncSubscriptionToKV",
    "integrations/cloudflare:syncCollectorCredToKV",
    "integrations/cloudflare:deleteCollectorCredFromKV"
  )
| summarize calls = count(), failures = countif(['data.status'] == "failure"),
    p95ExecutionMs = percentile(['data.execution_time_ms'], 95) by ['data.function.path']
| extend guardedP95Ms = iff(calls >= 10, p95ExecutionMs, real(null))
```

```apl
['convex']
| where ['convex.deployment_type'] == "prod" and ['convex.deployment_name'] == "laudable-bison-427"
| where ['data.topic'] == "console" and ['data.log_level'] == "ERROR"
| where ['data.message'] contains "convex.cloudflare_sync_collector_cred_failed"
    or ['data.message'] contains "convex.cloudflare_delete_collector_cred_failed"
    or ['data.message'] contains "convex.cloudflare_sync_subscription_failed"
    or ['data.message'] contains "convex.cloudflare_collector_revocation_failed"
    or ['data.message'] contains "convex.cloudflare_kv_sync_failed"
| summarize errors = count() by ['data.function.path']
```

## Better Stack heartbeat for Axiom ingestion

Configure a Better Stack heartbeat with a five-minute expected interval and ten minutes of grace.
Run the following Axiom query every five minutes from a scheduler outside Axiom with a read-only
query token. Ping the heartbeat URL only when the query succeeds and returns `sweeps >= 1`.
Keep the URL and token in the scheduler's secret store. Use the production proxy sweep because it
runs every five minutes even when traffic is idle.

```apl
['cloudflare']
| where _time >= ago(10m)
| where service == "proxy" and event == "proxy.delivery_sweep_completed" and ['data.environment'] == "prod"
| summarize sweeps = count()
```

On a missed heartbeat, check the proxy's scheduled invocations in Cloudflare, then check the
Axiom destination, ingest errors and query token. A producer outage, ingestion delay, query failure
or stopped checker can each cause a missed ping. For setup and grace semantics, use
[Better Stack heartbeats](https://betterstack.com/docs/uptime/cron-and-heartbeat-monitor/).
For producer recovery, see the [proxy sweep runbook](trace-delivery-recovery.md#proxy-recovery-sweep-limits).

## Query cost and rollout

Use the monitor lookback as Axiom's query time range. Filter on dataset, service, event and
environment before aggregating. Group by org, coordinator or shard only when the alert needs that
identity. Keep 24- and 48-hour queries on the daily schedule, and use a narrow time range when
drilling into an incident. Separate digest queries from paging queries so a wide report does not
run every five minutes. Check the data scanned in Axiom after setup.

Before routing alerts:

1. Set the GitHub `Production` environment secret `AXIOM_TOKEN` to a token with ingest access to
   the `cloudflare` dataset. The production deploy binds it to `trace-flow-agent-ingest` and
   `trace-flow-agent-consumer` with the Worker version (see
   [Worker secrets and deploy vars](agent-conversation-analytics/runbook.md#worker-secrets-and-deploy-vars)).
   Without `AXIOM_TOKEN`, `@trace-flow/logging` cannot ship structured `service` / `event` /
   `data.environment` rows to Axiom and all agent-pipeline monitors above will return zero rows.
2. Run each query against a populated production window after deployment.
3. Confirm that the observed source records have the fields the monitor needs, check how the chosen
   notification channel renders grouped results, and verify that the heartbeat misses a ping when the
   query has no result. Links for incident response are in each section.
