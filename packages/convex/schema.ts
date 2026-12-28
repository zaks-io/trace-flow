import { defineSchema, defineTable } from 'convex/server';
import { v } from 'convex/values';
import { apiKeyPermissionValidator } from './apiKeyPermissions';
import { orgDeletionFields } from './admin/orgDeletionState';
import { modelPricingFields } from './billing/pricingSchema';
import { yearRecapFields } from './recapSchema';
import { providerQuotaReadingFields, providerQuotaSampleFields } from './providerQuotaSchema';
import { collectorScopesValidator, subscriptionTierValidator } from './validators';
import {
  sandboxBackupHandle,
  sandboxRunEventFields,
  sandboxRunFields,
} from './analystSandboxSchema';

export default defineSchema({
  users: defineTable({
    tokenIdentifier: v.string(),
    email: v.string(),
    name: v.optional(v.string()),
    picture: v.optional(v.string()),
    enabled: v.boolean(),
    orgId: v.optional(v.id('organizations')),
    inviteId: v.optional(v.id('invites')),
    isAdmin: v.optional(v.boolean()),
  })
    .index('by_token_identifier', ['tokenIdentifier'])
    .index('by_org_id', ['orgId'])
    .index('by_is_admin_enabled', ['isAdmin', 'enabled']),

  organizations: defineTable({
    name: v.string(),
    ownerId: v.id('users'),
    stripeCustomerId: v.optional(v.string()),
    onboardingCompletedAt: v.optional(v.number()),
    agentSnapshotCleanupFingerprint: v.optional(v.string()),
    agentSnapshotCleanupAt: v.optional(v.number()),
    agentIngestionMigrationId: v.optional(v.string()),
    // Durable whole-organization deletion gate. Cleared only when finalization marks the org deleted.
    deletionStartedAt: v.optional(v.number()),
    deletedAt: v.optional(v.number()),
  })
    .index('by_owner_id', ['ownerId'])
    .index('by_stripe_customer_id', ['stripeCustomerId']),

  orgDeletions: defineTable(orgDeletionFields).index('by_org', ['orgId']),

  subscriptions: defineTable({
    orgId: v.id('organizations'),
    tier: subscriptionTierValidator,
    status: v.union(
      v.literal('active'),
      v.literal('grace'),
      v.literal('suspended'),
      v.literal('canceled'),
    ),
    monthlyUnits: v.number(),
    addonUnits: v.number(),
    currentPeriodStart: v.number(),
    currentPeriodEnd: v.number(),
    currentPeriodOverageSpentCents: v.number(),
    addonPurchaseCount: v.number(),
    stripeSubscriptionId: v.optional(v.string()),
    stripePlanItemId: v.optional(v.string()),
    cancelAtPeriodEnd: v.optional(v.boolean()),
    // Overage controls (opt-in)
    autoOverage: v.optional(v.boolean()),
    overageCapCents: v.optional(v.number()),
    // Grace period -> suspended scheduler (transient)
    gracePeriodSchedulerId: v.optional(v.id('_scheduled_functions')),
    // Scheduled org data deletion after cancellation (transient)
    deletionSchedulerId: v.optional(v.id('_scheduled_functions')),
    // Auto-topup dedup (transient)
    autoTopupPendingSince: v.optional(v.number()),
  })
    .index('by_org_id', ['orgId'])
    .index('by_stripe_subscription_id', ['stripeSubscriptionId']),

  usage: defineTable({
    orgId: v.id('organizations'),
    periodStart: v.number(),
    periodEnd: v.number(),
    subscriptionUnitsUsed: v.number(),
    addonUnitsUsed: v.number(),
  }).index('by_org_id_period', ['orgId', 'periodStart']),

  apiKeys: defineTable({
    permissions: v.optional(v.array(apiKeyPermissionValidator)),
    analyticsKeyId: v.string(),
    keyPrefix: v.string(),
    expiresAt: v.number(),
    userId: v.id('users'),
    orgId: v.id('organizations'),
    name: v.optional(v.string()),
  })
    .index('by_analytics_key_id', ['analyticsKeyId'])
    .index('by_user_id', ['userId'])
    .index('by_org_id', ['orgId']),

  apiKeyErasures: defineTable({
    orgId: v.id('organizations'),
    analyticsKeyId: v.string(),
    createdAt: v.number(),
    secondPassAt: v.number(),
  }).index('by_org_id', ['orgId']),

  modelPricing: defineTable(modelPricingFields)
    .index('by_provider', ['provider'])
    .index('by_provider_model', ['provider', 'model']),

  analystThreads: defineTable({
    creatorUserId: v.id('users'),
    orgId: v.id('organizations'),
    agentThreadId: v.string(),
    title: v.string(),
    status: v.union(v.literal('active'), v.literal('archived')),
    updatedAt: v.number(),
    lastMessageAt: v.optional(v.number()),
    stopRequestedAt: v.optional(v.number()),
    // Retained until legacy production documents are cleared with approval.
    sandboxBackup: v.optional(v.object({ ...sandboxBackupHandle.fields, updatedAt: v.number() })),
  })
    .index('by_creator_updated', ['creatorUserId', 'updatedAt'])
    .index('by_creator_status_updated', ['creatorUserId', 'status', 'updatedAt'])
    .index('by_agent_thread_id', ['agentThreadId'])
    .index('by_org_id', ['orgId']),

  // Analyst LLM usage accumulates at write time. The legacy 'pi' variant remains
  // valid until production documents are cleared with approval.
  analystUsageLedger: defineTable({
    analystThreadId: v.id('analystThreads'),
    orgId: v.id('organizations'),
    creatorUserId: v.id('users'),
    agent: v.union(v.literal('analyst'), v.literal('pi')),
    totalTokens: v.number(),
    totalCost: v.number(),
    cacheReadTokens: v.number(),
    requests: v.number(),
    hasCost: v.boolean(),
    updatedAt: v.number(),
  })
    .index('by_thread', ['analystThreadId'])
    .index('by_thread_agent', ['analystThreadId', 'agent'])
    .index('by_org', ['orgId']),

  // Keep retired table validators until approved production data cleanup.
  analystSandboxRuns: defineTable(sandboxRunFields)
    .index('by_thread_updated', ['analystThreadId', 'updatedAt'])
    .index('by_creator_status_updated', ['creatorUserId', 'status', 'updatedAt'])
    .index('by_status_updated', ['status', 'updatedAt'])
    .index('by_org_id', ['orgId']),

  analystSandboxRunEvents: defineTable(sandboxRunEventFields)
    .index('by_run_seq', ['runId', 'seq'])
    .index('by_thread_seq', ['analystThreadId', 'seq'])
    .index('by_org_id', ['orgId']),

  costAlertChannels: defineTable({
    orgId: v.id('organizations'),
    name: v.string(),
    enabled: v.boolean(),
    config: v.union(
      v.object({
        type: v.literal('email'),
        recipients: v.array(v.string()),
      }),
      v.object({
        type: v.literal('webhook'),
        url: v.string(),
        secret: v.optional(v.string()),
        headers: v.optional(
          v.array(
            v.object({
              key: v.string(),
              value: v.string(),
            }),
          ),
        ),
      }),
    ),
    encryptionVersion: v.optional(v.number()),
    createdByUserId: v.id('users'),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index('by_org_id', ['orgId']),

  costAlerts: defineTable({
    orgId: v.id('organizations'),
    name: v.string(),
    enabled: v.boolean(),
    severity: v.union(v.literal('info'), v.literal('warning'), v.literal('error')),
    apiKeyIds: v.optional(v.array(v.id('apiKeys'))),
    scope: v.optional(
      v.object({
        provider: v.optional(v.string()),
        model: v.optional(v.string()),
        baggageOperation: v.optional(v.string()),
        baggageUserId: v.optional(v.string()),
      }),
    ),
    channelIds: v.array(v.id('costAlertChannels')),
    cooldownMinutes: v.number(),
    notifyOnRecovery: v.boolean(),
    condition: v.union(
      v.object({
        type: v.literal('absolute_spend_threshold'),
        window: v.union(
          v.literal('last_hour'),
          v.literal('last_24_hours'),
          v.literal('month_to_date'),
        ),
        thresholdUsd: v.number(),
      }),
      v.object({
        type: v.literal('projected_monthly_over'),
        thresholdUsd: v.number(),
      }),
      v.object({
        type: v.literal('single_request_cost_threshold'),
        window: v.union(
          v.literal('last_hour'),
          v.literal('last_24_hours'),
          v.literal('month_to_date'),
        ),
        thresholdUsd: v.number(),
      }),
      v.object({
        type: v.literal('hourly_spend_spike'),
        baselineHours: v.number(),
        multiplier: v.number(),
        minCurrentHourUsd: v.number(),
        minIncreaseUsd: v.number(),
      }),
      v.object({
        type: v.literal('model_approval_and_pricing'),
        window: v.union(
          v.literal('last_hour'),
          v.literal('last_24_hours'),
          v.literal('month_to_date'),
        ),
        approvedModels: v.array(
          v.object({
            provider: v.string(),
            model: v.string(),
            allowZeroCost: v.optional(v.boolean()),
          }),
        ),
      }),
    ),
    createdByUserId: v.id('users'),
    updatedByUserId: v.id('users'),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index('by_org_id', ['orgId']),

  costAlertStates: defineTable({
    orgId: v.id('organizations'),
    costAlertId: v.id('costAlerts'),
    active: v.boolean(),
    lastEvaluatedAt: v.number(),
    lastNotificationAt: v.optional(v.number()),
    lastTriggeredAt: v.optional(v.number()),
    lastRecoveredAt: v.optional(v.number()),
    lastMetricValue: v.optional(v.number()),
    lastMetricLabel: v.optional(v.string()),
    lastSummary: v.optional(v.string()),
    lastDeliveryError: v.optional(v.string()),
  })
    .index('by_org_id', ['orgId'])
    .index('by_alert_id', ['costAlertId']),

  costAlertDeliveries: defineTable({
    orgId: v.id('organizations'),
    costAlertId: v.optional(v.id('costAlerts')),
    channelId: v.id('costAlertChannels'),
    eventType: v.union(v.literal('triggered'), v.literal('recovered'), v.literal('test')),
    status: v.union(v.literal('success'), v.literal('failed')),
    idempotencyKey: v.string(),
    payloadSummary: v.string(),
    attemptedAt: v.number(),
    deliveredAt: v.optional(v.number()),
    error: v.optional(v.string()),
  })
    .index('by_org_id', ['orgId'])
    .index('by_org_id_attempted_at', ['orgId', 'attemptedAt'])
    .index('by_attempted_at', ['attemptedAt'])
    .index('by_alert_id', ['costAlertId'])
    .index('by_channel_id', ['channelId'])
    .index('by_idempotency_key', ['idempotencyKey']),

  costAlertMonitors: defineTable({
    orgId: v.id('organizations'),
    schedulerId: v.optional(v.id('_scheduled_functions')),
    nextEvaluationAt: v.optional(v.number()),
    lastEvaluatedAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
  })
    .index('by_org_id', ['orgId'])
    .index('by_next_evaluation', ['nextEvaluationAt']),

  mcpSessions: defineTable({
    sessionId: v.string(),
    userId: v.id('users'),
    protocolVersion: v.string(),
    state: v.union(v.literal('initializing'), v.literal('ready'), v.literal('shutdown')),
    expiresAt: v.number(),
  })
    .index('by_session_id', ['sessionId'])
    .index('by_user_id', ['userId']),

  mcpRefreshTokens: defineTable({
    hashedTokenId: v.string(),
    userId: v.id('users'),
    clientId: v.optional(v.string()),
    resource: v.optional(v.string()),
    auth0RefreshToken: v.string(),
    encryptionVersion: v.number(),
    expiresAt: v.number(),
    rotatedAt: v.optional(v.number()),
    successorCount: v.optional(v.number()),
  })
    .index('by_token_id', ['hashedTokenId'])
    .index('by_user_id', ['userId']),

  mcpClients: defineTable({
    clientId: v.string(),
    redirectUris: v.array(v.string()),
    clientName: v.optional(v.string()),
  }).index('by_client_id', ['clientId']),

  mcpAuthCodes: defineTable({
    codeHash: v.string(),
    userId: v.id('users'),
    clientId: v.optional(v.string()),
    redirectUri: v.string(),
    resource: v.optional(v.string()),
    codeChallenge: v.optional(v.string()),
    codeChallengeMethod: v.optional(v.string()),
    auth0RefreshToken: v.string(),
    encryptionVersion: v.number(),
    expiresAt: v.number(),
    used: v.boolean(),
  }).index('by_code_hash', ['codeHash']),

  invites: defineTable({
    email: v.string(),
    invitedBy: v.id('users'),
    orgId: v.optional(v.id('organizations')),
    status: v.union(v.literal('pending'), v.literal('accepted'), v.literal('expired')),
    token: v.string(),
    acceptedAt: v.optional(v.number()),
    expiresAt: v.number(),
  })
    .index('by_email', ['email'])
    .index('by_email_status', ['email', 'status'])
    .index('by_token', ['token'])
    .index('by_status', ['status'])
    .index('by_org_id_status', ['orgId', 'status']),

  organizationMembers: defineTable({
    orgId: v.id('organizations'),
    userId: v.id('users'),
    role: v.union(v.literal('owner'), v.literal('member')),
    status: v.union(v.literal('active'), v.literal('removed')),
    invitedAt: v.optional(v.number()),
    joinedAt: v.optional(v.number()),
    removedAt: v.optional(v.number()),
  })
    .index('by_org_id', ['orgId'])
    .index('by_user_id', ['userId'])
    .index('by_user_org', ['userId', 'orgId'])
    .index('by_org_id_status', ['orgId', 'status']),

  addonPurchases: defineTable({
    orgId: v.id('organizations'),
    triggeredByUserId: v.optional(v.id('users')),
    units: v.number(),
    amountCents: v.number(),
    stripePaymentIntentId: v.string(),
    stripeInvoiceId: v.optional(v.string()),
    mode: v.union(v.literal('manual'), v.literal('auto')),
    periodStart: v.number(),
  })
    .index('by_org_id', ['orgId'])
    .index('by_payment_intent', ['stripePaymentIntentId']),

  stripeEvents: defineTable({
    eventId: v.string(),
    eventType: v.string(),
    stripeObjectId: v.optional(v.string()),
    status: v.union(v.literal('processing'), v.literal('processed'), v.literal('failed')),
    processingStartedAt: v.optional(v.number()),
    processedAt: v.optional(v.number()),
    error: v.optional(v.string()),
  })
    .index('by_event_id', ['eventId'])
    .index('by_status_processed_at', ['status', 'processedAt']),

  waitlist: defineTable({
    email: v.string(),
    source: v.optional(v.string()),
    confirmed: v.boolean(),
    confirmationToken: v.string(),
    notifiedAt: v.optional(v.number()),
  })
    .index('by_email', ['email'])
    .index('by_confirmation_token', ['confirmationToken']),

  feedback: defineTable({
    userId: v.id('users'),
    message: v.string(),
  }).index('by_user_id', ['userId']),

  // Hidden desktop Collector Credentials. Separate from user-facing `apiKeys`:
  // never shown on the API Keys page, never an `api_keys` JWT fixed_param, and
  // cannot call the Proxy. Only the SHA-256 hash of the secret is stored; the
  // plaintext is returned once at mint and lives in the desktop's Stronghold.
  collectorCredentials: defineTable({
    hashedSecret: v.string(),
    orgId: v.id('organizations'),
    userId: v.id('users'),
    collectorId: v.string(),
    name: v.optional(v.string()),
    platform: v.optional(v.string()),
    lastSeenAt: v.optional(v.number()),
    status: v.union(v.literal('active'), v.literal('revoked')),
    expiresAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
    scopes: collectorScopesValidator,
  })
    .index('by_org_id', ['orgId'])
    .index('by_user_id', ['userId'])
    .index('by_hashed_secret', ['hashedSecret']),

  // One-time codes from a Collector sign-in. The Collector redeems one with its PKCE verifier for a
  // newly minted Collector Credential, so the credential never travels in a redirect URL. Only a
  // hash of each code is stored; codes expire after ten minutes.
  collectorLoginCodes: defineTable({
    codeHash: v.string(),
    userId: v.id('users'),
    codeChallenge: v.string(),
    expiresAt: v.number(),
    scopes: collectorScopesValidator,
  }).index('by_code_hash', ['codeHash']),

  // The latest reading of each coding subscription a user reports, private to that user.
  providerQuotas: defineTable({
    orgId: v.id('organizations'),
    userId: v.id('users'),
    ...providerQuotaReadingFields,
    observedAt: v.number(),
  })
    .index('by_org_user_account', ['orgId', 'userId', 'provider', 'accountKey'])
    .index('by_org_user_observed_at', ['orgId', 'userId', 'observedAt'])
    .index('by_observed_at', ['observedAt']),

  // Quota history, one row per limit each time its percentage or reset changes.
  providerQuotaSamples: defineTable({
    orgId: v.id('organizations'),
    userId: v.id('users'),
    ...providerQuotaSampleFields,
    observedAt: v.number(),
  })
    .index('by_org_user_window', [
      'orgId',
      'userId',
      'provider',
      'accountKey',
      'windowKey',
      'observedAt',
    ])
    .index('by_observed_at', ['observedAt']),

  // One person's year in review, built once and deleted a year later.
  yearRecaps: defineTable(yearRecapFields)
    .index('by_org_id', ['orgId'])
    .index('by_org_user_year', ['orgId', 'userId', 'year'])
    .index('by_requested_at', ['requestedAt']),

  // First-writer ownership claim for an Agent Session. The first accepted upload
  // of `OrgId + session_pk` claims it for that `UserId`; while retained, a later
  // upload of the same transcript under a different user is a `session_owner_conflict`,
  // not an overwrite. Active owner uploads refresh `lastSeenAt` (at most daily),
  // and weekly cleanup prunes claims inactive for over 400 days (past Tinybird's
  // 365-day fact TTL). `by_org_session` is the OCC first-writer guard.
  agentSessionOwners: defineTable({
    orgId: v.id('organizations'),
    sessionPk: v.string(),
    userId: v.id('users'),
    collectorId: v.string(),
    claimedAt: v.number(),
    lastSeenAt: v.optional(v.number()),
  })
    .index('by_org_session', ['orgId', 'sessionPk'])
    .index('by_last_seen_at', ['lastSeenAt']),

  // Singleton coordination state for hourly Agent snapshot cleanup sweeps so
  // multi-page sweeps past 300+ organizations never overlap ClickHouse DELETE
  // mutations across hourly cron ticks and can resume after interrupted pages.
  agentSnapshotCleanupState: defineTable({
    key: v.literal('singleton'),
    cursor: v.optional(v.string()),
    activeBatchSchedulerId: v.optional(v.id('_scheduled_functions')),
    nextPageSchedulerId: v.optional(v.id('_scheduled_functions')),
    pendingDeleteJobId: v.optional(v.string()),
    pendingDeleteOwner: v.optional(v.string()),
    pendingDeleteDatasource: v.optional(v.string()),
    pendingDeleteStatus: v.optional(
      v.union(v.literal('submitting'), v.literal('running'), v.literal('uncertain')),
    ),
    pendingDeleteStartedAt: v.optional(v.number()),
    pendingDeleteLeaseExpiresAt: v.optional(v.number()),
    updatedAt: v.number(),
  }).index('by_key', ['key']),

  // Progress of the weekly sweep that deletes expired agent history. While the row
  // exists, a sweep is running or skipped a table, and no organization can join or leave Unlimited.
  agentHistoryExpiryState: defineTable({
    key: v.literal('singleton'),
    oldestDay: v.string(),
    tableIndex: v.number(),
    cursor: v.union(v.string(), v.null()),
    attempts: v.number(),
    failedTables: v.array(v.string()),
    nextRunId: v.optional(v.id('_scheduled_functions')),
    leaseExpiresAt: v.optional(v.number()),
  }).index('by_key', ['key']),

  // Worker-side compatibility policy, owned in Convex (not env vars) so minimum
  // versions and the emergency denylist change without a Worker deploy. The
  // ingest Worker edge-caches the active row; an empty table makes it fail closed
  // with `policy_unavailable`. Latest row by `updatedAt` is active.
  collectorCompatibilityPolicy: defineTable({
    minDesktopVersion: v.string(),
    minParserVersion: v.string(),
    denylistedVersions: v.array(v.string()),
    updatedByUserId: v.optional(v.id('users')),
    updatedAt: v.number(),
  }).index('by_updated_at', ['updatedAt']),
});
