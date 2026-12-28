# Trace delivery and recovery

## Acceptance boundary

The proxy stores a complete delivery envelope in R2 under `trace-deliveries/` before
acknowledging successful capture. The envelope holds the trace metadata and, when body
storage is enabled, the already encrypted Body Object. Queue messages contain a small
reference to that envelope. OTLP exports therefore do not have to fit inside a queue
message. OTLP returns a retryable 503 when durable intake fails, including temporary
usage-check failures.

The proxy's scheduled sweep republishes pending references. Queue failure after the
R2 write cannot discard an accepted envelope. OTLP requests that write an envelope
in parallel with the usage check store it under a separate provisional key prefix
(`trace-deliveries/provisional-{namespace}-{uuid}`) with `customMetadata`
(`provisional: '1'`, `orgId`) while `UsageTracker` atomically records that key in its
`provisional_deliveries` SQLite table and returns `provisionalAccepted: true` if and only if
quota allows the export. Placing provisional envelopes under `trace-deliveries/provisional-` keeps them compatible with the
existing consumer (`trace-deliveries/` prefix) and R2 lifecycle guard while keeping them invisible
to a rolled-back sweep that scans only `trace-deliveries/{namespace}-`. During a rolling deploy
against a pre-upgrade `UsageTracker` (which omits `provisionalAccepted: true`), or if a slow
provisional R2 write approaches or exceeds the 5-minute safe margin before `UsageTracker`'s
10-minute alarm GC window, the OTLP handler falls back to persisting a preallocated committed
envelope (`trace-deliveries/{namespace}-{uuid}`) before returning 200 and discards the stale
provisional object in the background (if that fallback `put` errors after committing, the handler
deletes the preallocated committed key with bounded retries before returning 503).

**Cutover and rollback rules:**

- **Forward cutover:** Pre-upgrade proxy isolates wrote provisional OTLP envelopes under plain
  `trace-deliveries/{namespace}-{uuid}` keys without `customMetadata`, which are indistinguishable
  from committed envelopes. A short quiet metric window alone does not prove rejected legacy
  envelopes are absent if an older backlog delayed recovery. To confirm zero legacy rejected
  envelopes remain, stop pre-upgrade writers (completing the Worker cutover) and drain existing
  `trace-deliveries/{namespace}-` objects — or confirm zero `otlp.provisional_delivery_discard_failed`
  events back to the oldest surviving object's `uploaded` timestamp. Once upgraded isolates serve
  traffic, every new provisional OTLP write uses `trace-deliveries/provisional-{namespace}-`.
- **Proxy rollback:** Because `trace-deliveries/provisional-{namespace}-` is invisible to the
  previous sweep, rolling back `apps/proxy` keeps rejected provisional exports strictly unrecorded
  (fail closed). The explicit tradeoff is that any accepted provisional export whose immediate
  `REQUEST_QUEUE.send` also failed just before rollback remains safely durable in R2 (never
  deleted or expired; `UsageTracker` retains its acceptance row while it exists in R2) until a
  forward-compatible sweep runs again. Inspect or drain `trace-deliveries/provisional-{namespace}-`
  before initiating a proxy rollback if immediate queue publication had errors.

Confirmed billing or quota denials never write a `provisional_deliveries` row; they discard the
provisional object in `waitUntil`, and even if deletion fails or `waitUntil` is canceled, the
sweep verifies aged provisional objects against `UsageTracker` and deletes unaccepted objects
without ever enqueueing them. On rare ambiguous 503 failures (for example, an R2 `put` timeout
after writing or a `UsageTracker` RPC response drop after commit), the handler attempts R2 deletion
(even when the `put` promise rejected) and awaits bounded-retry revocation (up to 3 attempts)
before returning 503. Only a simultaneous failure of both R2 delete and `UsageTracker` revocation
across all retries — or hard isolate termination after both `R2.put` and `UsageTracker` already
committed an authorized export — can leave both behind for sweep replay, in which case
`TraceBatcher` deduplicates exact retries. `UsageTracker`'s alarm prunes accepted keys only after
`STORAGE.head` confirms the envelope is gone from R2, so accepted exports retain recovery
eligibility across prolonged outages. Each environment sweeps its own committed and provisional
prefixes, including dev and preview when they share a bucket. The consumer copies the encrypted
Body Object to `bodies/{requestId}` (or `bodies-unlimited/{orgId}/{requestId}` for the Unlimited tier), stages metadata in its Durable Object, and
only then removes the envelope. Repeated references are safe after that handoff.
Bodies stay encrypted while awaiting recovery; `omitBody` deliveries contain no Body
Object. The consumer does not need the body decryption key.

Interrupted proxy streams produce failure transactions with whatever was captured.
Successful response completion waits for durable intake. If storage never accepts a
write, the proxy cannot promise recovery: the response fails instead of claiming a
successful capture. Client disconnection, process termination before durable intake,
and capture size limits remain real boundaries. This is not an unconditional promise
that every byte sent to the proxy survives every failure.

R2 body expiration may apply only to `bodies/`. Production has no such rule and keeps those bodies
too. Unlimited bodies in `bodies-unlimited/` and pending deliveries must not have an expiration rule.
Deployment runs `scripts/setup-r2-lifecycle.ts` for the exact target
bucket before enabling delivery references and deploys the consumer before the proxy.
The script narrows the old managed whole-bucket expiration rule when present, preserves
unrelated lifecycle rules, and refuses a conflicting expiration rule that would remove
permanent bodies or pending deliveries. It does not introduce a new expiration policy where none existed.

Do not roll the consumer back to a version that cannot read delivery references while
the queue or outbox still contains them. A proxy rollback can stop producing new
references, but the compatible consumer must finish existing deliveries.

## Proxy recovery sweep limits

The five-minute cron invokes one `TraceDeliverySweep` Durable Object per producer
namespace. An in-flight guard skips overlapping calls. Each run executes two independent
checkpointed passes:

1. **Committed pass (`trace-deliveries/{namespace}-`, checkpoint `position`):** scans at most ten
   pages of up to 1,000 envelopes without calling `UsageTracker`.
2. **Provisional pass (`trace-deliveries/provisional-{namespace}-`, checkpoint
   `provisional_position`):** runs with the remaining 30-second elapsed-time budget, scans pages
   of up to 100 envelopes with `include: ['customMetadata']`, and enforces a hard 600-subrequest
   ceiling (`stopReason=subrequest_budget`) by checking worst-case page cost including listing
   retries (`4 + pageSize * 2 + ceil(pageSize / 100) = 205`) before listing each additional page so
   a multi-org backlog never exceeds Worker subrequest limits.

Both passes check the 30-second elapsed-time budget between pages; the current page and its
bounded listing retries finish before stopping. If a committed pass exhausts the 30-second budget
before the provisional pass can run, the coordinator records `prefer_provisional_next` so the next
cron runs provisional recovery first with a reserved 15-second budget and then still advances
committed recovery, preventing a sustained committed backlog from starving provisional exports.
Recovery references use Queue `sendBatch` in groups of up to 100 messages: up to 100 batch calls
for the committed pass (10 pages × 1,000 / 100) and up to 10 for the provisional pass (at most 10
pages × 100 / 100, further bounded by the 600-subrequest ceiling), for a combined maximum of 110
batch calls per run. See the
[Queues batch limits](https://developers.cloudflare.com/queues/configuration/javascript-apis/#queue).

After every fully published page, the coordinator durably saves the last scanned
key. Subsequent runs use R2 `startAfter`, so progress survives a restart and consumer
deletion of that key. A complete pass clears the position and the next cron starts
from the beginning. Keys inserted before the saved position, and envelopes that
were too young when scanned, are considered on the next pass. Large backlogs
therefore increase recovery latency; `passAgeMs` exposes that delay. The retained
envelopes remain the source of truth, with no recovery expiration.

A failed queue batch stops the pass without advancing that page's position. The
next cron retries the page; successful earlier batches may be published again.
Consumers already deduplicate those references. The sweep never deletes a committed
or accepted envelope or changes the consumer acknowledgement boundary; the provisional
pass deletes only unaccepted provisional OTLP envelopes after `UsageTracker` confirms they were
not accepted (or when required provisional metadata is missing). `UsageTracker` failures are
isolated per organization: a failing organization's provisional envelopes stay untouched in R2
(neither enqueued nor deleted, counted in `provisionalCheckFailures`) while healthy organizations
on the same page, later pages, and the committed pass continue recovering without stalling.

`proxy.delivery_sweep_completed` and `proxy.delivery_sweep_failed` report the committed pass
(`environment`, `pages`, `listAttempts`, `throttles`, `scanned`, `enqueued`, `queueBatchAttempts`,
`enqueueFailures`, `latencyMs`, `passAgeMs`, `resumed`, `hasMore`, and `stopReason`).
`proxy.provisional_delivery_sweep_completed` and `proxy.provisional_delivery_sweep_failed` report
the provisional pass with the same core fields plus `provisionalDiscarded`,
`provisionalDiscardFailures`, `provisionalCheckFailures`, and `subrequests`. `enqueueFailures`
counts rejected batch calls; an uncertain failed publication is not counted as confirmed
`enqueued`. A bounded run has `stopReason=page_limit`, `time_budget`, or `subrequest_budget` and
`hasMore=true`; it is a successful partial scan. `proxy.delivery_sweep_skipped` records
`reason=already_running`.

For a recurring R2 throttle, compare `listAttempts` and `throttles` against `pages`
in the same environment. Rising `passAgeMs`, repeated partial scans, queue failures,
`provisionalCheckFailures`, or overlap skips need investigation even when ordinary request
processing succeeds. The baseline empty scan is two R2 listings (one committed, one provisional)
every five minutes. This change bounds outage recovery work; it does not establish why R2
throttled a low-volume listing or replace the outbox with a delivery index.

## Tinybird delivery

Both consumers use `wait=true` and require HTTP 200 with a receipt confirming every
row and zero quarantined rows. HTTP 202 is not a database acknowledgement. See the
[Tinybird Events API](https://www.tinybird.co/docs/api-reference/events-api).

Before attempting an insert, the proxy batcher persists an in-flight recovery record.
Only 429 and 503 are automatically retryable, because Tinybird documents those responses
as having inserted no rows. Timeouts, malformed receipts, partial ingestion, and other
ambiguous outcomes remain in durable proxy recovery storage. They are not blindly resent
to a non-idempotent endpoint.

A consumer deploy resets busy Durable Objects. A proxy insert in flight at that moment
is retained as `uncertain` with `reason=worker_restarted_with_in_flight_insert`, whether
or not Tinybird committed it. Cloudflare can also retire an instance mid-request, so the
stored reason may hide the real response, such as a 520. Reconcile these records like
any other uncertain proxy insert.

Proxy recovery records retain rejected and uncertain payloads and outcomes without
blocking later healthy work. Changed content under an existing proxy span identity is
retained as a repair record because an ordinary append would corrupt aggregate counts.
Agent deliveries write versioned canonical facts and reconcile uncertain writes
through delivery receipts. Agent snapshots publish only after all captured dates succeed.
Both pipelines preserve DLQ messages instead of relying on finite queue retention.
Proxy dead letters support replay; agent dead letters support explicit retirement only.

If DLQ preservation itself fails, the message remains unacknowledged. Agent delivery
preservation reports the original exception at fatal level with `operation=dlq_preserve`.
Its first retry waits 60 seconds, then delays double up to four hours. This
[attempt-based backoff](https://developers.cloudflare.com/queues/configuration/batching-retries/#apply-a-backoff-algorithm)
recovers brief failures quickly while retaining a long retry window during outages.
Proxy delivery preservation emits a fatal `dead_letter_preservation_failed` event
and uses the configured four-hour retry delay. Both DLQ consumers allow 100 retries.
Until preservation succeeds, proxy and agent DLQ messages remain subject to
[Cloudflare queue retention](https://developers.cloudflare.com/queues/platform/limits/).
An outage lasting through that retention window can still lose those messages;
new proxy deliveries retain their R2 envelope independently. Treat preservation
failures as incidents, not ordinary Tinybird backlog.

## Operator access

Consumers expose `TraceRecovery` as a private Workers service entrypoint, not a public
HTTP endpoint. The local operator tool connects to it through authenticated Wrangler
[remote service bindings](https://developers.cloudflare.com/workers/local-development/).
It needs Cloudflare access to the target account. No new application secret is needed.

Start the tool against dev:

```sh
bunx wrangler dev --config scripts/ingest-recovery/wrangler.jsonc --ip 127.0.0.1 --port 8799
```

Use `--env production` only with production approval. `--env preview` connects to the
proxy preview consumer; the agent pipeline has no separate preview consumer. This
tool is for local use and must not be deployed. Its HTTP handler rejects browser
origins and non-local hosts.

Create a local JSON request file:

```json
{
  "pipeline": "proxy",
  "shardId": "0",
  "options": { "limit": 20, "state": "blocked" }
}
```

Proxy shard IDs are decimal shard numbers. For `"pipeline": "agent"`, use the
Organization ID for delivery and snapshot inspection. Agent DLQ records live
in the shared `AgentDeadLetters` store. Its instance name and the only accepted recovery shardId
are `"__dlq__"`; organization IDs are rejected by agent `listRecovery` and `reconcileRecovery`. Resolve
an agent dead letter with `retire-dead-letter` after investigating its payload. Agent
dead letters cannot be replayed through this service.
Fetch records into a protected local file, not logs or chat:

```sh
umask 077
curl --fail-with-body -H 'Content-Type: application/json' \
  --data-binary @recovery-request.json \
  http://127.0.0.1:8799/listRecovery > recovery-records.json
```

Follow `nextAfterId` using `options.afterId` until it is null. Payloads are complete
and can contain private analytics metadata. Keep the files private.
Proxy pages return every recovery kind; filter on each record's `kind` locally. Agent pages contain
only `dlq` records. Count, byte,
state, and cursor bounds apply to every page.

## Reconciliation

For proxy insert recovery, use the Tinybird console to verify the exact target
datasource and every identity in the recovery payload. A missing HTTP response is not
proof of a missing write.
Proxy recovery rows use the internal flat `Events.*` and `Links.*` fields; the insert
transport nests those fields for Tinybird. Their analytics identifiers match the
submitted rows, including when replaying legacy credentials.

- If every row is already present with the expected content, use `confirm-written`.
- If no row was written, fix the rejection first, then use `confirm-not-written` to
  release the original rows for delivery.
- If some rows were written, repair only the missing rows and affected materializations
  before confirming the whole payload written. Do not replay the full batch.
- For a changed-content repair, `retain-original` explicitly accepts the stored version.
  If the correction should replace it, rebuild the affected analytical data from the
  retained payload first. An append cannot safely replace previously aggregated facts.
- For a DLQ record that must not be replayed, use `retire-dead-letter`. The record
  stays as a resolved audit entry with its payload; nothing is written to Tinybird.
  Prefer it when replay would write rows that are no longer valid, such as messages
  older than the retention columns, which would default `RetentionExpiresAt` to 0 and
  feed materialized rollups while the rows expire immediately.

Example reconciliation request:

```json
{
  "pipeline": "proxy",
  "shardId": "0",
  "confirm": "apply-recovery",
  "options": {
    "recoveryId": 12,
    "action": "confirm-not-written",
    "reason": "Verified all payload identities absent after repairing the schema"
  }
}
```

POST it to `/reconcileRecovery`. The reason and resolution are retained for audit.
For the proxy pipeline only, replay a DLQ record by posting the same shape without
`action` to `/replayDlq` after fixing the underlying failure. A failed replay remains
blocked. Do not repeatedly replay unchanged malformed messages. The agent pipeline
offers `listRecovery`, `reconcileRecovery`, `inspectDeliveryStatus`, `resumeSnapshot`,
`checkFactRemoval`, and `removeCopiedFacts` (see the
[agent runbook](agent-conversation-analytics/runbook.md#removing-copied-facts)); it rejects `/replayDlq`. All mutations require `"confirm": "apply-recovery"`.

Inspect blocked recovery counts even when the normal queue is draining. A healthy
queue depth does not mean all historical deliveries were committed. Never delete
pending outbox or recovery records as cleanup.

## Unlimited-tier bodies

Granting the Unlimited tier affects only bodies captured afterward. To protect an
organization's existing bodies from any later expiration rule, copy them to the permanent prefix. Use
the operator tool with the Organization ID as `shardId`:

```json
{
  "pipeline": "proxy",
  "shardId": "<organization ID>",
  "confirm": "apply-recovery",
  "options": {}
}
```

POST it to `/keepOrganizationBodies`, then repeat with `options.cursor` set to the returned
`nextCursor` until it is null. Originals are left in place, and repeating a page is safe.

Nothing removes `bodies-unlimited/{orgId}/` automatically. To remove it, POST the same request to
`/purgeOrganizationKeptBodies` until it returns `"complete": true`. This permanently deletes every
body under the prefix, however recent.

- **When an organization is deleted:** purge at least a day after the deletion finishes, once the
  consumer has no pending deliveries. A request that was still streaming, or a Proxy that cached the
  old tier, can write a body after the deletion.
- **When an organization moves to Hobby or Pro:** wait 30 days before purging. The new tier can still
  read recent bodies, and they have no other copy. Raw API hides older ones in the meantime.

## Collector replay

Claude and Codex parser upgrades reparse previously known local transcripts, including
Codex `archived_sessions`. New history still follows the selected import window. An
explicit `trace-flow sync --since 1y --replay` resends Claude, Codex, and Cursor facts
while preserving the local cursor evidence. Cursor snapshots include committed SQLite
WAL records and retained messages without session headers. Content hashes detect edits
even when message counts and creation timestamps stay unchanged; existing cursors
without a hash trigger one reparse. Set the collector endpoints to dev for
verification. Running that command against a saved production connection requires
production approval. It does not prove that an asynchronously accepted fact reached
Tinybird; compare persisted identities afterward.
