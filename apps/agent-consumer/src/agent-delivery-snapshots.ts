import {
  MAX_AGENT_SNAPSHOT_LEASE_MS,
  type BeginAgentSnapshotResult,
  type SnapshotGroupingVersion,
} from './agent-delivery-coordinator-contract';
import {
  createAgentSnapshotProgress,
  deleteAgentSnapshotProgress,
} from './agent-snapshot-progress';
import { deleteCapturedDirtyDayLinks, selectSnapshotDirtyDays } from './agent-delivery-dirty-graph';
import {
  countRows,
  countSnapshotDays,
  pruneRetainedDayMetadata,
  readCoordinatorState,
} from './agent-delivery-coordinator-storage';
import { retainedDayBounds } from './agent-delivery-coordinator-validation';
import { beginSnapshotTiming } from './snapshot-checks';
import { readSnapshotFailure } from './snapshot-failure';

interface DrainExpiration {
  observedAtMs: number;
  drainDurationMs: number;
}

type LogDrainExpiration = (expiration: DrainExpiration) => void;

function drainElapsedMs(gateExpiresAtMs: number, now: number): number {
  // The drain lease is set once when the gate closes. Repeated requests leave it untouched.
  return Math.max(0, now - (gateExpiresAtMs - MAX_AGENT_SNAPSHOT_LEASE_MS));
}

export function requestAgentSnapshot(
  storage: DurableObjectStorage,
  now: number,
  logDrainExpiration: LogDrainExpiration,
): { status: 'draining'; activeDeliveries: number } | null {
  if (readSnapshotFailure(storage)) throw new Error('agent snapshot requires operator recovery');
  recoverExpiredSnapshotGate(storage, now, logDrainExpiration);
  storage.transactionSync(() => pruneRetainedDayMetadata(storage, now));
  return storage.transactionSync(() => {
    const state = readCoordinatorState(storage);
    if (state.gate_phase === 'snapshot') return null;
    if (countRows(storage, 'dirty_days') === 0) {
      throw new Error('agent snapshot has no dirty days');
    }
    const activeDeliveries = countRows(storage, 'active_deliveries');
    if (state.gate_phase === 'open') {
      storage.sql.exec(
        `UPDATE coordinator_state
         SET gate_phase = 'draining', gate_expires_at_ms = ? WHERE singleton = 1`,
        now + MAX_AGENT_SNAPSHOT_LEASE_MS,
      );
    }
    return { status: 'draining' as const, activeDeliveries };
  });
}

export function beginAgentSnapshot(
  storage: DurableObjectStorage,
  claimId: string,
  groupingVersion: SnapshotGroupingVersion,
  now: number,
  logDrainExpiration: LogDrainExpiration,
): BeginAgentSnapshotResult | null {
  if (readSnapshotFailure(storage)) throw new Error('agent snapshot requires operator recovery');
  recoverExpiredSnapshotGate(storage, now, logDrainExpiration);
  storage.transactionSync(() => pruneRetainedDayMetadata(storage, now));
  const snapshot = storage.transactionSync(() => {
    const state = readCoordinatorState(storage);
    if (state.gate_phase === 'snapshot') return null;
    if (countRows(storage, 'active_deliveries') !== 0) {
      return null;
    }
    const dirtyDays = selectSnapshotDirtyDays(storage);
    if (dirtyDays.length === 0) {
      openSnapshotGate(storage);
      return undefined;
    }
    if (state.last_snapshot_generation >= Number.MAX_SAFE_INTEGER) {
      throw new Error('snapshot generation exhausted');
    }

    const generation = state.last_snapshot_generation + 1;
    for (const dirtyDay of dirtyDays) {
      storage.sql.exec(
        'INSERT INTO snapshot_days (generation, dirty_day) VALUES (?, ?)',
        generation,
        dirtyDay,
      );
    }
    storage.sql.exec(
      `UPDATE coordinator_state
       SET last_snapshot_generation = ?, gate_phase = 'snapshot',
           active_snapshot_generation = ?, gate_expires_at_ms = ?
       WHERE singleton = 1`,
      generation,
      generation,
      now + MAX_AGENT_SNAPSHOT_LEASE_MS,
    );
    createAgentSnapshotProgress(storage, generation, groupingVersion, claimId, now);
    const drainDurationMs =
      state.gate_phase === 'draining' && state.gate_expires_at_ms !== null
        ? drainElapsedMs(state.gate_expires_at_ms, now)
        : 0;
    beginSnapshotTiming(storage, generation, now, drainDurationMs);
    return { generation, dirtyDays };
  });
  if (snapshot === undefined)
    throw new Error('agent snapshot has no complete dirty days; recovery is required');
  return snapshot;
}

export function assertAgentSnapshotActive(
  storage: DurableObjectStorage,
  generation: number,
  now: number,
  logDrainExpiration: LogDrainExpiration,
): { generation: number; expiresAtMs: number } {
  recoverExpiredSnapshotGate(storage, now, logDrainExpiration);
  const state = readCoordinatorState(storage);
  if (
    state.gate_phase !== 'snapshot' ||
    state.active_snapshot_generation !== generation ||
    state.gate_expires_at_ms === null
  ) {
    throw new Error('snapshot generation is not active');
  }
  if (snapshotContainsExpiredDays(storage, now)) {
    throw new Error('snapshot contains days outside retention');
  }
  return { generation, expiresAtMs: state.gate_expires_at_ms };
}

export function finishAgentSnapshot(
  storage: DurableObjectStorage,
  generation: number,
  now: number,
): { generation: number; clearedDirtyDays: number } {
  recoverExpiredSnapshotGate(storage, now);
  return storage.transactionSync(() => {
    assertActiveSnapshotState(storage, generation);
    const clearedDirtyDays = countSnapshotDays(storage, generation);
    storage.sql.exec(
      `DELETE FROM snapshot_producer_traces
       WHERE dirty_day IN (SELECT dirty_day FROM snapshot_days WHERE generation = ?)`,
      generation,
    );
    deleteCapturedDirtyDayLinks(storage, generation);
    storage.sql.exec(
      `DELETE FROM dirty_days
       WHERE dirty_day IN (SELECT dirty_day FROM snapshot_days WHERE generation = ?)`,
      generation,
    );
    storage.sql.exec('DELETE FROM snapshot_days WHERE generation = ?', generation);
    deleteAgentSnapshotProgress(storage, generation);
    openSnapshotGate(storage);
    pruneRetainedDayMetadata(storage, now);
    return { generation, clearedDirtyDays };
  });
}

export function failAgentSnapshot(
  storage: DurableObjectStorage,
  generation: number,
  now: number,
): { generation: number; retainedDirtyDays: number } {
  recoverExpiredSnapshotGate(storage, now);
  return storage.transactionSync(() => {
    assertActiveSnapshotState(storage, generation);
    const retainedDirtyDays = countSnapshotDays(storage, generation);
    storage.sql.exec('DELETE FROM snapshot_days WHERE generation = ?', generation);
    deleteAgentSnapshotProgress(storage, generation);
    openSnapshotGate(storage);
    pruneRetainedDayMetadata(storage, now);
    return { generation, retainedDirtyDays };
  });
}

export function recoverExpiredSnapshotGate(
  storage: DurableObjectStorage,
  now: number,
  logDrainExpiration?: LogDrainExpiration,
): void {
  const drainDurationMs = storage.transactionSync(() => {
    const state = readCoordinatorState(storage);
    if (state.gate_phase === 'open') return null;
    if (state.gate_expires_at_ms === null) throw new Error('snapshot gate is missing its lease');
    if (state.gate_phase === 'snapshot') return null;
    if (now < state.gate_expires_at_ms) return null;

    storage.sql.exec('DELETE FROM snapshot_days');
    openSnapshotGate(storage);
    return drainElapsedMs(state.gate_expires_at_ms, now);
  });
  if (drainDurationMs !== null) logDrainExpiration?.({ observedAtMs: now, drainDurationMs });
}

function snapshotContainsExpiredDays(storage: DurableObjectStorage, now: number): boolean {
  const { oldestDirtyDay, todayDirtyDay } = retainedDayBounds(now);
  return (
    storage.sql
      .exec<{ count: number }>(
        `SELECT COUNT(*) AS count FROM snapshot_days
         WHERE dirty_day < ? OR dirty_day > ?`,
        oldestDirtyDay,
        todayDirtyDay,
      )
      .one().count > 0
  );
}

function assertActiveSnapshotState(storage: DurableObjectStorage, generation: number): void {
  const state = readCoordinatorState(storage);
  if (state.gate_phase !== 'snapshot' || state.active_snapshot_generation !== generation) {
    throw new Error('snapshot generation is not active');
  }
}

function openSnapshotGate(storage: DurableObjectStorage): void {
  storage.sql.exec(
    `UPDATE coordinator_state
     SET gate_phase = 'open', active_snapshot_generation = NULL, gate_expires_at_ms = NULL
     WHERE singleton = 1`,
  );
}
