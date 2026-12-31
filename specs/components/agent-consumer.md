# Agent Consumer Worker

The Agent Consumer Worker resolves encrypted agent deliveries, prices message facts once, writes
versioned canonical facts, and publishes bounded snapshots used by `/app/agents`.

Agent analytics is still not production-ready until the gates in
`docs/guides/agent-conversation-analytics/ROADMAP.md` are complete.

The `AgentIngestion.acceptDeliveries` RPC reuses or stages encrypted R2 objects, registers
their receipts and sends compact queue references before acknowledging the group to Agent Ingest.
While a receipt is live, a retry reuses its revision and expiry. Completion removes the
ciphertext, and the receipt expires on its original deadline. A submission after expiry can
create a new delivery. If only some members of a group register, each receipt alarm recovers
its own delivery. Reserved members can reach the queue while other members wait for capacity.

## What it does

1. Receives `AgentDeliveryReference` messages from `agent-ingest-{env}`.
2. Loads and validates each tenant-bound encrypted R2 delivery.
3. Prices Agent Message facts using the shared `MODEL_PRICING` KV catalog. A model without its own
   record is looked up in the published OpenRouter catalog, for Anthropic, OpenAI and Meta models only.
4. Stores an immutable encrypted row plan for retries.
5. Acquires an organization write permit and writes versioned facts to Tinybird.
6. Reconciles uncertain writes through delivery receipts.
7. Marks affected dates dirty and schedules snapshot work.
8. Acknowledges a reference only after its delivery completes.

`TraceRecovery.removeCopiedFacts` lets an operator delete an explicit list of copied Claude facts. The
request becomes a delivery with its own revision. Under the write permit it verifies that every copy
has a live matching original, and the coordinator confirms that no recent removal took that original
and that the day received no upload in the last 15 minutes. It then writes only tombstones. A failed
check deletes nothing and completes, so it cannot block uploads.

`TraceRecovery.repriceMessages` lets an operator price messages that were stored without a cost, using
rates in the request. Each delivery covers up to 200 live messages of one day, source and model, and
rewrites only those whose cost is still null. The coordinator refuses it after a recent upload to the
day, or when it names a message that was recently removed or priced by another request.

The separate snapshot queue runs bounded Copy jobs. A manifest publishes captured dates only after
all nine snapshot targets succeed. Product endpoints read the latest published generation per date.

## Durable Objects

- `AgentDelivery` retains bounded delivery receipt metadata and retry progress.
- `AgentDeliveryCoordinator` assigns monotonically increasing revisions, serializes canonical writes,
  tracks dirty dates, and coordinates snapshot publication.
- `SnapshotCapacity` admits at most two snapshot generations globally.
- `AgentDeadLetters` preserves agent DLQ payloads in the shared `__dlq__` instance. Recovery uses
  shardId `"__dlq__"` and `retire-dead-letter` to resolve records while retaining their payloads.

Organization erasure fences new work, waits for admitted writes and Copy intents to settle, and
clears delivery buffers and matching shared dead letters. The organization coordinator retains its
permanent erasure fence. The retirement migration permanently deletes the old fact-ledger class and
all its storage; no legacy records are carried into the new dead-letter store.

## Bindings

| Binding                              | Type           | Purpose                                          |
| ------------------------------------ | -------------- | ------------------------------------------------ |
| `AGENT_QUEUE`                        | Queue          | Agent delivery references                        |
| `AGENT_SNAPSHOT_QUEUE`               | Queue          | Snapshot work                                    |
| `AGENT_DELIVERIES`                   | R2             | Encrypted delivery buffers and row plans         |
| `MODEL_PRICING`                      | KV             | Shared model pricing catalog                     |
| `AGENT_DELIVERY`                     | Durable Object | Delivery receipts and retry progress             |
| `AGENT_DELIVERY_COORDINATOR`         | Durable Object | Organization revisions and snapshots             |
| `AGENT_SNAPSHOT_CAPACITY`            | Durable Object | Global snapshot admission                        |
| `AGENT_DEAD_LETTERS`                 | Durable Object | Shared dead-letter preservation and recovery     |
| `TINYBIRD_TOKEN`                     | Secret         | Tinybird Events API append token                 |
| `TINYBIRD_AGENT_DELIVERY_READ_TOKEN` | Secret         | Identity, receipt, removal and repricing lookups |
| `TINYBIRD_AGENT_SNAPSHOT_TOKEN`      | Secret         | Snapshot Copy starts, discovery, and manifests   |
| `TINYBIRD_AGENT_SNAPSHOT_JOBS_TOKEN` | Secret         | Copy job status reads                            |
| `TINYBIRD_HOST`                      | Variable       | Tinybird regional API host                       |
| `BODY_ENCRYPTION_ROOT_KEY`           | Secret         | Delivery encryption                              |
| `SENTRY_DSN`                         | Secret         | Error monitoring                                 |

## Failure semantics

- A non-reference message on the ingest queue logs `agent_consumer.message_off_contract`, reports a
  Sentry error, and retries until it dead-letters. The consumer does not acknowledge it.
- Invalid delivery references and dispatch failures retry.
- Pricing misses leave `cost_usd` null when usage or pricing coverage is insufficient.
- A failed pricing read fails the delivery, so its retry can still price the messages.
- Ambiguous Tinybird outcomes require receipt reconciliation before another insert.
- Expired uncertain deliveries leave affected dates incomplete, preventing partial publication.
- DLQ payloads are preserved before acknowledgement. Preservation failures retry; erased-organization
  messages are discarded. Agent dead letters support inspection and explicit retirement, not replay.

## Key files

- `apps/agent-consumer/src/index.ts`: Queue handler and service entrypoints
- `apps/agent-consumer/src/delivery-queue.ts`: Delivery dispatch and queue contract guard
- `apps/agent-consumer/src/agent-delivery.ts`: Delivery receipts and retry coordination
- `apps/agent-consumer/src/agent-delivery-coordinator.ts`: Organization write and snapshot coordination
- `apps/agent-consumer/src/delivery-rows.ts`: Immutable priced row plans
- `apps/agent-consumer/src/fact-removal.ts`: Operator removal of copied facts
- `apps/agent-consumer/src/fact-copy-match.ts`: Proof that two facts are the same event
- `apps/agent-consumer/src/message-repricing.ts`: Operator pricing of messages stored without a cost
- `apps/agent-consumer/src/repriced-messages.ts`: Messages that were just priced, or cannot be
- `apps/agent-consumer/src/operator-request.ts`: Validation and identity shared by operator requests
- `apps/agent-consumer/src/pricing.ts`: Model-cost lookup and calculation
- `packages/pricing/src/openrouter-pricing.ts`: OpenRouter catalog lookup shared with the Proxy Consumer
- `apps/agent-consumer/src/rows.ts`: Tinybird row mapping
- `apps/agent-consumer/src/dead-letters.ts`: Shared dead-letter preservation and recovery
