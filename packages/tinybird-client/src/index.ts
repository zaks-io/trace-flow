export { fetchPipe } from './fetchPipe';
export type { FetchPipeOptions, PipeParam } from './fetchPipe';
export { runAdminSql, runAdminSqlNoResult } from './runAdminSql';
export type { RunAdminSqlOptions } from './runAdminSql';
export {
  recordTinybirdResponse,
  recordTinybirdStatistics,
  startTinybirdQuerySpan,
} from './tracing';
export type { StartTinybirdQuerySpanOptions } from './tracing';
export {
  classifyTinybirdInsertFailure,
  describeTinybirdInsertFailure,
  insertRows,
  shouldRetryTinybirdInsert,
} from './insertRows';
export type { TinybirdInsertFailureClassification } from './insertRows';
export { TinybirdAuthError, TinybirdQueryError, TinybirdInsertError } from './errors';
export type { TinybirdInsertFailureReason } from './errors';
export {
  TinybirdRecoveryStore,
  requireReconcileAction,
  requireRecoveryReason,
  serializeTinybirdFailure,
  splitUtf8Chunks,
} from './recovery';
export type {
  ReconcileRecoveryInput,
  RecoveryClassification,
  RecoveryKind,
  RecoveryPage,
  RecoveryPageOptions,
  RecoveryRecord,
  RecoveryState,
  ReplayDlqInput,
} from './recovery';

export { listActiveDeleteJobs, startDeleteRows, waitForDeleteRows } from './deleteRows';
export type { DeleteRowsOptions, ListActiveDeleteJobsOptions } from './deleteRows';
export { AGENT_SNAPSHOT_TARGETS } from './agentDatasources';
