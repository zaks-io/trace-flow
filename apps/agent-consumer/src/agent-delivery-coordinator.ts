import {
  DURABLE_OBJECT_IGNORED_SPANS,
  sentryRequestPrivacy,
} from '@trace-flow/utils/sentry-tracing';
import { abandonUnstartedSnapshotCopy, type ResumeSnapshotInput } from './snapshot-recovery';
import {
  initializeSnapshotChecks,
  snapshotDrainDuration,
  snapshotStartedAt,
  startSnapshotCheck,
  clearSnapshotCheck,
  prepareSnapshotCheck,
  requireSnapshotRecovery,
  resumeSnapshotChecks,
} from './snapshot-checks';
import {
  clearSnapshotFailure,
  initializeSnapshotFailure,
  readSnapshotFailure,
  recordSnapshotFailure,
} from './snapshot-failure';
import {
  claimFactRemoval,
  clearRemovedFacts,
  initializeRemovedFacts,
  recentUploadRefusal,
  recordDayUploads,
  type FactRemovalClaim,
  type FactRemovalRefusal,
} from './removed-facts';
import * as Sentry from '@sentry/cloudflare';
import {
  clearRecentFactWrites,
  initializeRecentFactWrites,
  markRecentWritesUncertain,
  readRecentFactWrites,
  recordRecentFactWrites,
  type FactIdentities,
  type RecentFactWrites,
  type WrittenFact,
} from './recent-fact-writes';
import { recordSnapshotProducer, snapshotProducerHeaders } from './snapshot-tracing';
import { TRACE_FLOW_PROPAGATION_TARGETS } from '@trace-flow/utils/sentry-tracing';
import { DurableObject } from 'cloudflare:workers';
import { axiomConfigFromEnv, createLogger, type AxiomEnvLike } from '@trace-flow/logging';
import type { AgentSnapshotQueueMessage } from '@trace-flow/types';
import {
  publishAgentSnapshot,
  readSnapshotSchedule,
  scheduleAgentSnapshot,
  scheduleAgentSnapshotContinuation,
} from './snapshot-schedule';
import {
  AgentDeliveryCoordinatorRetryableError,
  MAX_ACTIVE_AGENT_DELIVERIES,
  type AgentDirtyDayLink,
  type AgentDeliveryCoordinatorStats,
  type AgentDeliveryReservation,
  type ReserveAgentDeliveryInput,
  type SnapshotGroupingVersion,
  validateSnapshotGroupingVersion,
} from './agent-delivery-coordinator-contract';
import {
  assertDirtyDayCapacity,
  assertMatchingReservation,
  earliestDeliveryId,
  requireReservation,
  requireStoredReservation,
  toDeliveryReservation,
} from './agent-delivery-reservations';
import {
  countRows,
  deleteReservation,
  findReservation,
  initializeCoordinatorSchema,
  insertReservation,
  markDirtyDays,
  pruneRetainedDayMetadata,
  readCoordinatorState,
  readDeliveryDays,
  replaceDeliveryDays,
} from './agent-delivery-coordinator-storage';
import {
  assertExactKeys,
  assertNewReservationWindow,
  assertRetainedDaySet,
  sameStrings,
  validateDaySet,
  validateDeliveryPlanDays,
  validateDeliveryId,
  validateGenerationInput,
  validatePayloadSha256,
  validateReservationInput,
} from './agent-delivery-coordinator-validation';
import { linkDirtyDays as persistDirtyDayLinks } from './agent-delivery-dirty-graph';
import {
  assertAgentSnapshotActive,
  beginAgentSnapshot,
  failAgentSnapshot,
  finishAgentSnapshot,
  recoverExpiredSnapshotGate,
  requestAgentSnapshot,
} from './agent-delivery-snapshots';
import {
  agentIngestionErasureStarted,
  attachSnapshotCopyJob,
  beginAgentIngestionErasure,
  initializeAgentIngestionErasure,
  listSnapshotCopyIntents,
  readAgentIngestionErasureState,
  recordSnapshotCopyIntent,
  rejectSnapshotCopyIntent,
  settleSnapshotCopyIntent,
  type AgentSnapshotCopyIntent,
} from './agent-ingestion-erasure';
import {
  advanceSnapshotCopyCursor,
  assertAgentSnapshotClaim,
  assertSnapshotCopyCursor,
  claimAgentSnapshot,
  initializeAgentSnapshotProgress,
  prepareSnapshotManifest,
  releaseAgentSnapshotClaim,
  renewAgentSnapshotClaim,
  validateSnapshotClaimId,
} from './agent-snapshot-progress';
import { sentryTracesSampleRate } from '@trace-flow/utils';

export * from './agent-delivery-coordinator-contract';
export * from './agent-ingestion-erasure';

export interface AgentDeliveryCoordinatorEnv extends AxiomEnvLike {
  AGENT_SNAPSHOT_QUEUE: Queue<AgentSnapshotQueueMessage>;
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  CF_VERSION_METADATA?: { id: string };
}

const HIGH_ACTIVE_DELIVERIES = 48;

class AgentDeliveryCoordinatorBase extends DurableObject<AgentDeliveryCoordinatorEnv> {
  constructor(state: DurableObjectState, env: AgentDeliveryCoordinatorEnv) {
    super(state, env);
    initializeCoordinatorSchema(this.ctx.storage);
    initializeAgentIngestionErasure(this.ctx.storage);
    initializeAgentSnapshotProgress(this.ctx.storage);
    initializeSnapshotChecks(this.ctx.storage);
    initializeSnapshotFailure(this.ctx.storage);
    initializeRemovedFacts(this.ctx.storage);
    initializeRecentFactWrites(this.ctx.storage);
    // Older versions could reopen a clean gate before the alarm cleared its dirty timestamp.
    if (
      this.ctx.storage.kv.get('snapshot_dirty_since_ms') !== undefined &&
      countRows(this.ctx.storage, 'dirty_days') === 0
    ) {
      this.ctx.storage.kv.delete('snapshot_dirty_since_ms');
    }
  }

  reserve(input: ReserveAgentDeliveryInput): {
    status: 'reserved' | 'existing';
    deliverySequence: number;
  } | null {
    const reservation = validateReservationInput(input);
    const now = Date.now();
    recoverExpiredSnapshotGate(this.ctx.storage, now, this.logDrainExpiration);
    this.ctx.storage.transactionSync(() => pruneRetainedDayMetadata(this.ctx.storage, now));
    let activeAfterReserve = 0;
    const result = this.ctx.storage.transactionSync(() => {
      const existing = findReservation(this.ctx.storage, reservation.deliveryId);
      if (existing) {
        assertMatchingReservation(this.ctx.storage, existing, reservation);
        return { status: 'existing' as const, deliverySequence: existing.delivery_sequence };
      }
      this.assertIngestionNotErasing();
      assertNewReservationWindow(reservation, now);
      const state = readCoordinatorState(this.ctx.storage);
      if (state.gate_phase !== 'open') {
        return null;
      }
      const activeDeliveries = countRows(this.ctx.storage, 'active_deliveries');
      if (activeDeliveries >= MAX_ACTIVE_AGENT_DELIVERIES) {
        return null;
      }
      if (state.last_delivery_sequence >= Number.MAX_SAFE_INTEGER) {
        throw new Error('delivery sequence exhausted');
      }

      const deliverySequence = state.last_delivery_sequence + 1;
      insertReservation(this.ctx.storage, reservation, deliverySequence);
      assertDirtyDayCapacity(this.ctx.storage);
      this.ctx.storage.sql.exec(
        'UPDATE coordinator_state SET last_delivery_sequence = ? WHERE singleton = 1',
        deliverySequence,
      );
      activeAfterReserve = activeDeliveries + 1;
      return { status: 'reserved' as const, deliverySequence };
    });
    if (activeAfterReserve >= HIGH_ACTIVE_DELIVERIES) {
      this.logCoordinatorWarning('agent_coordinator.active_deliveries_high', {
        activeDeliveries: activeAfterReserve,
        databaseSizeBytes: this.ctx.storage.sql.databaseSize,
      });
    }
    return result;
  }

  getReservation(input: { deliveryId: string }): AgentDeliveryReservation | null {
    assertExactKeys(input, ['deliveryId'], 'get reservation');
    const stored = findReservation(this.ctx.storage, validateDeliveryId(input.deliveryId));
    return stored ? toDeliveryReservation(this.ctx.storage, stored) : null;
  }

  getNextDelivery(): AgentDeliveryReservation | null {
    if (countRows(this.ctx.storage, 'active_deliveries') === 0) return null;
    const id = earliestDeliveryId(this.ctx.storage);
    const stored = findReservation(this.ctx.storage, id);
    if (!stored) throw new Error('Next delivery reservation is missing');
    return toDeliveryReservation(this.ctx.storage, stored);
  }

  acquireWrite(input: { deliveryId: string; payloadSha256: string }): boolean {
    const reservation = requireReservation(this.ctx.storage, input, 'acquire write');
    if (Date.now() >= reservation.expires_at_ms) throw new Error('active delivery has expired');
    return earliestDeliveryId(this.ctx.storage) === reservation.delivery_id;
  }

  replaceDirtyDays(input: { deliveryId: string; payloadSha256: string; dirtyDays: string[] }): {
    dirtyDays: string[];
  } {
    assertExactKeys(input, ['deliveryId', 'dirtyDays', 'payloadSha256'], 'replace dirty days');
    const deliveryId = validateDeliveryId(input.deliveryId);
    const payloadSha256 = validatePayloadSha256(input.payloadSha256);
    const dirtyDays = validateDeliveryPlanDays(input.dirtyDays);
    const now = Date.now();
    assertRetainedDaySet(dirtyDays, now);
    return this.ctx.storage.transactionSync(() => {
      const reservation = requireStoredReservation(this.ctx.storage, deliveryId, payloadSha256);
      if (now >= reservation.expires_at_ms) throw new Error('active delivery has expired');
      if (earliestDeliveryId(this.ctx.storage) !== reservation.delivery_id) {
        throw new AgentDeliveryCoordinatorRetryableError(
          'active delivery does not hold write permit',
        );
      }
      replaceDeliveryDays(this.ctx.storage, deliveryId, dirtyDays);
      assertDirtyDayCapacity(this.ctx.storage);
      return { dirtyDays: readDeliveryDays(this.ctx.storage, deliveryId) };
    });
  }

  /** Whether uploads to this day are too recent to trust a lookup. Records nothing. */
  checkRecentUpload(input: { day: string }): FactRemovalRefusal[] {
    assertExactKeys(input, ['day'], 'check recent upload');
    return recentUploadRefusal(this.ctx.storage, input.day, Date.now());
  }

  /** Returns why the removal is refused, or an empty list once it is recorded. */
  claimFactRemoval(input: {
    deliveryId: string;
    payloadSha256: string;
    day: string;
    claims: FactRemovalClaim[];
  }): FactRemovalRefusal[] {
    assertExactKeys(input, ['claims', 'day', 'deliveryId', 'payloadSha256'], 'claim fact removal');
    const { deliveryId, payloadSha256, day, claims } = input;
    if (!this.acquireWrite({ deliveryId, payloadSha256 })) {
      throw new AgentDeliveryCoordinatorRetryableError(
        'active delivery does not hold write permit',
      );
    }
    // Erasure clears the removal records and deletes these facts anyway.
    if (agentIngestionErasureStarted(this.ctx.storage))
      return [{ index: null, reason: 'the organization is being erased' }];
    return this.ctx.storage.transactionSync(() =>
      claimFactRemoval(this.ctx.storage, { deliveryId, day, claims }, Date.now()),
    );
  }

  linkDirtyDays(input: { deliveryId: string; payloadSha256: string; links: AgentDirtyDayLink[] }): {
    linkedEdges: number;
  } {
    return persistDirtyDayLinks(this.ctx.storage, input, Date.now());
  }

  complete(input: { deliveryId: string; payloadSha256: string }): {
    deliverySequence: number;
    dirtyDays: string[];
  } {
    const { deliverySequence, dirtyDays } = this.completeReservation(input);
    return { deliverySequence, dirtyDays };
  }

  private completeReservation(
    input: { deliveryId: string; payloadSha256: string },
    plan?: { plannedDirtyDays: string[]; writes?: WrittenFact[] },
  ) {
    assertExactKeys(input, ['deliveryId', 'payloadSha256'], 'complete delivery');
    const deliveryId = validateDeliveryId(input.deliveryId);
    const payloadSha256 = validatePayloadSha256(input.payloadSha256);
    return this.ctx.storage.transactionSync(() => {
      const reservation = requireStoredReservation(this.ctx.storage, deliveryId, payloadSha256);
      const dirtyDays = readDeliveryDays(this.ctx.storage, deliveryId);
      if (plan && !sameStrings(dirtyDays, plan.plannedDirtyDays)) {
        throw new Error('Completed delivery dirty days do not match its persisted plan');
      }
      const now = Date.now();
      if (!agentIngestionErasureStarted(this.ctx.storage)) {
        // Older callers and expired committing receipts may have no recoverable row plan.
        if (plan?.writes)
          recordRecentFactWrites(this.ctx.storage, reservation.delivery_sequence, plan.writes, now);
        else if (dirtyDays.length) markRecentWritesUncertain(this.ctx.storage, now);
      }
      markDirtyDays(this.ctx.storage, dirtyDays, false);
      recordDayUploads(this.ctx.storage, deliveryId, dirtyDays, now);
      recordSnapshotProducer(this.ctx.storage, dirtyDays);
      deleteReservation(this.ctx.storage, deliveryId);
      const clearedAll = pruneRetainedDayMetadata(this.ctx.storage, Date.now());
      return { deliverySequence: reservation.delivery_sequence, dirtyDays, clearedAll };
    });
  }

  // Batch the delivery steps because each round trip costs about 100 ms under the permit.
  // The recent-write lookup runs alongside the Tinybird request.

  beginWrite(input: { deliveryId: string; payloadSha256: string }): {
    reservation: AgentDeliveryReservation | null;
    writePermit: boolean;
  } {
    assertExactKeys(input, ['deliveryId', 'payloadSha256'], 'begin write');
    const reservation = this.getReservation({ deliveryId: input.deliveryId });
    return { reservation, writePermit: reservation !== null && this.acquireWrite(input) };
  }

  recentFactWrites(input: {
    deliveryId: string;
    payloadSha256: string;
    identities: FactIdentities;
    lookupStartedMs: number;
  }): RecentFactWrites {
    assertExactKeys(
      input,
      ['deliveryId', 'payloadSha256', 'identities', 'lookupStartedMs'],
      'read recent facts',
    );
    const { deliveryId, payloadSha256, identities } = input;
    if (!this.acquireWrite({ deliveryId, payloadSha256 })) {
      throw new AgentDeliveryCoordinatorRetryableError(
        'active delivery does not hold write permit',
      );
    }
    // A row must not expire in transit after the parallel Tinybird lookup has started.
    return readRecentFactWrites(
      this.ctx.storage,
      identities,
      Math.min(input.lookupStartedMs, Date.now()),
    );
  }

  planWrite(input: {
    deliveryId: string;
    payloadSha256: string;
    dirtyDays: string[];
    links: AgentDirtyDayLink[];
  }): { dirtyDays: string[] } {
    assertExactKeys(input, ['deliveryId', 'dirtyDays', 'links', 'payloadSha256'], 'plan write');
    const { deliveryId, payloadSha256, dirtyDays, links } = input;
    if (!Array.isArray(links)) throw new Error('plan write links must be an array');
    const planned = this.replaceDirtyDays({ deliveryId, payloadSha256, dirtyDays });
    if (!sameStrings(planned.dirtyDays, validateDeliveryPlanDays(dirtyDays))) {
      throw new Error('Coordinator delivery plan dirty days mismatch');
    }
    if (links.length > 0) this.linkDirtyDays({ deliveryId, payloadSha256, links });
    return planned;
  }

  async finishDelivery(input: {
    deliveryId: string;
    payloadSha256: string;
    orgId: string;
    hasReservation: boolean;
    plannedDirtyDays: string[];
    writes?: WrittenFact[];
  }): Promise<{ next: AgentDeliveryReservation | null }> {
    assertExactKeys(
      input,
      [
        'deliveryId',
        'hasReservation',
        'orgId',
        'payloadSha256',
        'plannedDirtyDays',
        ...('writes' in input ? ['writes'] : []),
      ],
      'finish delivery',
    );
    const { deliveryId, payloadSha256, orgId, hasReservation } = input;
    const plannedDirtyDays = validateDeliveryPlanDays(input.plannedDirtyDays);
    let dirtyWorkRemains: boolean;
    if (hasReservation) {
      const completed = this.completeReservation(
        { deliveryId, payloadSha256 },
        { plannedDirtyDays, writes: input.writes },
      );
      dirtyWorkRemains = !completed.clearedAll;
    } else {
      dirtyWorkRemains =
        plannedDirtyDays.length > 0 && countRows(this.ctx.storage, 'dirty_days') > 0;
    }
    if (plannedDirtyDays.length > 0 && dirtyWorkRemains) {
      await this.scheduleSnapshot({ orgId });
    }
    return { next: this.getNextDelivery() };
  }

  expire(input: { deliveryId: string; payloadSha256: string }): {
    deliverySequence: number;
    dirtyDays: string[];
  } {
    assertExactKeys(input, ['deliveryId', 'payloadSha256'], 'expire delivery');
    const deliveryId = validateDeliveryId(input.deliveryId);
    const payloadSha256 = validatePayloadSha256(input.payloadSha256);
    const result = this.ctx.storage.transactionSync(() => {
      const reservation = requireStoredReservation(this.ctx.storage, deliveryId, payloadSha256);
      if (Date.now() < reservation.expires_at_ms)
        throw new Error('active delivery has not expired');
      const dirtyDays = readDeliveryDays(this.ctx.storage, deliveryId);
      if (dirtyDays.length && !agentIngestionErasureStarted(this.ctx.storage)) {
        markRecentWritesUncertain(this.ctx.storage, Date.now());
      }
      markDirtyDays(this.ctx.storage, dirtyDays, true);
      recordDayUploads(this.ctx.storage, deliveryId, dirtyDays, Date.now());
      deleteReservation(this.ctx.storage, deliveryId);
      pruneRetainedDayMetadata(this.ctx.storage, Date.now());
      return { deliverySequence: reservation.delivery_sequence, dirtyDays };
    });
    if (result.dirtyDays.length > 0) {
      const incompleteDays = countRows(this.ctx.storage, 'incomplete_days');
      if (incompleteDays > 0) {
        this.logCoordinatorWarning('agent_coordinator.incomplete_days_present', {
          incompleteDays,
          databaseSizeBytes: this.ctx.storage.sql.databaseSize,
        });
      }
    }
    return result;
  }

  resolveIncompleteDays(input: { dirtyDays: string[] }): { resolvedDirtyDays: number } {
    assertExactKeys(input, ['dirtyDays'], 'resolve incomplete days');
    const dirtyDays = validateDaySet(input.dirtyDays, 'recovery dirtyDays');
    return this.ctx.storage.transactionSync(() => {
      for (const dirtyDay of dirtyDays) {
        const count = this.ctx.storage.sql
          .exec<{
            count: number;
          }>('SELECT COUNT(*) AS count FROM incomplete_days WHERE dirty_day = ?', dirtyDay)
          .one().count;
        if (count !== 1) throw new Error('dirty day is not marked incomplete');
      }
      for (const dirtyDay of dirtyDays) {
        this.ctx.storage.sql.exec('DELETE FROM incomplete_days WHERE dirty_day = ?', dirtyDay);
      }
      return { resolvedDirtyDays: dirtyDays.length };
    });
  }

  requestSnapshot(input: Record<string, never>) {
    assertExactKeys(input, [], 'request snapshot');
    this.assertIngestionNotErasing();
    return requestAgentSnapshot(this.ctx.storage, Date.now(), this.logDrainExpiration);
  }

  beginSnapshot(input: { claimId: string; groupingVersion?: SnapshotGroupingVersion }) {
    const { groupingVersion = 1, ...claim } = input;
    assertExactKeys(claim, ['claimId'], 'begin snapshot');
    this.assertIngestionNotErasing();
    return beginAgentSnapshot(
      this.ctx.storage,
      validateSnapshotClaimId(claim.claimId),
      validateSnapshotGroupingVersion(groupingVersion),
      Date.now(),
      this.logDrainExpiration,
    );
  }

  claimSnapshot(input: { claimId: string; maxGroupingVersion?: SnapshotGroupingVersion }) {
    const { maxGroupingVersion = 1, ...claim } = input;
    assertExactKeys(claim, ['claimId'], 'claim snapshot');
    this.assertIngestionNotErasing();
    return claimAgentSnapshot(
      this.ctx.storage,
      claim.claimId,
      validateSnapshotGroupingVersion(maxGroupingVersion),
      Date.now(),
    );
  }

  getSnapshotProgress(
    input: { generation: number; claimId: string },
    options: { includeTraceLinks?: boolean } = {},
  ) {
    assertExactKeys(
      options,
      options.includeTraceLinks === undefined ? [] : ['includeTraceLinks'],
      'snapshot tracing options',
    );
    if (options.includeTraceLinks !== undefined && typeof options.includeTraceLinks !== 'boolean') {
      throw new Error('Invalid snapshot tracing options');
    }
    const { generation, claimId } = this.validateSnapshotClaim(input, 'get snapshot progress');
    const progress = assertAgentSnapshotClaim(this.ctx.storage, generation, claimId, Date.now());
    return options.includeTraceLinks
      ? {
          ...progress,
          sentryTraceHeaders: snapshotProducerHeaders(this.ctx.storage, generation),
        }
      : progress;
  }

  renewSnapshotClaim(input: { generation: number; claimId: string }) {
    const { generation, claimId } = this.validateSnapshotClaim(input, 'renew snapshot claim');
    this.assertIngestionNotErasing();
    return renewAgentSnapshotClaim(this.ctx.storage, generation, claimId, Date.now());
  }

  releaseSnapshotClaim(input: { generation: number; claimId: string }) {
    const { generation, claimId } = this.validateSnapshotClaim(input, 'release snapshot claim');
    return releaseAgentSnapshotClaim(this.ctx.storage, generation, claimId, Date.now());
  }

  prepareSnapshotManifest(input: { generation: number; claimId: string }) {
    const { generation, claimId } = this.validateSnapshotClaim(input, 'prepare snapshot manifest');
    this.assertIngestionNotErasing();
    assertAgentSnapshotActive(this.ctx.storage, generation, Date.now(), this.logDrainExpiration);
    return prepareSnapshotManifest(this.ctx.storage, generation, claimId, Date.now());
  }

  assertSnapshotActive(input: { generation: number; claimId: string }) {
    const { generation, claimId } = this.validateSnapshotClaim(input, 'assert snapshot active');
    this.assertIngestionNotErasing();
    assertAgentSnapshotClaim(this.ctx.storage, generation, claimId, Date.now());
    return assertAgentSnapshotActive(
      this.ctx.storage,
      generation,
      Date.now(),
      this.logDrainExpiration,
    );
  }

  finishSnapshot(input: { generation: number; claimId: string }) {
    const { generation, claimId } = this.validateSnapshotClaim(input, 'finish snapshot');
    const progress = assertAgentSnapshotClaim(this.ctx.storage, generation, claimId, Date.now());
    assertAgentSnapshotActive(this.ctx.storage, generation, Date.now(), this.logDrainExpiration);
    if (progress.nextCopyIndex !== progress.totalCopies) {
      throw new Error('snapshot Copy progress is incomplete');
    }
    if (listSnapshotCopyIntents(this.ctx.storage).length !== 0) {
      throw new Error('snapshot has outstanding Copy intents');
    }
    const finishedAtMs = Date.now();
    const { result, dirtySinceMs } = this.ctx.storage.transactionSync(() => {
      const dirtySinceMs = this.ctx.storage.kv.get<number>('snapshot_dirty_since_ms');
      const result = finishAgentSnapshot(this.ctx.storage, generation, finishedAtMs);
      clearSnapshotCheck(this.ctx.storage);
      // Clear the dirty-age clock atomically with opening the gate so a delivery arriving
      // before the next alarm starts a fresh generation clock, while remaining dirty days keep it.
      if (countRows(this.ctx.storage, 'dirty_days') === 0) {
        this.ctx.storage.kv.delete('snapshot_dirty_since_ms');
      }
      return { result, dirtySinceMs };
    });
    const startedAtMs = snapshotStartedAt(this.ctx.storage);
    const drainDurationMs = snapshotDrainDuration(this.ctx.storage, generation);
    this.logSnapshotTiming(
      'agent_snapshot.published',
      finishedAtMs,
      {
        generation,
        capturedDays: result.clearedDirtyDays,
        drainDurationMs,
        // In-flight snapshots from before drain telemetry have only their snapshot-phase timing.
        gateDurationMs:
          startedAtMs === null
            ? null
            : Math.max(0, finishedAtMs - startedAtMs) + (drainDurationMs ?? 0),
      },
      dirtySinceMs,
    );
    return result;
  }

  failSnapshot(input: { generation: number; claimId: string; reason?: string }) {
    assertExactKeys(
      input,
      input.reason === undefined ? ['generation', 'claimId'] : ['generation', 'claimId', 'reason'],
      'fail snapshot',
    );
    const generation = validateGenerationInput({ generation: input.generation }, 'fail snapshot');
    const claimId = validateSnapshotClaimId(input.claimId);
    if (input.reason !== undefined && (!input.reason || input.reason.length > 512))
      throw new Error('Invalid snapshot failure reason');
    assertAgentSnapshotClaim(this.ctx.storage, generation, claimId, Date.now());
    if (listSnapshotCopyIntents(this.ctx.storage).length !== 0) {
      throw new Error('snapshot has outstanding Copy intents');
    }
    return this.ctx.storage.transactionSync(() => {
      const result = failAgentSnapshot(this.ctx.storage, generation, Date.now());
      clearSnapshotCheck(this.ctx.storage);
      if (input.reason)
        recordSnapshotFailure(this.ctx.storage, generation, input.reason, Date.now());
      return result;
    });
  }

  getSnapshotSchedule(input: Record<string, never>) {
    assertExactKeys(input, [], 'get snapshot schedule');
    return readSnapshotSchedule(this.ctx.storage);
  }

  async prepareSnapshotCheck(input: {
    orgId: string;
    generation: number;
    claimId: string;
    copyIndex: number;
    recovery: boolean;
  }) {
    assertExactKeys(
      input,
      ['orgId', 'generation', 'claimId', 'copyIndex', 'recovery'],
      'prepare snapshot check',
    );
    const progress = assertAgentSnapshotClaim(
      this.ctx.storage,
      input.generation,
      input.claimId,
      Date.now(),
    );
    if (progress.nextCopyIndex !== input.copyIndex || typeof input.recovery !== 'boolean')
      throw new Error('Invalid snapshot check');
    const result = prepareSnapshotCheck(
      this.ctx.storage,
      input.generation,
      input.copyIndex,
      input.recovery,
      Date.now(),
    );
    await scheduleAgentSnapshotContinuation(this.ctx.storage, input.orgId);
    if (result.state.blockedReason) {
      Sentry.captureMessage(result.state.blockedReason, {
        level: 'error',
        tags: { operation: 'agent_snapshot_recovery' },
        extra: {
          orgId: input.orgId,
          generation: input.generation,
          copyIndex: input.copyIndex,
          statusChecks: result.state.statusChecks,
          recoveryChecks: result.state.recoveryChecks,
          recoveryRequired: result.state.recoveryRequired,
        },
      });
    }
    return result;
  }

  requireSnapshotRecovery(input: { generation: number; claimId: string }) {
    const { generation, claimId } = this.validateSnapshotClaim(input, 'require snapshot recovery');
    assertAgentSnapshotClaim(this.ctx.storage, generation, claimId, Date.now());
    requireSnapshotRecovery(this.ctx.storage);
  }

  async resumeSnapshot(input: ResumeSnapshotInput) {
    assertExactKeys(
      input,
      input.abandonUnstartedCopy === undefined
        ? ['orgId', 'generation', 'reason']
        : ['orgId', 'generation', 'reason', 'abandonUnstartedCopy'],
      'resume snapshot',
    );
    validateGenerationInput({ generation: input.generation }, 'resume snapshot');
    if (
      typeof input.reason !== 'string' ||
      input.reason.trim().length < 8 ||
      input.reason.length > 512
    )
      throw new Error('Snapshot recovery requires a reason');
    if (!input.orgId || input.orgId.length > 256 || input.orgId.includes(':'))
      throw new Error('Invalid snapshot organization');
    if (agentIngestionErasureStarted(this.ctx.storage))
      throw new Error('Organization erasure has started');
    if (input.abandonUnstartedCopy !== undefined) {
      abandonUnstartedSnapshotCopy(this.ctx.storage, input, Date.now());
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.put('snapshot_recovery_reason', input.reason);
      return readSnapshotSchedule(this.ctx.storage);
    }
    const failure = readSnapshotFailure(this.ctx.storage);
    if (failure) {
      if (failure.generation !== input.generation)
        throw new Error('Snapshot is not available for recovery');
      await this.ctx.storage.put('snapshot_recovery_reason', input.reason);
      await this.ctx.storage.put('snapshot_wake_at_ms', Date.now() + 1);
      await this.ctx.storage.setAlarm(Date.now() + 1);
      clearSnapshotFailure(this.ctx.storage, input.generation);
      await scheduleAgentSnapshotContinuation(this.ctx.storage, input.orgId);
      return readSnapshotSchedule(this.ctx.storage);
    }
    const state = readCoordinatorState(this.ctx.storage);
    if (
      state.active_snapshot_generation !== input.generation ||
      state.gate_expires_at_ms === null ||
      state.gate_expires_at_ms > Date.now()
    )
      throw new Error('Snapshot is not available for recovery');
    await this.ctx.storage.put('snapshot_recovery_reason', input.reason);
    resumeSnapshotChecks(this.ctx.storage, input.generation, Date.now());
    await scheduleAgentSnapshotContinuation(this.ctx.storage, input.orgId);
    return readSnapshotSchedule(this.ctx.storage);
  }

  async scheduleSnapshot(input: { orgId: string }): Promise<{ scheduled: boolean }> {
    assertExactKeys(input, ['orgId'], 'schedule snapshot');
    if (!input.orgId || input.orgId.length > 256 || input.orgId.includes(':')) {
      throw new Error('Invalid snapshot organization');
    }
    if (agentIngestionErasureStarted(this.ctx.storage)) {
      await this.ctx.storage.deleteAlarm();
      return { scheduled: false };
    }
    await scheduleAgentSnapshot(this.ctx.storage, input.orgId);
    return { scheduled: true };
  }

  async scheduleSnapshotContinuation(input: { orgId: string }): Promise<{ scheduled: boolean }> {
    assertExactKeys(input, ['orgId'], 'schedule snapshot continuation');
    if (!input.orgId || input.orgId.length > 256 || input.orgId.includes(':')) {
      throw new Error('Invalid snapshot organization');
    }
    if (agentIngestionErasureStarted(this.ctx.storage)) return { scheduled: false };
    await scheduleAgentSnapshotContinuation(this.ctx.storage, input.orgId);
    return { scheduled: true };
  }

  async alarm(): Promise<void> {
    const stats = this.getStats({});
    if (stats.erasureStarted) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await publishAgentSnapshot(this.ctx.storage, this.env.AGENT_SNAPSHOT_QUEUE, stats);
  }

  async beginErasure(input: Record<string, never>) {
    assertExactKeys(input, [], 'begin agent ingestion erasure');
    this.recoverCoordinatorMetadata();
    const state = beginAgentIngestionErasure(this.ctx.storage, Date.now());
    clearRemovedFacts(this.ctx.storage);
    clearRecentFactWrites(this.ctx.storage);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.delete('snapshot_org_id');
    return state;
  }

  getErasureState(input: Record<string, never>) {
    assertExactKeys(input, [], 'get agent ingestion erasure');
    this.recoverCoordinatorMetadata();
    return readAgentIngestionErasureState(this.ctx.storage);
  }

  getOutstandingSnapshotCopyIntents(input: Record<string, never>) {
    assertExactKeys(input, [], 'get outstanding snapshot Copy intents');
    return listSnapshotCopyIntents(this.ctx.storage);
  }

  recordSnapshotCopyIntent(
    input: AgentSnapshotCopyIntent & {
      claimId: string;
      copyIndex: number;
      groupingVersion?: SnapshotGroupingVersion;
    },
  ) {
    const { claimId, copyIndex, groupingVersion = 1, ...intent } = input;
    this.assertIngestionNotErasing();
    const progress = assertSnapshotCopyCursor(
      this.ctx.storage,
      { ...intent, claimId, copyIndex },
      Date.now(),
    );
    if (validateSnapshotGroupingVersion(groupingVersion) !== progress.groupingVersion) {
      throw new Error('snapshot Copy grouping version does not match its generation');
    }
    return this.ctx.storage.transactionSync(() => {
      const result = recordSnapshotCopyIntent(this.ctx.storage, intent);
      startSnapshotCheck(this.ctx.storage, intent.generation, copyIndex, Date.now());
      return result;
    });
  }

  attachSnapshotCopyJob(
    input: Omit<AgentSnapshotCopyIntent, 'startedAt'> & {
      claimId: string;
      copyIndex: number;
      jobId: string;
    },
  ) {
    const { claimId, copyIndex, ...job } = input;
    assertSnapshotCopyCursor(this.ctx.storage, { ...job, claimId, copyIndex }, Date.now());
    return this.ctx.storage.transactionSync(() => {
      const result = attachSnapshotCopyJob(this.ctx.storage, job);
      this.ctx.storage.sql.exec(
        'UPDATE snapshot_checks SET recovery_required = 0 WHERE singleton = 1',
      );
      return result;
    });
  }

  settleSnapshotCopyIntent(
    input: Omit<AgentSnapshotCopyIntent, 'startedAt'> & {
      claimId: string;
      copyIndex: number;
      jobId: string;
      status: 'done' | 'error';
    },
  ) {
    const { claimId, copyIndex, ...job } = input;
    assertSnapshotCopyCursor(this.ctx.storage, { ...job, claimId, copyIndex }, Date.now());
    return settleSnapshotCopyIntent(this.ctx.storage, job, () => {
      if (job.status === 'done') {
        advanceSnapshotCopyCursor(this.ctx.storage, job.generation, copyIndex);
        clearSnapshotCheck(this.ctx.storage);
      } else {
        failAgentSnapshot(this.ctx.storage, job.generation, Date.now());
        clearSnapshotCheck(this.ctx.storage);
        recordSnapshotFailure(
          this.ctx.storage,
          job.generation,
          `Snapshot Copy job ${job.jobId} failed`,
          Date.now(),
        );
      }
    });
  }

  rejectSnapshotCopyIntent(
    input: Pick<AgentSnapshotCopyIntent, 'generation' | 'target' | 'copyAttempt'> & {
      claimId: string;
      copyIndex: number;
      reason: string;
    },
  ) {
    const { claimId, copyIndex, reason, ...key } = input;
    if (!reason.startsWith('Snapshot Copy start failed: HTTP '))
      throw new Error('Invalid rejected snapshot Copy reason');
    assertSnapshotCopyCursor(this.ctx.storage, { ...key, claimId, copyIndex }, Date.now());
    return this.ctx.storage.transactionSync(() => {
      const result = rejectSnapshotCopyIntent(this.ctx.storage, key);
      failAgentSnapshot(this.ctx.storage, key.generation, Date.now());
      clearSnapshotCheck(this.ctx.storage);
      recordSnapshotFailure(this.ctx.storage, key.generation, reason, Date.now());
      return result;
    });
  }

  attachErasureSnapshotCopyJob(
    input: Omit<AgentSnapshotCopyIntent, 'startedAt'> & { jobId: string },
  ) {
    if (!agentIngestionErasureStarted(this.ctx.storage)) {
      throw new Error('snapshot Copy erasure settlement requires an erasure tombstone');
    }
    return attachSnapshotCopyJob(this.ctx.storage, input);
  }

  settleErasureSnapshotCopyIntent(
    input: Omit<AgentSnapshotCopyIntent, 'startedAt'> & {
      jobId: string;
      status: 'done' | 'error';
    },
  ) {
    if (!agentIngestionErasureStarted(this.ctx.storage)) {
      throw new Error('snapshot Copy erasure settlement requires an erasure tombstone');
    }
    return settleSnapshotCopyIntent(this.ctx.storage, input);
  }

  abandonErasureSnapshot(input: { generation: number }) {
    const generation = validateGenerationInput(input, 'abandon erasure snapshot');
    if (!agentIngestionErasureStarted(this.ctx.storage)) {
      throw new Error('snapshot abandonment requires an erasure tombstone');
    }
    if (listSnapshotCopyIntents(this.ctx.storage).length !== 0) {
      throw new Error('snapshot has outstanding Copy intents');
    }
    return this.ctx.storage.transactionSync(() => {
      const result = failAgentSnapshot(this.ctx.storage, generation, Date.now());
      clearSnapshotCheck(this.ctx.storage);
      return result;
    });
  }

  getStats(input: Record<string, never>): AgentDeliveryCoordinatorStats {
    assertExactKeys(input, [], 'get stats');
    const now = Date.now();
    recoverExpiredSnapshotGate(this.ctx.storage, now, this.logDrainExpiration);
    return this.ctx.storage.transactionSync(() => {
      pruneRetainedDayMetadata(this.ctx.storage, now);
      const state = readCoordinatorState(this.ctx.storage);
      return {
        lastDeliverySequence: state.last_delivery_sequence,
        lastSnapshotGeneration: state.last_snapshot_generation,
        activeDeliveries: countRows(this.ctx.storage, 'active_deliveries'),
        dirtyDays: countRows(this.ctx.storage, 'dirty_days'),
        incompleteDays: countRows(this.ctx.storage, 'incomplete_days'),
        dirtyDayLinks: countRows(this.ctx.storage, 'dirty_day_links'),
        capturedSnapshotDays: countRows(this.ctx.storage, 'snapshot_days'),
        gatePhase: state.gate_phase,
        activeSnapshotGeneration: state.active_snapshot_generation,
        gateExpiresAtMs: state.gate_expires_at_ms,
        erasureStarted: agentIngestionErasureStarted(this.ctx.storage),
        databaseSizeBytes: this.ctx.storage.sql.databaseSize,
      };
    });
  }

  private telemetryLogger() {
    return createLogger({
      service: 'agent-consumer',
      runtime: 'durable-object',
      component: 'agent-delivery-coordinator',
      axiom: axiomConfigFromEnv(this.env),
      context: {
        data: {
          coordinatorId: this.ctx.id.toString(),
          environment: this.env.SENTRY_ENVIRONMENT ?? 'development',
        },
      },
    });
  }

  private logCoordinatorWarning(event: string, data: Record<string, number>): void {
    const logger = this.telemetryLogger();
    logger.warn(event, data);
    this.ctx.waitUntil(logger.flush());
  }

  private readonly logDrainExpiration = ({
    observedAtMs,
    drainDurationMs,
  }: {
    observedAtMs: number;
    drainDurationMs: number;
  }): void => {
    this.logSnapshotTiming(
      'agent_snapshot.drain_lease_expired',
      observedAtMs,
      {
        drainDurationMs,
        gateDurationMs: drainDurationMs,
      },
      this.ctx.storage.kv.get<number>('snapshot_dirty_since_ms'),
    );
  };

  private logSnapshotTiming(
    event: 'agent_snapshot.published' | 'agent_snapshot.drain_lease_expired',
    observedAtMs: number,
    timing: Record<string, number | null>,
    dirtySinceMs: number | undefined,
  ): void {
    const storage = this.ctx.storage;
    const logger = this.telemetryLogger();
    const data = {
      ...timing,
      orgId: storage.kv.get<string>('snapshot_org_id'),
      dirtyAgeMs: dirtySinceMs === undefined ? null : Math.max(0, observedAtMs - dirtySinceMs),
      databaseSizeBytes: storage.sql.databaseSize,
    };
    if (event === 'agent_snapshot.published') logger.info(event, data);
    else logger.warn(event, data);
    this.ctx.waitUntil(logger.flush());
  }

  private recoverCoordinatorMetadata(): void {
    const now = Date.now();
    recoverExpiredSnapshotGate(this.ctx.storage, now, this.logDrainExpiration);
    this.ctx.storage.transactionSync(() => pruneRetainedDayMetadata(this.ctx.storage, now));
  }

  private assertIngestionNotErasing(): void {
    if (agentIngestionErasureStarted(this.ctx.storage)) {
      throw new AgentDeliveryCoordinatorRetryableError('agent ingestion erasure has started');
    }
  }

  private validateSnapshotClaim(
    input: { generation: number; claimId: string },
    label: string,
  ): { generation: number; claimId: string } {
    assertExactKeys(input, ['generation', 'claimId'], label);
    return {
      generation: validateGenerationInput({ generation: input.generation }, label),
      claimId: validateSnapshotClaimId(input.claimId),
    };
  }
}

export const AgentDeliveryCoordinator = Sentry.instrumentDurableObjectWithSentry(
  (env: AgentDeliveryCoordinatorEnv) => ({
    dsn: env.SENTRY_DSN,
    release: env.CF_VERSION_METADATA?.id,
    environment: env.SENTRY_ENVIRONMENT ?? 'development',
    tracesSampleRate: sentryTracesSampleRate(env.SENTRY_ENVIRONMENT ?? 'development'),
    tracePropagationTargets: TRACE_FLOW_PROPAGATION_TARGETS,
    ...sentryRequestPrivacy(),
    ignoreSpans: DURABLE_OBJECT_IGNORED_SPANS,
    // The calling Worker appends RPC trace metadata, which only an instrumented DO strips.
    enableRpcTracePropagation: true,
  }),
  AgentDeliveryCoordinatorBase,
);

export type AgentDeliveryCoordinatorInstance = InstanceType<typeof AgentDeliveryCoordinator>;
