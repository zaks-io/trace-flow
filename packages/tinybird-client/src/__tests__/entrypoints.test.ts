import { describe, expect, it } from 'vitest';
import * as root from '../index';
import * as read from '../read';
import * as ingest from '../ingest';
import * as recovery from '../recovery';
import * as admin from '../admin';
import * as agentDatasources from '../agentDatasources';
import type {
  DeleteRowsOptions,
  FetchPipeOptions,
  ListActiveDeleteJobsOptions,
  PipeParam,
  ReconcileRecoveryInput,
  RecoveryClassification,
  RecoveryKind,
  RecoveryPage,
  RecoveryPageOptions,
  RecoveryRecord,
  RecoveryState,
  ReplayDlqInput,
  RunAdminSqlOptions,
  StartTinybirdQuerySpanOptions,
  TinybirdInsertFailureClassification,
  TinybirdInsertFailureReason,
} from '../index';
import type {
  FetchPipeOptions as ReadFetchPipeOptions,
  PipeParam as ReadPipeParam,
  StartTinybirdQuerySpanOptions as ReadStartTinybirdQuerySpanOptions,
} from '../read';
import type {
  TinybirdInsertFailureClassification as IngestFailureClassification,
  TinybirdInsertFailureReason as IngestFailureReason,
} from '../ingest';
import type {
  ReconcileRecoveryInput as RecoveryReconcileInput,
  RecoveryClassification as RecoveryEntryClassification,
  RecoveryKind as RecoveryEntryKind,
  RecoveryPage as RecoveryEntryPage,
  RecoveryPageOptions as RecoveryEntryPageOptions,
  RecoveryRecord as RecoveryEntryRecord,
  RecoveryState as RecoveryEntryState,
  ReplayDlqInput as RecoveryReplayDlqInput,
} from '../recovery';
import type {
  DeleteRowsOptions as AdminDeleteRowsOptions,
  ListActiveDeleteJobsOptions as AdminListActiveDeleteJobsOptions,
  RunAdminSqlOptions as AdminRunAdminSqlOptions,
} from '../admin';

// Compile-time assertions that root and focused subpath types remain identical.
type AssertAssignable<T, _U extends T> = true;
type _TypeCompatChecks = [
  AssertAssignable<FetchPipeOptions, ReadFetchPipeOptions>,
  AssertAssignable<ReadFetchPipeOptions, FetchPipeOptions>,
  AssertAssignable<PipeParam, ReadPipeParam>,
  AssertAssignable<StartTinybirdQuerySpanOptions, ReadStartTinybirdQuerySpanOptions>,
  AssertAssignable<TinybirdInsertFailureClassification, IngestFailureClassification>,
  AssertAssignable<TinybirdInsertFailureReason, IngestFailureReason>,
  AssertAssignable<ReconcileRecoveryInput, RecoveryReconcileInput>,
  AssertAssignable<RecoveryClassification, RecoveryEntryClassification>,
  AssertAssignable<RecoveryKind, RecoveryEntryKind>,
  AssertAssignable<RecoveryPage, RecoveryEntryPage>,
  AssertAssignable<RecoveryPageOptions, RecoveryEntryPageOptions>,
  AssertAssignable<RecoveryRecord, RecoveryEntryRecord>,
  AssertAssignable<RecoveryState, RecoveryEntryState>,
  AssertAssignable<ReplayDlqInput, RecoveryReplayDlqInput>,
  AssertAssignable<DeleteRowsOptions, AdminDeleteRowsOptions>,
  AssertAssignable<ListActiveDeleteJobsOptions, AdminListActiveDeleteJobsOptions>,
  AssertAssignable<AdminListActiveDeleteJobsOptions, ListActiveDeleteJobsOptions>,
  AssertAssignable<RunAdminSqlOptions, AdminRunAdminSqlOptions>,
];
const typeCompatVerified: _TypeCompatChecks[number] = true;

describe('@trace-flow/tinybird-client entry points', () => {
  it('keeps package-root exports backward-compatible with every focused subpath', () => {
    expect(typeCompatVerified).toBe(true);

    // Read surface
    expect(root.fetchPipe).toBe(read.fetchPipe);
    expect(root.TinybirdAuthError).toBe(read.TinybirdAuthError);
    expect(root.TinybirdQueryError).toBe(read.TinybirdQueryError);
    expect(root.startTinybirdQuerySpan).toBe(read.startTinybirdQuerySpan);
    expect(root.recordTinybirdResponse).toBe(read.recordTinybirdResponse);
    expect(root.recordTinybirdStatistics).toBe(read.recordTinybirdStatistics);

    // Ingest surface
    expect(root.insertRows).toBe(ingest.insertRows);
    expect(root.classifyTinybirdInsertFailure).toBe(ingest.classifyTinybirdInsertFailure);
    expect(root.describeTinybirdInsertFailure).toBe(ingest.describeTinybirdInsertFailure);
    expect(root.shouldRetryTinybirdInsert).toBe(ingest.shouldRetryTinybirdInsert);
    expect(root.TinybirdInsertError).toBe(ingest.TinybirdInsertError);

    // Recovery store surface
    expect(root.TinybirdRecoveryStore).toBe(recovery.TinybirdRecoveryStore);
    expect(root.requireReconcileAction).toBe(recovery.requireReconcileAction);
    expect(root.requireRecoveryReason).toBe(recovery.requireRecoveryReason);
    expect(root.serializeTinybirdFailure).toBe(recovery.serializeTinybirdFailure);
    expect(root.splitUtf8Chunks).toBe(recovery.splitUtf8Chunks);

    // Admin / deletion surface
    expect(root.runAdminSql).toBe(admin.runAdminSql);
    expect(root.runAdminSqlNoResult).toBe(admin.runAdminSqlNoResult);
    expect(root.listActiveDeleteJobs).toBe(admin.listActiveDeleteJobs);
    expect(root.startDeleteRows).toBe(admin.startDeleteRows);
    expect(root.waitForDeleteRows).toBe(admin.waitForDeleteRows);

    // Agent datasources surface
    expect(root.AGENT_SNAPSHOT_TARGETS).toBe(agentDatasources.AGENT_SNAPSHOT_TARGETS);
  });

  it('keeps focused subpaths separated by capability', () => {
    expect(Object.keys(read).sort()).toEqual([
      'TinybirdAuthError',
      'TinybirdQueryError',
      'fetchPipe',
      'recordTinybirdResponse',
      'recordTinybirdStatistics',
      'startTinybirdQuerySpan',
    ]);
    expect('TinybirdRecoveryStore' in read).toBe(false);
    expect('startDeleteRows' in read).toBe(false);
    expect('runAdminSql' in read).toBe(false);
    expect('insertRows' in read).toBe(false);

    expect(Object.keys(ingest).sort()).toEqual([
      'TinybirdInsertError',
      'classifyTinybirdInsertFailure',
      'describeTinybirdInsertFailure',
      'insertRows',
      'shouldRetryTinybirdInsert',
    ]);
    expect('TinybirdRecoveryStore' in ingest).toBe(false);
    expect('fetchPipe' in ingest).toBe(false);
    expect('startDeleteRows' in ingest).toBe(false);

    expect(Object.keys(recovery).sort()).toEqual([
      'TinybirdRecoveryStore',
      'requireReconcileAction',
      'requireRecoveryReason',
      'serializeTinybirdFailure',
      'splitUtf8Chunks',
    ]);
    expect('fetchPipe' in recovery).toBe(false);
    expect('insertRows' in recovery).toBe(false);
    expect('startDeleteRows' in recovery).toBe(false);
    expect('runAdminSql' in recovery).toBe(false);

    expect(Object.keys(admin).sort()).toEqual([
      'listActiveDeleteJobs',
      'runAdminSql',
      'runAdminSqlNoResult',
      'startDeleteRows',
      'waitForDeleteRows',
    ]);
    expect('TinybirdRecoveryStore' in admin).toBe(false);
    expect('fetchPipe' in admin).toBe(false);
    expect('insertRows' in admin).toBe(false);

    expect(Object.keys(agentDatasources)).toEqual(['AGENT_SNAPSHOT_TARGETS']);
  });
});
