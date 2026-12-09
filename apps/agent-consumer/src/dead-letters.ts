import * as Sentry from '@sentry/cloudflare';
import * as sentryTracing from '@trace-flow/utils/sentry-tracing';
import { DurableObject } from 'cloudflare:workers';
import { axiomConfigFromEnv, createLogger, type AxiomEnvLike } from '@trace-flow/logging';
import {
  requireReconcileAction,
  requireRecoveryReason,
  TinybirdRecoveryStore,
  type ReconcileRecoveryInput,
  type RecoveryPage,
  type RecoveryPageOptions,
  type RecoveryRecord,
} from '@trace-flow/tinybird-client/recovery';
import { DlqCleanup } from './dlq-cleanup';
import { sentryTracesSampleRate } from '@trace-flow/utils';

export interface AgentDeadLettersEnv extends AxiomEnvLike {
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  CF_VERSION_METADATA?: { id: string };
}

export const AGENT_DEAD_LETTERS_INSTANCE_NAME = '__dlq__';

class AgentDeadLettersBase extends DurableObject<AgentDeadLettersEnv> {
  private readonly recovery: TinybirdRecoveryStore;

  constructor(state: DurableObjectState, env: AgentDeadLettersEnv) {
    super(state, env);
    this.recovery = new TinybirdRecoveryStore(state.storage);
    void this.ctx.blockConcurrencyWhile(() => Promise.resolve(this.recovery.initialize()));
  }

  preserveDlq(payload: string, outcome: string, dedupeKey: string): RecoveryRecord {
    const record = this.recovery.preserveDlq(payload, outcome, dedupeKey);
    const logger = createLogger({
      service: 'agent-consumer',
      runtime: 'durable-object',
      component: 'agent-dead-letters',
      axiom: axiomConfigFromEnv(this.env),
    });
    logger.info('agent_dead_letters.preserved', {
      databaseSizeBytes: this.ctx.storage.sql.databaseSize,
      blockedCount: this.recovery.countBlockedRecords(),
      environment: this.env.SENTRY_ENVIRONMENT ?? 'development',
    });
    this.ctx.waitUntil(logger.flush());
    return record;
  }

  discardDlq(recoveryId: number, expectedPayloadSha256: string): Promise<void> {
    return new DlqCleanup(this.ctx.storage, this.recovery).discard(
      recoveryId,
      expectedPayloadSha256,
    );
  }

  discardOrganizationDlq(
    orgId: string,
    input: { afterId?: number; limit?: number } = {},
  ): { deleted: number; nextAfterId: number | null } {
    return new DlqCleanup(this.ctx.storage, this.recovery).discardOrganization(orgId, input);
  }

  listRecovery(options: RecoveryPageOptions = {}): RecoveryPage {
    return this.recovery.list(options);
  }

  reconcileRecovery(input: ReconcileRecoveryInput): RecoveryRecord {
    requireRecoveryReason(input.reason);
    const record = this.recovery.get(input.recoveryId);
    requireReconcileAction(record, input.action);
    return this.recovery.resolve(record.id, input.action, input.reason);
  }
}

export const AgentDeadLetters = Sentry.instrumentDurableObjectWithSentry(
  (env: AgentDeadLettersEnv) => ({
    dsn: env.SENTRY_DSN,
    release: env.CF_VERSION_METADATA?.id,
    environment: env.SENTRY_ENVIRONMENT ?? 'development',
    tracesSampleRate: sentryTracesSampleRate(env.SENTRY_ENVIRONMENT ?? 'development'),
    tracePropagationTargets: sentryTracing.TRACE_FLOW_PROPAGATION_TARGETS,
    ...sentryTracing.sentryRequestPrivacy(),
    ignoreSpans: sentryTracing.DURABLE_OBJECT_IGNORED_SPANS,
    // Match the caller so RPC instrumentation strips metadata before invoking business methods.
    enableRpcTracePropagation: true,
  }),
  AgentDeadLettersBase,
);

export type AgentDeadLettersInstance = InstanceType<typeof AgentDeadLetters>;
