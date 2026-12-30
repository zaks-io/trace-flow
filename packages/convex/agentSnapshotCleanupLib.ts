import { agentAnalyticsDayBounds, sha256Hex } from '@trace-flow/utils';
import {
  AGENT_SNAPSHOT_TARGETS,
  TinybirdAuthError,
  TinybirdQueryError,
  fetchPipe,
  listActiveDeleteJobs,
  startDeleteRows,
  waitForDeleteRows,
} from '@trace-flow/tinybird-client';

export const SNAPSHOT_READER_GRACE_MS = 10 * 60 * 1000;
export const CLEANUP_RETRY_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const CLEANUP_DEADLINE_MS = 4 * 60 * 1000;
export const POINTER_FETCH_TIMEOUT_MS = 15_000;
// Safely below ClickHouse's 256 KiB max_query_size (even after form-urlencoded expansion) while
// still accommodating a single organization with all 367 retained days in one manifest predicate.
export const MAX_DELETE_CONDITION_BYTES = 32 * 1024;
const POINTER_FETCH_CONCURRENCY = 5;

const textEncoder = new TextEncoder();

export interface CleanupEnv {
  TINYBIRD_HOST: string;
  TINYBIRD_AGENT_SNAPSHOT_TOKEN: string;
  TINYBIRD_AGENT_SNAPSHOT_CLEANUP_TOKEN: string;
}

export interface OrgCleanupCandidate {
  orgId: string;
  previousFingerprint?: string;
  previousCleanupAt?: number;
}

export interface OrgCleanupCompletion {
  orgId: string;
  fingerprint: string;
}

export interface OrgCleanupFailure {
  orgId: string;
  error: string;
}

export type DeleteSlotInspection =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'wait_job'; jobId: string }
  | {
      kind: 'reconcile';
      expectedOwner: string;
      datasource: string | null;
      startedAt: number | null;
    };

export type DeleteSlotClaimResult =
  | { kind: 'claimed' }
  | { kind: 'busy' }
  | { kind: 'wait_job'; jobId: string }
  | {
      kind: 'reconcile';
      expectedOwner: string;
      datasource: string | null;
      startedAt: number | null;
    };

export interface DeleteSlotController {
  inspect: () => Promise<DeleteSlotInspection>;
  claim: (args: {
    owner: string;
    datasource: string;
    leaseDurationMs: number;
  }) => Promise<DeleteSlotClaimResult>;
  recordJob: (args: { owner: string; jobId: string }) => Promise<boolean>;
  markUncertain: (args: { owner: string }) => Promise<void>;
  release: (args: {
    owner?: string;
    clearJobId?: string;
    expectedUncertainOwner?: string;
  }) => Promise<void>;
}

export interface CleanupBatchOptions {
  maxConditionBytes?: number;
  deadlineMs?: number;
  pointerFetchTimeoutMs?: number;
  deleteSlot?: DeleteSlotController;
  onChunkCompleted?: (completed: OrgCleanupCompletion[]) => Promise<void>;
}

export interface CleanupBatchResult {
  completed: OrgCleanupCompletion[];
  failed: OrgCleanupFailure[];
  skipped: number;
}

interface PublishedDay {
  SnapshotDay: string;
  SnapshotGeneration: number;
  PublishedAt: string;
}

interface OrgCleanupPlan {
  orgId: string;
  fingerprint: string;
  previousCleanupAt: number;
  targetCondition: string;
  manifestCondition: string;
}

type PlanOutcome =
  | { kind: 'plan'; plan: OrgCleanupPlan }
  | { kind: 'skip' }
  | { kind: 'failure'; failure: OrgCleanupFailure };

/** Only remove generations superseded by a committed pointer visible for the full reader grace. */
export async function cleanupAgentSnapshots(
  env: CleanupEnv,
  orgId: string,
  previousFingerprint: string | undefined,
  previousCleanupAt: number | undefined,
  options: Pick<CleanupBatchOptions, 'deleteSlot'> = {},
): Promise<string | null> {
  const result = await cleanupAgentSnapshotsBatch(
    env,
    [{ orgId, previousFingerprint, previousCleanupAt }],
    options,
  );
  if (result.failed.length > 0) {
    throw new Error(result.failed[0]!.error);
  }
  return result.completed[0]?.fingerprint ?? null;
}

/**
 * Collects eligible superseded snapshot pointers across organizations and combines them into
 * bounded per-datasource ClickHouse DELETE mutations so mutation count scales O(10) per batch
 * instead of 10 * N_orgs.
 */
export async function cleanupAgentSnapshotsBatch(
  env: CleanupEnv,
  candidates: readonly OrgCleanupCandidate[],
  options: CleanupBatchOptions = {},
): Promise<CleanupBatchResult> {
  const uniqueCandidates = deduplicateCandidates(candidates);
  if (uniqueCandidates.length === 0) {
    return { completed: [], failed: [], skipped: 0 };
  }

  const maxConditionBytes = options.maxConditionBytes ?? MAX_DELETE_CONDITION_BYTES;
  if (!Number.isFinite(maxConditionBytes) || maxConditionBytes < 1) {
    throw new Error('maxConditionBytes must be a positive finite number');
  }
  const pointerFetchTimeoutMs = options.pointerFetchTimeoutMs ?? POINTER_FETCH_TIMEOUT_MS;
  if (!Number.isFinite(pointerFetchTimeoutMs) || pointerFetchTimeoutMs < 1) {
    throw new Error('pointerFetchTimeoutMs must be a positive finite number');
  }

  const now = Date.now();
  const { oldestDay, today } = agentAnalyticsDayBounds(now);
  const cutoff = now - SNAPSHOT_READER_GRACE_MS;
  const deadlineMs = options.deadlineMs ?? now + CLEANUP_DEADLINE_MS;

  if (options.deleteSlot) {
    try {
      await ensureDeleteSlotReady(env, options.deleteSlot, deadlineMs);
    } catch (err) {
      const error = formatErrorMessage(err);
      return {
        completed: [],
        failed: uniqueCandidates.map((candidate) => ({ orgId: candidate.orgId, error })),
        skipped: 0,
      };
    }
  }

  const maxDefaultPointerTimeoutMs =
    options.pointerFetchTimeoutMs !== undefined
      ? pointerFetchTimeoutMs
      : Math.min(pointerFetchTimeoutMs, Math.max(1, Math.floor((deadlineMs - now) / 2)));

  const outcomes = await mapWithConcurrency(
    uniqueCandidates,
    POINTER_FETCH_CONCURRENCY,
    async (candidate): Promise<PlanOutcome> => {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        return {
          kind: 'failure',
          failure: {
            orgId: candidate.orgId,
            error: 'Tinybird deletion has not completed before its deadline',
          },
        };
      }
      const timeoutMs = Math.min(maxDefaultPointerTimeoutMs, remainingMs);
      try {
        return await planOrgCleanup(env, candidate, oldestDay, today, cutoff, now, timeoutMs);
      } catch (err) {
        return {
          kind: 'failure',
          failure: { orgId: candidate.orgId, error: formatErrorMessage(err) },
        };
      }
    },
  );

  const plans: OrgCleanupPlan[] = [];
  const failed: OrgCleanupFailure[] = [];
  let skipped = 0;
  for (const outcome of outcomes) {
    if (outcome.kind === 'plan') {
      if (
        utf8ByteLength(outcome.plan.targetCondition) > maxConditionBytes ||
        utf8ByteLength(outcome.plan.manifestCondition) > maxConditionBytes
      ) {
        failed.push({
          orgId: outcome.plan.orgId,
          error: `Snapshot cleanup delete condition exceeds maxConditionBytes (${maxConditionBytes})`,
        });
      } else {
        plans.push(outcome.plan);
      }
    } else if (outcome.kind === 'skip') {
      skipped++;
    } else {
      failed.push(outcome.failure);
    }
  }

  if (plans.length === 0) {
    return { completed: [], failed, skipped };
  }

  // Prioritize never-cleaned or oldest-cleaned organizations first so an org whose earlier chunk
  // timed out on a prior sweep is never starved behind recently cleaned siblings.
  plans.sort((a, b) => a.previousCleanupAt - b.previousCleanupAt);

  const chunks = packOrgCleanupChunks(plans, maxConditionBytes);
  const completed: OrgCleanupCompletion[] = [];

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const chunk = chunks[chunkIndex]!;
    if (Date.now() >= deadlineMs) {
      failRemainingChunks(
        chunks,
        chunkIndex,
        'Tinybird deletion has not completed before its deadline',
        failed,
      );
      break;
    }

    const targetCondition = combineConditions(chunk.map((plan) => plan.targetCondition));
    const manifestCondition = combineConditions(chunk.map((plan) => plan.manifestCondition));

    try {
      for (const datasource of AGENT_SNAPSHOT_TARGETS) {
        await deleteRowsAndWait(env, datasource, targetCondition, deadlineMs, options.deleteSlot);
      }
      await deleteRowsAndWait(
        env,
        'agent_snapshot_manifest',
        manifestCondition,
        deadlineMs,
        options.deleteSlot,
      );
      const chunkCompleted = chunk.map((plan) => ({
        orgId: plan.orgId,
        fingerprint: plan.fingerprint,
      }));
      if (options.onChunkCompleted) {
        await options.onChunkCompleted(chunkCompleted);
      }
      completed.push(...chunkCompleted);
    } catch (err) {
      failRemainingChunks(chunks, chunkIndex, formatErrorMessage(err), failed);
      break;
    }
  }

  return { completed, failed, skipped };
}

function deduplicateCandidates(candidates: readonly OrgCleanupCandidate[]): OrgCleanupCandidate[] {
  const seen = new Set<string>();
  const unique: OrgCleanupCandidate[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.orgId)) continue;
    seen.add(candidate.orgId);
    unique.push(candidate);
  }
  return unique;
}

async function planOrgCleanup(
  env: CleanupEnv,
  candidate: OrgCleanupCandidate,
  oldestDay: string,
  today: string,
  cutoff: number,
  now: number,
  timeoutMs: number,
): Promise<PlanOutcome> {
  if (!candidate.orgId) {
    throw new Error('Invalid snapshot cleanup orgId');
  }
  const pointers = await withAbortTimeout(timeoutMs, (signal) =>
    fetchPipe<PublishedDay>({
      baseUrl: env.TINYBIRD_HOST,
      token: env.TINYBIRD_AGENT_SNAPSHOT_TOKEN,
      pipe: 'agent_snapshot_manifest_latest',
      params: {
        org_id: candidate.orgId,
        oldest_day: oldestDay,
        today_day: today,
        cutoff_ms: cutoff,
      },
      requireData: true,
      signal,
      schema: {
        parse(value: unknown): PublishedDay {
          const row = value as PublishedDay;
          if (
            !row ||
            typeof row.SnapshotDay !== 'string' ||
            !isValidIsoDate(row.SnapshotDay) ||
            typeof row.SnapshotGeneration !== 'number' ||
            !Number.isSafeInteger(row.SnapshotGeneration) ||
            row.SnapshotGeneration < 1 ||
            typeof row.PublishedAt !== 'string'
          ) {
            throw new Error('Invalid snapshot cleanup pointer');
          }
          return row;
        },
      },
    }),
  );
  if (
    pointers.length > 367 ||
    new Set(pointers.map((row) => row.SnapshotDay)).size !== pointers.length
  ) {
    throw new Error('Snapshot cleanup pointers exceed their bounded unique day set');
  }
  const eligible = pointers.filter((row) => {
    const published = Date.parse(`${row.PublishedAt.replace(' ', 'T').replace(/Z$/, '')}Z`);
    if (!Number.isFinite(published)) throw new Error('Invalid snapshot publication time');
    return published <= cutoff;
  });
  if (eligible.length === 0) return { kind: 'skip' };
  const fingerprint = await sha256Hex(
    JSON.stringify(eligible.map((row) => [row.SnapshotDay, row.SnapshotGeneration]).sort()),
  );
  if (
    fingerprint === candidate.previousFingerprint &&
    candidate.previousCleanupAt !== undefined &&
    now - candidate.previousCleanupAt < CLEANUP_RETRY_INTERVAL_MS
  ) {
    return { kind: 'skip' };
  }

  const org = sqlLiteral(candidate.orgId);
  const versions = eligible
    .map(
      (row) =>
        `(SnapshotDay = '${row.SnapshotDay}' AND SnapshotGeneration < ${row.SnapshotGeneration})`,
    )
    .join(' OR ');
  const supersededDays = eligible
    .map(
      (row) =>
        `(day = toDate('${row.SnapshotDay}') AND SnapshotGeneration < ${row.SnapshotGeneration})`,
    )
    .join(' OR ');

  return {
    kind: 'plan',
    plan: {
      orgId: candidate.orgId,
      fingerprint,
      previousCleanupAt: candidate.previousCleanupAt ?? 0,
      targetCondition: `OrgId = ${org} AND (${versions})`,
      manifestCondition: `OrgId = ${org} AND notEmpty(SnapshotDays) AND arrayAll(day -> (${supersededDays}), SnapshotDays)`,
    },
  };
}

/**
 * Packs org cleanup plans into chunks whose combined target and manifest SQL predicates each stay
 * within `maxConditionBytes`. Chunking stays at organization boundaries so cross-day manifest
 * `arrayAll` predicates for a single organization are never split across separate DELETE jobs.
 */
function packOrgCleanupChunks(
  plans: readonly OrgCleanupPlan[],
  maxConditionBytes: number,
): OrgCleanupPlan[][] {
  const chunks: OrgCleanupPlan[][] = [];
  let current: OrgCleanupPlan[] = [];

  for (const plan of plans) {
    if (current.length === 0) {
      current.push(plan);
      continue;
    }

    const next = [...current, plan];
    const nextTarget = combineConditions(next.map((item) => item.targetCondition));
    const nextManifest = combineConditions(next.map((item) => item.manifestCondition));
    if (
      utf8ByteLength(nextTarget) <= maxConditionBytes &&
      utf8ByteLength(nextManifest) <= maxConditionBytes
    ) {
      current = next;
    } else {
      chunks.push(current);
      current = [plan];
    }
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function combineConditions(conditions: readonly string[]): string {
  if (conditions.length === 1) {
    return conditions[0]!;
  }
  return conditions.map((condition) => `(${condition})`).join(' OR ');
}

function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

function failRemainingChunks(
  chunks: readonly OrgCleanupPlan[][],
  startIndex: number,
  error: string,
  failed: OrgCleanupFailure[],
): void {
  for (let index = startIndex; index < chunks.length; index++) {
    for (const plan of chunks[index]!) {
      failed.push({ orgId: plan.orgId, error });
    }
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex++;
      results[currentIndex] = await worker(items[currentIndex]!);
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

const MAX_DELETE_SLOT_ATTEMPTS = 5;
const MAX_RECONCILE_ROUNDS = 5;

async function ensureDeleteSlotReady(
  env: CleanupEnv,
  slot: DeleteSlotController,
  deadlineMs: number,
): Promise<void> {
  const state = await slot.inspect();
  if (state.kind === 'idle') return;
  if (state.kind === 'busy') {
    throw new Error('Another snapshot cleanup delete is already in progress');
  }
  if (state.kind === 'wait_job') {
    await waitForAndReleasePendingJob(env, slot, state.jobId, deadlineMs);
    return;
  }
  await reconcileUncertainDeleteSlot(
    env,
    slot,
    state.expectedOwner,
    state.datasource,
    state.startedAt,
    deadlineMs,
  );
}

async function acquireDeleteSlot(
  env: CleanupEnv,
  slot: DeleteSlotController,
  owner: string,
  datasource: string,
  deadlineMs: number,
): Promise<void> {
  for (let attempt = 0; attempt < MAX_DELETE_SLOT_ATTEMPTS; attempt++) {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw new Error('Tinybird deletion has not completed before its deadline');
    }
    const result = await slot.claim({
      owner,
      datasource,
      leaseDurationMs: remainingMs,
    });
    if (result.kind === 'claimed') return;
    if (result.kind === 'busy') {
      throw new Error('Another snapshot cleanup delete is already in progress');
    }
    if (result.kind === 'wait_job') {
      await waitForAndReleasePendingJob(env, slot, result.jobId, deadlineMs);
      continue;
    }
    await reconcileUncertainDeleteSlot(
      env,
      slot,
      result.expectedOwner,
      result.datasource,
      result.startedAt,
      deadlineMs,
    );
  }
  throw new Error('Another snapshot cleanup delete is already in progress');
}

async function waitForAndReleasePendingJob(
  env: CleanupEnv,
  slot: DeleteSlotController,
  jobId: string,
  deadlineMs: number,
): Promise<void> {
  await waitForTerminalDeleteJob(env, jobId, deadlineMs);
  await slot.release({ clearJobId: jobId });
}

async function waitForTerminalDeleteJob(
  env: CleanupEnv,
  jobId: string,
  deadlineMs: number,
): Promise<void> {
  if (Date.now() >= deadlineMs) {
    throw new Error('Tinybird deletion has not completed before its deadline');
  }
  try {
    await waitForDeleteRows(
      { baseUrl: env.TINYBIRD_HOST, token: env.TINYBIRD_AGENT_SNAPSHOT_CLEANUP_TOKEN },
      jobId,
      deadlineMs,
    );
  } catch (err) {
    // Only recognized terminal remote failures (error/cancelled/404/invalid ID) prove the remote
    // job is no longer running; transient or indeterminate status errors must keep the slot locked.
    if (isTerminalDeleteJobError(err)) {
      return;
    }
    const message = formatErrorMessage(err);
    if (message === 'Tinybird deletion status returned an unexpected status') {
      throw new Error(
        `${message} (jobId=${jobId}); after verifying the Tinybird delete_data job is terminal, clear via agentSnapshotCleanup:forceReleaseDeleteSlot`,
      );
    }
    throw err;
  }
}

async function reconcileUncertainDeleteSlot(
  env: CleanupEnv,
  slot: DeleteSlotController,
  expectedOwner: string,
  datasource: string | null,
  startedAt: number | null,
  deadlineMs: number,
): Promise<void> {
  for (let round = 0; round < MAX_RECONCILE_ROUNDS; round++) {
    if (Date.now() >= deadlineMs) {
      throw new Error('Tinybird deletion has not completed before its deadline');
    }
    let activeJobIds: string[];
    try {
      activeJobIds = await listActiveDeleteJobs({
        baseUrl: env.TINYBIRD_HOST,
        token: env.TINYBIRD_AGENT_SNAPSHOT_CLEANUP_TOKEN,
        datasource,
        submittedAtMs: startedAt,
        deadlineMs,
      });
    } catch (err) {
      const message = formatErrorMessage(err);
      if (message.includes('did not cover the uncertain submission window')) {
        throw new Error(
          `${message} (owner=${expectedOwner}, datasource=${datasource ?? 'unknown'}); after verifying no Tinybird delete_data job is active, clear via agentSnapshotCleanup:forceReleaseDeleteSlot`,
        );
      }
      throw err;
    }
    if (activeJobIds.length === 0) {
      await slot.release({ expectedUncertainOwner: expectedOwner });
      return;
    }
    // Keep the slot in 'uncertain' reconciliation state (without collapsing it to a single
    // pendingDeleteJobId) so retries after any timeout still re-list and wait for all active jobs.
    for (const jobId of activeJobIds) {
      await waitForTerminalDeleteJob(env, jobId, deadlineMs);
    }
  }
  throw new Error('Tinybird deletion has not completed before its deadline');
}

export async function deleteRowsAndWait(
  env: CleanupEnv,
  datasource: string,
  condition: string,
  deadlineMs: number,
  slot?: DeleteSlotController,
): Promise<void> {
  if (Date.now() >= deadlineMs) {
    throw new Error('Tinybird deletion has not completed before its deadline');
  }
  const attemptOwner = slot ? crypto.randomUUID() : undefined;
  if (slot && attemptOwner) {
    await acquireDeleteSlot(env, slot, attemptOwner, datasource, deadlineMs);
  }

  const options = {
    baseUrl: env.TINYBIRD_HOST,
    token: env.TINYBIRD_AGENT_SNAPSHOT_CLEANUP_TOKEN,
    datasource,
    condition,
    deadlineMs,
  };

  let jobId: string;
  try {
    jobId = await startDeleteRows(options);
  } catch (err) {
    if (slot && attemptOwner) {
      if (isDefinitiveDeleteRejection(err)) {
        await slot.release({ owner: attemptOwner });
      } else {
        await slot.markUncertain({ owner: attemptOwner }).catch(() => undefined);
      }
    }
    throw err;
  }

  if (slot && attemptOwner) {
    try {
      const recorded = await slot.recordJob({ owner: attemptOwner, jobId });
      if (!recorded) {
        throw new Error('Snapshot cleanup delete lease was lost before recording job receipt');
      }
    } catch (err) {
      await slot.markUncertain({ owner: attemptOwner }).catch(() => undefined);
      throw err;
    }
  }

  try {
    await waitForDeleteRows(options, jobId, deadlineMs);
    if (slot) {
      await slot.release({ clearJobId: jobId });
    }
  } catch (err) {
    if (slot && isTerminalDeleteJobError(err)) {
      await slot.release({ clearJobId: jobId });
    }
    throw err;
  }
}

function isDefinitiveDeleteRejection(error: unknown): boolean {
  const message = formatErrorMessage(error);
  if (
    message === 'Invalid delete datasource' ||
    message === 'Tinybird row deletion remained rate limited before its deadline' ||
    message === 'Tinybird row deletion failed: HTTP 429 without a valid retry delay'
  ) {
    return true;
  }
  const httpMatch = /^Tinybird row deletion failed: HTTP (\d{3})$/.exec(message);
  if (!httpMatch) return false;
  const status = Number(httpMatch[1]);
  return status >= 400 && status < 500 && status !== 408;
}

function isTerminalDeleteJobError(error: unknown): boolean {
  const message = formatErrorMessage(error);
  return (
    message === 'Tinybird deletion job failed' ||
    message === 'Tinybird deletion status failed: HTTP 404' ||
    message === 'Invalid Tinybird deletion job'
  );
}

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return false;
  return new Date(parsed).toISOString().slice(0, 10) === value;
}

export function sqlLiteral(value: string): string {
  return `'${value
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('\0', '\\0')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')}'`;
}

function formatErrorMessage(error: unknown): string {
  // Never forward raw Tinybird HTTP response bodies into batch results or Convex action logs.
  if (error instanceof TinybirdAuthError) {
    return 'Tinybird snapshot pointer query failed: HTTP 403';
  }
  if (error instanceof TinybirdQueryError) {
    return `Tinybird snapshot pointer query failed: HTTP ${error.status}`;
  }
  return error instanceof Error ? error.message : String(error);
}

async function withAbortTimeout<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`Snapshot cleanup pointer read timed out after ${timeoutMs}ms`);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  const work = run(controller.signal);
  work.catch(() => undefined);
  try {
    return await Promise.race([work, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
