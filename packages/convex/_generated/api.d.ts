/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";
import type { GenericId as Id } from "convex/values";

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: {
  admin: {
    admin: {
      deleteOrgData: FunctionReference<
        "action",
        "public",
        { orgId: Id<"organizations">; reportProgress?: boolean },
        | {
            convexDeleted: {
              addonPurchases: number;
              agentSessionOwners: number;
              alerts?: number;
              analystUsage: number;
              apiKeys: number;
              collectorCredentials: number;
              invites: number;
              mcpRefreshTokens: number;
              mcpSessions: number;
              membersRemoved: number;
              providerQuotaSamples?: number;
              providerQuotas?: number;
              usage: number;
            };
            failed: boolean;
            leaseExpiresAt?: number;
            nextRunAt?: number;
            orgName: string;
            step:
              | "agentIngestion"
              | "tinybird"
              | "convexRecords"
              | "billing"
              | "analyst"
              | "finalSweep"
              | "complete";
            stripe: "pending" | "canceled" | "no_subscription" | "unknown";
            tinybirdDatasources?: Array<string>;
          }
        | {
            analystErasureAt: null | number;
            convexDeleted: {
              addonPurchases: number;
              agentSessionOwners: number;
              alerts?: number;
              analystUsage: number;
              apiKeys: number;
              collectorCredentials: number;
              invites: number;
              mcpRefreshTokens: number;
              mcpSessions: number;
              membersRemoved: number;
              providerQuotaSamples?: number;
              providerQuotas?: number;
              usage: number;
            };
            stripeCanceled: boolean;
            tinybirdResults:
              | { deleted: false; reason: string }
              | {
                  deleted: true;
                  results: Record<string, { success: boolean }>;
                };
          }
      >;
      forceActivateAndVerify: FunctionReference<
        "action",
        "public",
        {
          monthlyUnits?: number;
          orgId: Id<"organizations">;
          periodDays?: number;
          tier?: "hobby" | "pro" | "unlimited";
        },
        { kvVerified: boolean; success: boolean }
      >;
      listOrgs: FunctionReference<
        "query",
        "public",
        {},
        Array<{
          _creationTime: number;
          _id: Id<"organizations">;
          agentIngestionMigrationId?: string;
          agentSnapshotCleanupAt?: number;
          agentSnapshotCleanupFingerprint?: string;
          deletedAt?: number;
          deletionStartedAt?: number;
          name: string;
          onboardingCompletedAt?: number;
          ownerId: Id<"users">;
          stripeCustomerId?: string;
        }>
      >;
      listOrgSubscriptionHealth: FunctionReference<
        "query",
        "public",
        {},
        Array<{
          _id: Id<"organizations">;
          issues: Array<
            "no_subscription" | "period_expired" | "suspended" | "canceled"
          >;
          name: string;
          ownerEmail?: string;
          subscription: null | {
            _id: Id<"subscriptions">;
            addonUnits: number;
            currentPeriodEnd: number;
            currentPeriodStart: number;
            monthlyUnits: number;
            status: "active" | "grace" | "suspended" | "canceled";
            stripeSubscriptionId?: string;
            tier: "hobby" | "pro" | "unlimited";
          };
        }>
      >;
      orgDeletionStatus: FunctionReference<
        "query",
        "public",
        { orgId: Id<"organizations"> },
        null | {
          convexDeleted: {
            addonPurchases: number;
            agentSessionOwners: number;
            alerts?: number;
            analystUsage: number;
            apiKeys: number;
            collectorCredentials: number;
            invites: number;
            mcpRefreshTokens: number;
            mcpSessions: number;
            membersRemoved: number;
            providerQuotaSamples?: number;
            providerQuotas?: number;
            usage: number;
          };
          failed: boolean;
          leaseExpiresAt?: number;
          nextRunAt?: number;
          orgName: string;
          step:
            | "agentIngestion"
            | "tinybird"
            | "convexRecords"
            | "billing"
            | "analyst"
            | "finalSweep"
            | "complete";
          stripe: "pending" | "canceled" | "no_subscription" | "unknown";
          tinybirdDatasources?: Array<string>;
        }
      >;
      stats: FunctionReference<
        "query",
        "public",
        {},
        {
          apiKeyCount: number;
          modelPricingCount: number;
          orgCount: number;
          subscriptionCount: number;
          tierBreakdown: { hobby: number; pro: number; unlimited: number };
          userCount: number;
        }
      >;
    };
    adminAnalytics: {
      exportExplorerCsv: FunctionReference<
        "action",
        "public",
        {
          endTimeMs: number;
          isSse?: "0" | "1";
          limit?: number;
          model?: string;
          operation?: string;
          orgId?: string;
          provider?: string;
          skipReason?: string;
          startTimeMs: number;
          statusCode?: string;
        },
        { csv: string; filename: string; rowCount: number }
      >;
      getDashboard: FunctionReference<
        "action",
        "public",
        {
          endTimeMs: number;
          isSse?: "0" | "1";
          model?: string;
          operation?: string;
          orgId?: string;
          provider?: string;
          skipReason?: string;
          startTimeMs: number;
          statusCode?: string;
        },
        {
          breakdowns: {
            model: Array<{
              dimension: string;
              p95LatencyMs: number;
              requestCount: number;
              responseBytes: number;
              serverErrorCount: number;
              serverErrorRate: number;
              skipCount: number;
              skipRate: number;
              totalTokens: number;
            }>;
            operation: Array<{
              dimension: string;
              p95LatencyMs: number;
              requestCount: number;
              responseBytes: number;
              serverErrorCount: number;
              serverErrorRate: number;
              skipCount: number;
              skipRate: number;
              totalTokens: number;
            }>;
            orgId: Array<{
              dimension: string;
              p95LatencyMs: number;
              requestCount: number;
              responseBytes: number;
              serverErrorCount: number;
              serverErrorRate: number;
              skipCount: number;
              skipRate: number;
              totalTokens: number;
            }>;
            provider: Array<{
              dimension: string;
              p95LatencyMs: number;
              requestCount: number;
              responseBytes: number;
              serverErrorCount: number;
              serverErrorRate: number;
              skipCount: number;
              skipRate: number;
              totalTokens: number;
            }>;
            skipReason: Array<{
              dimension: string;
              p95LatencyMs: number;
              requestCount: number;
              responseBytes: number;
              serverErrorCount: number;
              serverErrorRate: number;
              skipCount: number;
              skipRate: number;
              totalTokens: number;
            }>;
            statusCode: Array<{
              dimension: string;
              p95LatencyMs: number;
              requestCount: number;
              responseBytes: number;
              serverErrorCount: number;
              serverErrorRate: number;
              skipCount: number;
              skipRate: number;
              totalTokens: number;
            }>;
          };
          dataset: string;
          filterOptions: {
            models: Array<string>;
            operations: Array<string>;
            orgIds: Array<string>;
            providers: Array<string>;
            skipReasons: Array<string>;
            statusCodes: Array<string>;
          };
          granularity: string;
          summary: {
            avgLatencyMs: number;
            avgTtfbMs: number;
            cacheReadTokens: number;
            completionTokens: number;
            p50LatencyMs: number;
            p95LatencyMs: number;
            p95TtfbMs: number;
            p99LatencyMs: number;
            promptTokens: number;
            requestCount: number;
            responseBytes: number;
            serverErrorCount: number;
            serverErrorRate: number;
            skipCount: number;
            skipRate: number;
            totalTokens: number;
          };
          timeseries: Array<{
            bucket: string;
            p95LatencyMs: number;
            p95TtfbMs: number;
            requestCount: number;
            responseBytes: number;
            serverErrorRate: number;
            skipRate: number;
            totalTokens: number;
          }>;
        }
      >;
      getExplorerRows: FunctionReference<
        "action",
        "public",
        {
          endTimeMs: number;
          isSse?: "0" | "1";
          limit?: number;
          model?: string;
          offset?: number;
          operation?: string;
          orgId?: string;
          provider?: string;
          skipReason?: string;
          startTimeMs: number;
          statusCode?: string;
        },
        {
          columns: Array<{ name: string; type: string }>;
          hasMore: boolean;
          limit: number;
          offset: number;
          rows: Array<{
            cacheReadTokens: number;
            completionTokens: number;
            isServerError: number;
            isSse: string;
            model: string;
            operation: string;
            orgId: string;
            prepLatencyMs: number;
            promptTokens: number;
            provider: string;
            responseBytes: number;
            sampleInterval: number;
            skipReason: string;
            statusCode: string;
            timestamp: string;
            totalLatencyMs: number;
            totalTokens: number;
            ttfbMs: number;
          }>;
          sql: string;
        }
      >;
      runAdvancedQuery: FunctionReference<
        "action",
        "public",
        { endTimeMs: number; limit?: number; sql: string; startTimeMs: number },
        {
          columns: Array<{ name: string; type: string }>;
          rowCount: number;
          rows: Array<Array<string>>;
          sql: string;
        }
      >;
    };
  };
  alerts: {
    list: FunctionReference<"query", "public", {}, Array<any>>;
    listEnabled: FunctionReference<"query", "public", {}, Array<any>>;
  };
  analyst: {
    conversationUsageSummary: FunctionReference<
      "query",
      "public",
      { threadId: Id<"analystThreads"> },
      any
    >;
    listMessages: FunctionReference<
      "query",
      "public",
      {
        paginationOpts: {
          cursor: string | null;
          endCursor?: string | null;
          id?: number;
          maximumBytesRead?: number;
          maximumRowsRead?: number;
          numItems: number;
        };
        streamArgs?:
          | { kind: "list"; startOrder?: number }
          | {
              cursors: Array<{ cursor: number; streamId: string }>;
              kind: "deltas";
            };
        threadId: Id<"analystThreads">;
      },
      any
    >;
    listThreads: FunctionReference<"query", "public", {}, any>;
    sendMessage: FunctionReference<
      "action",
      "public",
      {
        pageContextReferences?: Array<{
          filters?: Record<string, string | number | boolean | null>;
          label: string;
          objectId: string;
          route: string;
          surface: "agents";
        }>;
        prompt: string;
        threadId?: Id<"analystThreads">;
      },
      any
    >;
    stopRun: FunctionReference<
      "action",
      "public",
      { threadId: Id<"analystThreads"> },
      any
    >;
  };
  apiKeys: {
    createKey: FunctionReference<
      "action",
      "public",
      {
        expiresAt: number;
        name?: string;
        permissions?: Array<"ingest" | "mcp:read">;
      },
      { id: Id<"apiKeys">; key: string; keyPrefix: string }
    >;
    list: FunctionReference<
      "query",
      "public",
      {},
      Array<{
        _creationTime: number;
        _id: Id<"apiKeys">;
        expiresAt: number;
        keyPrefix: string;
        name?: string;
        orgId: Id<"organizations">;
        permissions?: Array<"ingest" | "mcp:read">;
        userId: Id<"users">;
      }>
    >;
    listAnalytics: FunctionReference<
      "query",
      "public",
      {},
      Array<{ _id: Id<"apiKeys">; identifier: string; name?: string }>
    >;
    remove: FunctionReference<
      "mutation",
      "public",
      { id: Id<"apiKeys"> },
      null
    >;
    update: FunctionReference<
      "mutation",
      "public",
      { expiresAt?: number; id: Id<"apiKeys">; name?: string },
      null
    >;
  };
  app: {
    sessionContext: FunctionReference<
      "query",
      "public",
      {},
      {
        isAdmin: boolean;
        onboardingCompletedAt?: number;
        subscription: {
          _creationTime: number;
          _id: Id<"subscriptions">;
          addonPurchaseCount: number;
          addonUnits: number;
          autoOverage?: boolean;
          autoTopupPendingSince?: number;
          cancelAtPeriodEnd?: boolean;
          currentPeriodEnd: number;
          currentPeriodOverageSpentCents: number;
          currentPeriodStart: number;
          deletionSchedulerId?: Id<"_scheduled_functions">;
          gracePeriodSchedulerId?: Id<"_scheduled_functions">;
          monthlyUnits: number;
          orgId: Id<"organizations">;
          overageCapCents?: number;
          status: "active" | "grace" | "suspended" | "canceled";
          stripePlanItemId?: string;
          stripeSubscriptionId?: string;
          tier: "hobby" | "pro" | "unlimited";
        } | null;
        user: {
          _creationTime: number;
          _id: Id<"users">;
          email: string;
          enabled: boolean;
          inviteId?: Id<"invites">;
          isAdmin?: boolean;
          name?: string;
          orgId?: Id<"organizations">;
          picture?: string;
          tokenIdentifier: string;
        } | null;
      }
    >;
  };
  auth: {
    invites: {
      acceptInvite: FunctionReference<
        "mutation",
        "public",
        { token: string },
        { email: string }
      >;
      createInvite: FunctionReference<
        "mutation",
        "public",
        { email: string },
        Id<"invites">
      >;
      createOrgInvite: FunctionReference<
        "mutation",
        "public",
        { email: string },
        Id<"invites">
      >;
      getInviteByToken: FunctionReference<
        "query",
        "public",
        { token: string },
        null | { email?: string; status: "pending" | "accepted" | "expired" }
      >;
      listInvites: FunctionReference<
        "query",
        "public",
        {},
        Array<{
          _creationTime: number;
          _id: Id<"invites">;
          acceptedAt?: number;
          email: string;
          expiresAt: number;
          invitedBy: Id<"users">;
          orgId?: Id<"organizations">;
          status: "pending" | "accepted" | "expired";
          token: string;
        }>
      >;
      revokeInvite: FunctionReference<
        "mutation",
        "public",
        { inviteId: Id<"invites"> },
        null
      >;
    };
    organizations: {
      completeOnboarding: FunctionReference<"mutation", "public", {}, null>;
      get: FunctionReference<
        "query",
        "public",
        {},
        null | {
          _creationTime: number;
          _id: Id<"organizations">;
          agentIngestionMigrationId?: string;
          agentSnapshotCleanupAt?: number;
          agentSnapshotCleanupFingerprint?: string;
          deletedAt?: number;
          deletionStartedAt?: number;
          name: string;
          onboardingCompletedAt?: number;
          ownerId: Id<"users">;
          stripeCustomerId?: string;
        }
      >;
      getMembers: FunctionReference<
        "query",
        "public",
        {},
        Array<{
          _creationTime: number;
          _id: Id<"organizationMembers">;
          invitedAt?: number;
          joinedAt?: number;
          orgId: Id<"organizations">;
          removedAt?: number;
          role: "owner" | "member";
          status: "active" | "removed";
          userId: Id<"users">;
        }>
      >;
      rename: FunctionReference<"mutation", "public", { name: string }, null>;
    };
    users: {
      initializeUser: FunctionReference<
        "mutation",
        "public",
        {},
        { userId: Id<"users"> }
      >;
      removeMember: FunctionReference<
        "mutation",
        "public",
        { memberId: Id<"organizationMembers"> },
        null
      >;
    };
  };
  billing: {
    modelPricing: {
      importFromOpenRouter: FunctionReference<
        "action",
        "public",
        {},
        { imported: number }
      >;
      list: FunctionReference<
        "query",
        "public",
        { provider?: string },
        Array<{
          _creationTime: number;
          _id: Id<"modelPricing">;
          cacheReadCostPerMillion?: number;
          cacheWrite1hCostPerMillion?: number;
          cacheWriteCostPerMillion?: number;
          completionCostPerMillion: number;
          contextTier?: {
            cacheReadCostPerMillion?: number;
            cacheWrite1hCostPerMillion?: number;
            cacheWriteCostPerMillion?: number;
            completionCostPerMillion: number;
            promptCostPerMillion: number;
            reasoningCostPerMillion?: number;
            thresholdTokens: number;
          };
          kvPublicationGeneration?: number;
          kvPublishedUpdatedAt?: number;
          model: string;
          promptCostPerMillion: number;
          provider: string;
          reasoningCostPerMillion?: number;
          serviceTiers?: {
            batch?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
            flex?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
            priority?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
          };
          source: "manual" | "openrouter" | "default" | "models.dev";
          updatedAt: number;
        }>
      >;
      remove: FunctionReference<
        "mutation",
        "public",
        { id: Id<"modelPricing"> },
        null
      >;
      syncAllToKV: FunctionReference<
        "action",
        "public",
        {},
        { pending: number; synced: number }
      >;
      syncDefaults: FunctionReference<
        "action",
        "public",
        {},
        { synced: number }
      >;
      upsert: FunctionReference<
        "mutation",
        "public",
        {
          cacheReadCostPerMillion?: number;
          cacheWrite1hCostPerMillion?: number;
          cacheWriteCostPerMillion?: number;
          completionCostPerMillion: number;
          contextTier?: {
            cacheReadCostPerMillion?: number;
            cacheWrite1hCostPerMillion?: number;
            cacheWriteCostPerMillion?: number;
            completionCostPerMillion: number;
            promptCostPerMillion: number;
            reasoningCostPerMillion?: number;
            thresholdTokens: number;
          };
          model: string;
          promptCostPerMillion: number;
          provider: string;
          reasoningCostPerMillion?: number;
          serviceTiers?: {
            batch?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
            flex?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
            priority?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
          };
          source: "manual" | "openrouter" | "default" | "models.dev";
        },
        Id<"modelPricing">
      >;
    };
    subscriptions: {
      createAddonCheckoutSession: FunctionReference<
        "action",
        "public",
        { cancelUrl?: string; quantity: number; successUrl?: string },
        { url: string | null }
      >;
      createBillingPortalSession: FunctionReference<
        "action",
        "public",
        { returnUrl?: string },
        { url: string }
      >;
      createOrgCheckoutSession: FunctionReference<
        "action",
        "public",
        { cancelUrl?: string; successUrl?: string },
        { url: string | null }
      >;
      ensureBillingForCurrentUser: FunctionReference<
        "mutation",
        "public",
        {},
        null
      >;
      getBillingSummaryForCurrentUser: FunctionReference<
        "query",
        "public",
        {},
        null | {
          currentPeriodEnd: number;
          remaining: number;
          role: "owner" | "member";
          subscription: {
            _creationTime: number;
            _id: Id<"subscriptions">;
            addonPurchaseCount: number;
            addonUnits: number;
            autoOverage?: boolean;
            autoTopupPendingSince?: number;
            cancelAtPeriodEnd?: boolean;
            currentPeriodEnd: number;
            currentPeriodOverageSpentCents: number;
            currentPeriodStart: number;
            deletionSchedulerId?: Id<"_scheduled_functions">;
            gracePeriodSchedulerId?: Id<"_scheduled_functions">;
            monthlyUnits: number;
            orgId: Id<"organizations">;
            overageCapCents?: number;
            status: "active" | "grace" | "suspended" | "canceled";
            stripePlanItemId?: string;
            stripeSubscriptionId?: string;
            tier: "hobby" | "pro" | "unlimited";
          };
          totalAvailable: number;
          totalUsed: number;
        }
      >;
      reconcileCurrentOrgWithStripe: FunctionReference<
        "action",
        "public",
        {},
        { reason: string; reconciled: false } | { reconciled: true }
      >;
      updateAutoOverageSettings: FunctionReference<
        "mutation",
        "public",
        { autoOverage: boolean; overageCapCents?: number },
        null
      >;
    };
  };
  bodyAccess: {
    issueToken: FunctionReference<
      "action",
      "public",
      { requestId: string },
      { expiresAt: number; token: string }
    >;
  };
  collectorCredentials: {
    list: FunctionReference<
      "query",
      "public",
      {},
      Array<{
        _creationTime: number;
        _id: Id<"collectorCredentials">;
        collectorId: string;
        expiresAt?: number;
        lastSeenAt?: number;
        name?: string;
        orgId: Id<"organizations">;
        platform?: string;
        revokedAt?: number;
        scopes?: Array<"provider_quota">;
        status: "active" | "revoked";
        userId: Id<"users">;
      }>
    >;
    listActiveForCurrentUser: FunctionReference<
      "query",
      "public",
      {},
      Array<{
        _creationTime: number;
        _id: Id<"collectorCredentials">;
        collectorId: string;
        expiresAt?: number;
        lastSeenAt?: number;
        name?: string;
        orgId: Id<"organizations">;
        platform?: string;
        revokedAt?: number;
        scopes?: Array<"provider_quota">;
        status: "active" | "revoked";
        userId: Id<"users">;
      }>
    >;
    mint: FunctionReference<
      "mutation",
      "public",
      { collectorId: string; name?: string; platform?: string },
      { id: Id<"collectorCredentials">; secret: string }
    >;
    revoke: FunctionReference<
      "mutation",
      "public",
      { id: Id<"collectorCredentials"> },
      null
    >;
  };
  costAlerts: {
    createAlert: FunctionReference<
      "mutation",
      "public",
      {
        apiKeyIds?: Array<Id<"apiKeys">>;
        channelIds: Array<Id<"costAlertChannels">>;
        condition:
          | {
              thresholdUsd: number;
              type: "absolute_spend_threshold";
              window: "last_hour" | "last_24_hours" | "month_to_date";
            }
          | { thresholdUsd: number; type: "projected_monthly_over" }
          | {
              thresholdUsd: number;
              type: "single_request_cost_threshold";
              window: "last_hour" | "last_24_hours" | "month_to_date";
            }
          | {
              baselineHours: number;
              minCurrentHourUsd: number;
              minIncreaseUsd: number;
              multiplier: number;
              type: "hourly_spend_spike";
            }
          | {
              approvedModels: Array<{
                allowZeroCost?: boolean;
                model: string;
                provider: string;
              }>;
              type: "model_approval_and_pricing";
              window: "last_hour" | "last_24_hours" | "month_to_date";
            };
        cooldownMinutes: number;
        name: string;
        notifyOnRecovery: boolean;
        scope?: {
          baggageOperation?: string;
          baggageUserId?: string;
          model?: string;
          provider?: string;
        };
        severity: "info" | "warning" | "error";
      },
      Id<"costAlerts">
    >;
    createChannel: FunctionReference<
      "mutation",
      "public",
      {
        config:
          | { recipients: Array<string>; type: "email" }
          | {
              headers?: Array<{ key: string; value: string }>;
              secret?: string;
              type: "webhook";
              url: string;
            };
        name: string;
      },
      Id<"costAlertChannels">
    >;
    listDeliveries: FunctionReference<
      "query",
      "public",
      {
        paginationOpts: {
          cursor: string | null;
          endCursor?: string | null;
          id?: number;
          maximumBytesRead?: number;
          maximumRowsRead?: number;
          numItems: number;
        };
      },
      any
    >;
    listForCurrentOrg: FunctionReference<
      "query",
      "public",
      {},
      {
        apiKeys: Array<{
          _id: Id<"apiKeys">;
          identifier: string;
          name?: string;
        }>;
        channels: Array<{
          _creationTime: number;
          _id: Id<"costAlertChannels">;
          config:
            | { recipients: Array<string>; type: "email" }
            | {
                headers?: Array<{ key: string; value: string }>;
                secret?: string;
                type: "webhook";
                url: string;
              };
          createdAt: number;
          createdByUserId: Id<"users">;
          enabled: boolean;
          encryptionVersion?: number;
          name: string;
          orgId: Id<"organizations">;
          updatedAt: number;
        }>;
        isOwner: boolean;
        rules: Array<{
          _creationTime: number;
          _id: Id<"costAlerts">;
          apiKeyIds?: Array<Id<"apiKeys">>;
          channelIds: Array<Id<"costAlertChannels">>;
          condition:
            | {
                thresholdUsd: number;
                type: "absolute_spend_threshold";
                window: "last_hour" | "last_24_hours" | "month_to_date";
              }
            | { thresholdUsd: number; type: "projected_monthly_over" }
            | {
                thresholdUsd: number;
                type: "single_request_cost_threshold";
                window: "last_hour" | "last_24_hours" | "month_to_date";
              }
            | {
                baselineHours: number;
                minCurrentHourUsd: number;
                minIncreaseUsd: number;
                multiplier: number;
                type: "hourly_spend_spike";
              }
            | {
                approvedModels: Array<{
                  allowZeroCost?: boolean;
                  model: string;
                  provider: string;
                }>;
                type: "model_approval_and_pricing";
                window: "last_hour" | "last_24_hours" | "month_to_date";
              };
          cooldownMinutes: number;
          createdAt: number;
          createdByUserId: Id<"users">;
          enabled: boolean;
          name: string;
          notifyOnRecovery: boolean;
          orgId: Id<"organizations">;
          scope?: {
            baggageOperation?: string;
            baggageUserId?: string;
            model?: string;
            provider?: string;
          };
          severity: "info" | "warning" | "error";
          updatedAt: number;
          updatedByUserId: Id<"users">;
        }>;
        states: Array<{
          _creationTime: number;
          _id: Id<"costAlertStates">;
          active: boolean;
          costAlertId: Id<"costAlerts">;
          lastDeliveryError?: string;
          lastEvaluatedAt: number;
          lastMetricLabel?: string;
          lastMetricValue?: number;
          lastNotificationAt?: number;
          lastRecoveredAt?: number;
          lastSummary?: string;
          lastTriggeredAt?: number;
          orgId: Id<"organizations">;
        }>;
      }
    >;
    removeAlert: FunctionReference<
      "mutation",
      "public",
      { id: Id<"costAlerts"> },
      null
    >;
    removeChannel: FunctionReference<
      "mutation",
      "public",
      { id: Id<"costAlertChannels"> },
      null
    >;
    testChannel: FunctionReference<
      "mutation",
      "public",
      { channelId: Id<"costAlertChannels"> },
      null
    >;
    toggleAlert: FunctionReference<
      "mutation",
      "public",
      { id: Id<"costAlerts"> },
      null
    >;
    toggleChannel: FunctionReference<
      "mutation",
      "public",
      { id: Id<"costAlertChannels"> },
      null
    >;
    updateAlert: FunctionReference<
      "mutation",
      "public",
      {
        apiKeyIds?: Array<Id<"apiKeys">>;
        channelIds?: Array<Id<"costAlertChannels">>;
        condition?:
          | {
              thresholdUsd: number;
              type: "absolute_spend_threshold";
              window: "last_hour" | "last_24_hours" | "month_to_date";
            }
          | { thresholdUsd: number; type: "projected_monthly_over" }
          | {
              thresholdUsd: number;
              type: "single_request_cost_threshold";
              window: "last_hour" | "last_24_hours" | "month_to_date";
            }
          | {
              baselineHours: number;
              minCurrentHourUsd: number;
              minIncreaseUsd: number;
              multiplier: number;
              type: "hourly_spend_spike";
            }
          | {
              approvedModels: Array<{
                allowZeroCost?: boolean;
                model: string;
                provider: string;
              }>;
              type: "model_approval_and_pricing";
              window: "last_hour" | "last_24_hours" | "month_to_date";
            };
        cooldownMinutes?: number;
        id: Id<"costAlerts">;
        name?: string;
        notifyOnRecovery?: boolean;
        scope?: {
          baggageOperation?: string;
          baggageUserId?: string;
          model?: string;
          provider?: string;
        };
        severity?: "info" | "warning" | "error";
      },
      null
    >;
    updateChannel: FunctionReference<
      "mutation",
      "public",
      {
        config?:
          | { recipients: Array<string>; type: "email" }
          | {
              headers?: Array<{ key: string; value: string }>;
              secret?: string;
              type: "webhook";
              url: string;
            };
        expectedUpdatedAt?: number;
        id: Id<"costAlertChannels">;
        name?: string;
      },
      null
    >;
  };
  feedback: {
    submit: FunctionReference<"mutation", "public", { message: string }, any>;
  };
  integrations: {
    cloudflare: {
      syncAll: FunctionReference<
        "action",
        "public",
        {},
        {
          collectorCredSynced: number;
          retryScheduled: boolean;
          subSynced: number;
        }
      >;
    };
    splitch: {
      proSubscriptionEnabled: FunctionReference<"query", "public", {}, boolean>;
    };
    tinybird: {
      generateWebReadToken: FunctionReference<
        "action",
        "public",
        { pipe?: string },
        { expiresAt: number; name: string; token: string }
      >;
    };
  };
  recap: {
    ensure: FunctionReference<
      "mutation",
      "public",
      { retry?: boolean; timeZone: string },
      "started" | "kept" | "closed" | "unavailable"
    >;
    get: FunctionReference<
      "query",
      "public",
      {},
      null | {
        coveredThrough?: number;
        stats?: {
          activeHours: number;
          agents: Array<{
            costUsd: number;
            source: string;
            topModel: string | null;
            turns: number;
          }>;
          api: {
            costUsd: number;
            requests: number;
            tokens: number;
            topModel: string;
          } | null;
          conversations: number;
          days: Array<{
            costUsd: number;
            day: string;
            provider: string | null;
            tokens: number;
            turns: number;
          }>;
          estimatedCostUsd: number;
          files: {
            count: number;
            edits: number;
            extensions: Array<{ edits: number; extension: string }>;
            mostEdited: {
              edits: number;
              fingerprint: string;
              path: string;
            } | null;
          };
          hours: Array<number>;
          longest: {
            costUsd: number;
            endedAt: number;
            project: { fingerprint: string; path: string; remote: string };
            source: string;
            startedAt: number;
            tokens: number;
            turns: number;
          } | null;
          modelCount: number;
          models: Array<{
            costUsd: number;
            model: string;
            tokens: number;
            turns: number;
          }>;
          months: Array<{
            costUsd: number;
            tokens: number;
            topModel: { model: string; turns: number } | null;
            turns: number;
          }>;
          mostAtOnce: { agents: number; at: number } | null;
          pricedTurns: number;
          projectCount: number;
          projects: Array<{
            activeDays: number;
            costUsd: number;
            fingerprint: string;
            path: string;
            remote: string;
            turns: number;
          }>;
          prompts: number;
          providers: {
            dailyChanges: number;
            longestLead: {
              days: number;
              from: string;
              provider: string;
              to: string;
            } | null;
            ranked: Array<{ daysLed: number; provider: string; turns: number }>;
            weeklyChanges: number;
          };
          pullRequests: number;
          subagents: {
            count: number;
            models: Array<{ model: string; turns: number }>;
            mostInOneConversation: number;
            turns: number;
          };
          tokens: {
            cacheRead: number;
            cacheWrite: number;
            input: number;
            output: number;
          };
          tools: {
            activities: Array<{
              activity:
                | "command"
                | "read"
                | "search"
                | "edit"
                | "delegate"
                | "web"
                | "connected"
                | "other";
              calls: number;
            }>;
            calls: number;
            failures: number;
            topCommand: { calls: number; name: string } | null;
          };
          turns: number;
          week: Array<number>;
          workedMs: number;
        };
        status: "building" | "ready" | "empty" | "failed";
        timeZone: string;
        year: number;
      }
    >;
    markSeen: FunctionReference<"mutation", "public", {}, null>;
    status: FunctionReference<
      "query",
      "public",
      {},
      null | {
        seen: boolean;
        status: "building" | "ready" | "empty" | "failed";
        year: number;
      }
    >;
  };
  waitlist: {
    bulkInviteFromWaitlist: FunctionReference<
      "mutation",
      "public",
      { waitlistIds: Array<Id<"waitlist">> },
      { invited: number }
    >;
    confirmEmail: FunctionReference<
      "mutation",
      "public",
      { token: string },
      { alreadyConfirmed: boolean }
    >;
    joinWaitlist: FunctionReference<
      "mutation",
      "public",
      { email: string; source?: string },
      | { confirmed: boolean; status: "already_on_waitlist" }
      | { id: Id<"waitlist">; status: "joined" }
    >;
    listWaitlist: FunctionReference<
      "query",
      "public",
      {},
      Array<{
        _creationTime: number;
        _id: Id<"waitlist">;
        confirmationToken: string;
        confirmed: boolean;
        email: string;
        notifiedAt?: number;
        source?: string;
      }>
    >;
  };
};

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: {
  admin: {
    admin: {
      deleteOrgDataScheduled: FunctionReference<
        "action",
        "internal",
        { orgId: Id<"organizations">; scheduledFor?: number },
        null | {
          convexDeleted: {
            addonPurchases: number;
            agentSessionOwners: number;
            alerts?: number;
            analystUsage: number;
            apiKeys: number;
            collectorCredentials: number;
            invites: number;
            mcpRefreshTokens: number;
            mcpSessions: number;
            membersRemoved: number;
            providerQuotaSamples?: number;
            providerQuotas?: number;
            usage: number;
          };
          failed: boolean;
          leaseExpiresAt?: number;
          nextRunAt?: number;
          orgName: string;
          step:
            | "agentIngestion"
            | "tinybird"
            | "convexRecords"
            | "billing"
            | "analyst"
            | "finalSweep"
            | "complete";
          stripe: "pending" | "canceled" | "no_subscription" | "unknown";
          tinybirdDatasources?: Array<string>;
        }
      >;
      forceActivateSubscription: FunctionReference<
        "mutation",
        "internal",
        {
          monthlyUnits?: number;
          orgId: Id<"organizations">;
          periodDays?: number;
          tier?: "hobby" | "pro" | "unlimited";
        },
        Id<"subscriptions">
      >;
    };
    analystErasure: {
      deleteAnalystThreadRecords: FunctionReference<
        "mutation",
        "internal",
        {
          analystThreadId: Id<"analystThreads">;
          orgId: Id<"organizations">;
          runId: string;
        },
        null
      >;
      eraseAnalystConversations: FunctionReference<
        "action",
        "internal",
        { attempt?: number; orgId: Id<"organizations"> },
        null
      >;
      nextAnalystErasurePage: FunctionReference<
        "mutation",
        "internal",
        { orgId: Id<"organizations">; runId: string },
        null | Array<{ _id: Id<"analystThreads">; agentThreadId: string }>
      >;
    };
    orgDeletion: {
      claimOrgDeletion: FunctionReference<
        "mutation",
        "internal",
        {
          adminRetry?: boolean;
          orgId: Id<"organizations">;
          runId: string;
          scheduledFor?: number;
        },
        boolean
      >;
      confirmBillingErasure: FunctionReference<
        "mutation",
        "internal",
        {
          canceledStripeId?: string;
          orgId: Id<"organizations">;
          runId: string;
        },
        null
      >;
      confirmExternalErasure: FunctionReference<
        "mutation",
        "internal",
        {
          datasources?: Array<string>;
          orgId: Id<"organizations">;
          runId: string;
          step: "agentIngestion" | "tinybird";
        },
        null
      >;
      deferOrgDeletion: FunctionReference<
        "mutation",
        "internal",
        { orgId: Id<"organizations">; runId: string },
        null
      >;
      failOrgDeletion: FunctionReference<
        "mutation",
        "internal",
        { onlyIfExpired?: boolean; orgId: Id<"organizations">; runId: string },
        null
      >;
      getOrgDeletionStatus: FunctionReference<
        "query",
        "internal",
        { orgId: Id<"organizations"> },
        null | {
          convexDeleted: {
            addonPurchases: number;
            agentSessionOwners: number;
            alerts?: number;
            analystUsage: number;
            apiKeys: number;
            collectorCredentials: number;
            invites: number;
            mcpRefreshTokens: number;
            mcpSessions: number;
            membersRemoved: number;
            providerQuotaSamples?: number;
            providerQuotas?: number;
            usage: number;
          };
          failed: boolean;
          leaseExpiresAt?: number;
          nextRunAt?: number;
          orgName: string;
          step:
            | "agentIngestion"
            | "tinybird"
            | "convexRecords"
            | "billing"
            | "analyst"
            | "finalSweep"
            | "complete";
          stripe: "pending" | "canceled" | "no_subscription" | "unknown";
          tinybirdDatasources?: Array<string>;
        }
      >;
      getOrgDeletionWork: FunctionReference<
        "query",
        "internal",
        { orgId: Id<"organizations">; runId: string },
        any
      >;
    };
    orgDeletionRecords: {
      deleteOrgRecordsBatch: FunctionReference<
        "mutation",
        "internal",
        { orgId: Id<"organizations">; runId: string },
        {
          counts: {
            addonPurchases: number;
            agentSessionOwners: number;
            alerts?: number;
            analystUsage: number;
            apiKeys: number;
            collectorCredentials: number;
            invites: number;
            mcpRefreshTokens: number;
            mcpSessions: number;
            membersRemoved: number;
            providerQuotaSamples?: number;
            providerQuotas?: number;
            usage: number;
          };
          hasMore: boolean;
        }
      >;
    };
  };
  agentHistoryExpiry: {
    advance: FunctionReference<
      "mutation",
      "internal",
      { handover: boolean; nextCursor: string | null },
      {
        failedTables: Array<string>;
        position: {
          cursor: string | null;
          oldestDay: string;
          tableIndex: number;
        } | null;
      }
    >;
    beginRun: FunctionReference<
      "mutation",
      "internal",
      {},
      {
        failedTables: Array<string>;
        position: {
          cursor: string | null;
          oldestDay: string;
          tableIndex: number;
        } | null;
      }
    >;
    expiringOrganizations: FunctionReference<
      "query",
      "internal",
      { cursor: string | null },
      { nextCursor: string | null; orgIds: Array<Id<"organizations">> }
    >;
    run: FunctionReference<"action", "internal", {}, null>;
    start: FunctionReference<"mutation", "internal", {}, null>;
  };
  agentIngestionErasure: {
    eraseOrganization: FunctionReference<
      "action",
      "internal",
      { orgId: Id<"organizations"> },
      null
    >;
  };
  agentSessionOwners: {
    claimSessionsBatch: FunctionReference<
      "mutation",
      "internal",
      {
        collectorId: string;
        orgId: Id<"organizations">;
        sessionPks: Array<string>;
        userId: Id<"users">;
      },
      null | Array<{
        ownerUserId: Id<"users">;
        sessionPk: string;
        status: "claimed" | "owned" | "conflict";
      }>
    >;
    cleanupStaleOwners: FunctionReference<
      "mutation",
      "internal",
      {},
      { backfilled: number; deleted: number; kept: number }
    >;
  };
  agentSnapshotCleanup: {
    claimDeleteSlot: FunctionReference<
      "mutation",
      "internal",
      { datasource: string; leaseDurationMs: number; owner: string },
      | { kind: "claimed" }
      | { kind: "busy" }
      | { jobId: string; kind: "wait_job" }
      | {
          datasource: string | null;
          expectedOwner: string;
          kind: "reconcile";
          startedAt: number | null;
        }
    >;
    cleanup: FunctionReference<
      "action",
      "internal",
      { orgId: Id<"organizations"> },
      null
    >;
    cleanupBatch: FunctionReference<
      "action",
      "internal",
      { orgIds: Array<Id<"organizations">> },
      null
    >;
    completed: FunctionReference<
      "mutation",
      "internal",
      { fingerprint: string; orgId: Id<"organizations"> },
      null
    >;
    forceReleaseDeleteSlot: FunctionReference<
      "mutation",
      "internal",
      { expectedJobId?: string; expectedOwner?: string },
      boolean
    >;
    inspectDeleteSlot: FunctionReference<
      "query",
      "internal",
      {},
      | { kind: "idle" }
      | { kind: "busy" }
      | { jobId: string; kind: "wait_job" }
      | {
          datasource: string | null;
          expectedOwner: string;
          kind: "reconcile";
          startedAt: number | null;
        }
    >;
    markDeleteSlotUncertain: FunctionReference<
      "mutation",
      "internal",
      { owner: string },
      null
    >;
    recordCompleted: FunctionReference<
      "mutation",
      "internal",
      { entries: Array<{ fingerprint: string; orgId: Id<"organizations"> }> },
      null
    >;
    recordDeleteJob: FunctionReference<
      "mutation",
      "internal",
      { jobId: string; owner: string },
      boolean
    >;
    releaseDeleteSlot: FunctionReference<
      "mutation",
      "internal",
      { clearJobId?: string; expectedUncertainOwner?: string; owner?: string },
      null
    >;
    schedulePage: FunctionReference<
      "mutation",
      "internal",
      { cursor?: string | null },
      null
    >;
    status: FunctionReference<
      "query",
      "internal",
      { orgId: Id<"organizations"> },
      null | { completedAt?: number; fingerprint?: string }
    >;
    statuses: FunctionReference<
      "query",
      "internal",
      { orgIds: Array<Id<"organizations">> },
      Array<{
        completedAt?: number;
        fingerprint?: string;
        orgId: Id<"organizations">;
      }>
    >;
  };
  analyst: {
    getOwnedThreadForAction: FunctionReference<
      "query",
      "internal",
      { threadId: Id<"analystThreads">; userId: Id<"users"> },
      any
    >;
    getThreadByAgentThreadIdForAction: FunctionReference<
      "query",
      "internal",
      { agentThreadId: string; userId: Id<"users"> },
      any
    >;
    insertThread: FunctionReference<
      "mutation",
      "internal",
      {
        creatorUserId: Id<"users">;
        now: number;
        orgId: Id<"organizations">;
        title: string;
      },
      any
    >;
    recordAnalystUsageInternal: FunctionReference<
      "mutation",
      "internal",
      {
        agentThreadId: string;
        cacheReadTokens: number;
        cost?: number;
        now: number;
        totalTokens: number;
      },
      any
    >;
    requestThreadStop: FunctionReference<
      "mutation",
      "internal",
      { now: number; threadId: Id<"analystThreads">; userId: Id<"users"> },
      any
    >;
    shouldStopAnalystRunForAction: FunctionReference<
      "query",
      "internal",
      {
        baselineAt: number;
        threadId: Id<"analystThreads">;
        userId: Id<"users">;
      },
      boolean
    >;
    streamMessage: FunctionReference<
      "action",
      "internal",
      {
        hiddenPrompt?: boolean;
        pageContextReferences?: Array<{
          filters?: Record<string, string | number | boolean | null>;
          label: string;
          objectId: string;
          route: string;
          surface: "agents";
        }>;
        prompt: string;
        stopBaselineAt?: number;
        threadId: Id<"analystThreads">;
        userId: Id<"users">;
      },
      any
    >;
    touchThread: FunctionReference<
      "mutation",
      "internal",
      { now: number; threadId: Id<"analystThreads">; userId: Id<"users"> },
      any
    >;
  };
  apiKeys: {
    completeApiKeyErasure: FunctionReference<
      "mutation",
      "internal",
      { erasureId: Id<"apiKeyErasures"> },
      null
    >;
    insertHashedKey: FunctionReference<
      "mutation",
      "internal",
      {
        analyticsKeyId: string;
        expiresAt: number;
        keyPrefix: string;
        name?: string;
        permissions?: Array<"ingest" | "mcp:read">;
      },
      Id<"apiKeys">
    >;
    listByOrgId: FunctionReference<
      "query",
      "internal",
      { orgId: Id<"organizations"> },
      Array<{
        _creationTime: number;
        _id: Id<"apiKeys">;
        analyticsKeyId: string;
        expiresAt: number;
        keyPrefix: string;
        name?: string;
        orgId: Id<"organizations">;
        permissions?: Array<"ingest" | "mcp:read">;
        userId: Id<"users">;
      }>
    >;
    listForUser: FunctionReference<
      "query",
      "internal",
      { userId: Id<"users"> },
      Array<{
        _creationTime: number;
        _id: Id<"apiKeys">;
        analyticsKeyId: string;
        expiresAt: number;
        keyPrefix: string;
        name?: string;
        orgId: Id<"organizations">;
        permissions?: Array<"ingest" | "mcp:read">;
        userId: Id<"users">;
      }>
    >;
    listPendingErasuresByOrgId: FunctionReference<
      "query",
      "internal",
      { orgId: Id<"organizations"> },
      Array<string>
    >;
  };
  auth: {
    organizations: {
      getByIdInternal: FunctionReference<
        "query",
        "internal",
        { id: Id<"organizations"> },
        null | {
          _creationTime: number;
          _id: Id<"organizations">;
          agentIngestionMigrationId?: string;
          agentSnapshotCleanupAt?: number;
          agentSnapshotCleanupFingerprint?: string;
          deletedAt?: number;
          deletionStartedAt?: number;
          name: string;
          onboardingCompletedAt?: number;
          ownerId: Id<"users">;
          stripeCustomerId?: string;
        }
      >;
      getByStripeCustomerId: FunctionReference<
        "query",
        "internal",
        { stripeCustomerId: string },
        null | {
          _creationTime: number;
          _id: Id<"organizations">;
          agentIngestionMigrationId?: string;
          agentSnapshotCleanupAt?: number;
          agentSnapshotCleanupFingerprint?: string;
          deletedAt?: number;
          deletionStartedAt?: number;
          name: string;
          onboardingCompletedAt?: number;
          ownerId: Id<"users">;
          stripeCustomerId?: string;
        }
      >;
      setStripeCustomerId: FunctionReference<
        "mutation",
        "internal",
        { orgId: Id<"organizations">; stripeCustomerId: string },
        null
      >;
    };
    userHelpers: {
      requireMembershipForAction: FunctionReference<
        "query",
        "internal",
        { ownerOnly: boolean },
        any
      >;
    };
    users: {
      findOrCreateUser: FunctionReference<
        "mutation",
        "internal",
        {
          email: string;
          name?: string;
          picture?: string;
          tokenIdentifier: string;
        },
        Id<"users">
      >;
      getAdminEmails: FunctionReference<"query", "internal", {}, Array<string>>;
      getUserById: FunctionReference<
        "query",
        "internal",
        { id: Id<"users"> },
        {
          _creationTime: number;
          _id: Id<"users">;
          email: string;
          enabled: boolean;
          inviteId?: Id<"invites">;
          isAdmin?: boolean;
          name?: string;
          orgId?: Id<"organizations">;
          picture?: string;
          tokenIdentifier: string;
        } | null
      >;
      getUserByTokenIdentifier: FunctionReference<
        "query",
        "internal",
        { tokenIdentifier: string },
        {
          _creationTime: number;
          _id: Id<"users">;
          email: string;
          enabled: boolean;
          inviteId?: Id<"invites">;
          isAdmin?: boolean;
          name?: string;
          orgId?: Id<"organizations">;
          picture?: string;
          tokenIdentifier: string;
        } | null
      >;
      hasActiveOrganizationMembership: FunctionReference<
        "query",
        "internal",
        { userId: Id<"users"> },
        boolean
      >;
      isAdminInternal: FunctionReference<"query", "internal", {}, boolean>;
    };
  };
  billing: {
    modelPricing: {
      getBatchInternal: FunctionReference<
        "query",
        "internal",
        { keys: Array<{ model: string; provider: string }> },
        Array<{
          _creationTime: number;
          _id: Id<"modelPricing">;
          cacheReadCostPerMillion?: number;
          cacheWrite1hCostPerMillion?: number;
          cacheWriteCostPerMillion?: number;
          completionCostPerMillion: number;
          contextTier?: {
            cacheReadCostPerMillion?: number;
            cacheWrite1hCostPerMillion?: number;
            cacheWriteCostPerMillion?: number;
            completionCostPerMillion: number;
            promptCostPerMillion: number;
            reasoningCostPerMillion?: number;
            thresholdTokens: number;
          };
          kvPublicationGeneration?: number;
          kvPublishedUpdatedAt?: number;
          model: string;
          promptCostPerMillion: number;
          provider: string;
          reasoningCostPerMillion?: number;
          serviceTiers?: {
            batch?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
            flex?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
            priority?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
          };
          source: "manual" | "openrouter" | "default" | "models.dev";
          updatedAt: number;
        }>
      >;
      getInternal: FunctionReference<
        "query",
        "internal",
        { model: string; provider: string },
        {
          _creationTime: number;
          _id: Id<"modelPricing">;
          cacheReadCostPerMillion?: number;
          cacheWrite1hCostPerMillion?: number;
          cacheWriteCostPerMillion?: number;
          completionCostPerMillion: number;
          contextTier?: {
            cacheReadCostPerMillion?: number;
            cacheWrite1hCostPerMillion?: number;
            cacheWriteCostPerMillion?: number;
            completionCostPerMillion: number;
            promptCostPerMillion: number;
            reasoningCostPerMillion?: number;
            thresholdTokens: number;
          };
          kvPublicationGeneration?: number;
          kvPublishedUpdatedAt?: number;
          model: string;
          promptCostPerMillion: number;
          provider: string;
          reasoningCostPerMillion?: number;
          serviceTiers?: {
            batch?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
            flex?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
            priority?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
          };
          source: "manual" | "openrouter" | "default" | "models.dev";
          updatedAt: number;
        } | null
      >;
      getKeyPage: FunctionReference<
        "query",
        "internal",
        { cursor: string | null },
        {
          continueCursor: string;
          isDone: boolean;
          keys: Array<{ model: string; provider: string }>;
        }
      >;
      importFromModelsDevInternal: FunctionReference<
        "action",
        "internal",
        {},
        { imported: number; skipped: number }
      >;
      importFromOpenRouterInternal: FunctionReference<
        "action",
        "internal",
        {},
        { imported: number }
      >;
      listAll: FunctionReference<
        "query",
        "internal",
        any,
        Array<{
          _creationTime: number;
          _id: Id<"modelPricing">;
          cacheReadCostPerMillion?: number;
          cacheWrite1hCostPerMillion?: number;
          cacheWriteCostPerMillion?: number;
          completionCostPerMillion: number;
          contextTier?: {
            cacheReadCostPerMillion?: number;
            cacheWrite1hCostPerMillion?: number;
            cacheWriteCostPerMillion?: number;
            completionCostPerMillion: number;
            promptCostPerMillion: number;
            reasoningCostPerMillion?: number;
            thresholdTokens: number;
          };
          kvPublicationGeneration?: number;
          kvPublishedUpdatedAt?: number;
          model: string;
          promptCostPerMillion: number;
          provider: string;
          reasoningCostPerMillion?: number;
          serviceTiers?: {
            batch?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
            flex?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
            priority?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
          };
          source: "manual" | "openrouter" | "default" | "models.dev";
          updatedAt: number;
        }>
      >;
      reconcileKvSyncInternal: FunctionReference<
        "mutation",
        "internal",
        {
          records: Array<{
            model: string;
            provider: string;
            written: {
              generation: number;
              id: Id<"modelPricing">;
              updatedAt: number;
            } | null;
          }>;
          succeeded: boolean;
        },
        null
      >;
      upsertBatchInternal: FunctionReference<
        "mutation",
        "internal",
        {
          prices: Array<{
            cacheReadCostPerMillion?: number;
            cacheWrite1hCostPerMillion?: number;
            cacheWriteCostPerMillion?: number;
            completionCostPerMillion: number;
            contextTier?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              thresholdTokens: number;
            };
            model: string;
            promptCostPerMillion: number;
            provider: string;
            reasoningCostPerMillion?: number;
            serviceTiers?: {
              batch?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                contextTier?: {
                  cacheReadCostPerMillion?: number;
                  cacheWrite1hCostPerMillion?: number;
                  cacheWriteCostPerMillion?: number;
                  completionCostPerMillion: number;
                  promptCostPerMillion: number;
                  reasoningCostPerMillion?: number;
                  thresholdTokens: number;
                };
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                referenceUrl: string;
              };
              flex?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                contextTier?: {
                  cacheReadCostPerMillion?: number;
                  cacheWrite1hCostPerMillion?: number;
                  cacheWriteCostPerMillion?: number;
                  completionCostPerMillion: number;
                  promptCostPerMillion: number;
                  reasoningCostPerMillion?: number;
                  thresholdTokens: number;
                };
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                referenceUrl: string;
              };
              priority?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                contextTier?: {
                  cacheReadCostPerMillion?: number;
                  cacheWrite1hCostPerMillion?: number;
                  cacheWriteCostPerMillion?: number;
                  completionCostPerMillion: number;
                  promptCostPerMillion: number;
                  reasoningCostPerMillion?: number;
                  thresholdTokens: number;
                };
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                referenceUrl: string;
              };
            };
            source: "manual" | "openrouter" | "default" | "models.dev";
          }>;
        },
        number
      >;
      upsertInternal: FunctionReference<
        "mutation",
        "internal",
        {
          cacheReadCostPerMillion?: number;
          cacheWrite1hCostPerMillion?: number;
          cacheWriteCostPerMillion?: number;
          completionCostPerMillion: number;
          contextTier?: {
            cacheReadCostPerMillion?: number;
            cacheWrite1hCostPerMillion?: number;
            cacheWriteCostPerMillion?: number;
            completionCostPerMillion: number;
            promptCostPerMillion: number;
            reasoningCostPerMillion?: number;
            thresholdTokens: number;
          };
          model: string;
          promptCostPerMillion: number;
          provider: string;
          reasoningCostPerMillion?: number;
          serviceTiers?: {
            batch?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
            flex?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
            priority?: {
              cacheReadCostPerMillion?: number;
              cacheWrite1hCostPerMillion?: number;
              cacheWriteCostPerMillion?: number;
              completionCostPerMillion: number;
              contextTier?: {
                cacheReadCostPerMillion?: number;
                cacheWrite1hCostPerMillion?: number;
                cacheWriteCostPerMillion?: number;
                completionCostPerMillion: number;
                promptCostPerMillion: number;
                reasoningCostPerMillion?: number;
                thresholdTokens: number;
              };
              promptCostPerMillion: number;
              reasoningCostPerMillion?: number;
              referenceUrl: string;
            };
          };
          source: "manual" | "openrouter" | "default" | "models.dev";
        },
        Id<"modelPricing"> | null
      >;
    };
    pricingSync: {
      deleteFromKV: FunctionReference<
        "action",
        "internal",
        { model: string; provider: string; retryCount?: number },
        null
      >;
      publishOpenRouterCatalog: FunctionReference<
        "action",
        "internal",
        { onlyIfMissing?: boolean; retryCount?: number },
        null
      >;
      syncBatchToKV: FunctionReference<
        "action",
        "internal",
        {
          keys: Array<{ model: string; provider: string }>;
          retryCount?: number;
        },
        { pending: number; synced: number }
      >;
      syncToKV: FunctionReference<
        "action",
        "internal",
        { model: string; provider: string; retryCount?: number },
        null
      >;
    };
    stripeEvents: {
      cleanupOldEvents: FunctionReference<
        "mutation",
        "internal",
        {},
        { deleted: number }
      >;
      markFailed: FunctionReference<
        "mutation",
        "internal",
        { error: string; eventId: string },
        null
      >;
      markProcessed: FunctionReference<
        "mutation",
        "internal",
        { eventId: string },
        null
      >;
      startProcessing: FunctionReference<
        "mutation",
        "internal",
        { eventId: string; eventType: string; stripeObjectId?: string },
        { alreadyProcessed: boolean; eventDocId: Id<"stripeEvents"> }
      >;
    };
    subscriptions: {
      creditAddonPurchase: FunctionReference<
        "mutation",
        "internal",
        {
          amountCents: number;
          mode: "manual" | "auto";
          orgId: Id<"organizations">;
          stripeInvoiceId?: string;
          stripePaymentIntentId: string;
          triggeredByUserId?: Id<"users">;
          units: number;
        },
        null
      >;
      getByOrgId: FunctionReference<
        "query",
        "internal",
        { orgId: Id<"organizations"> },
        null | {
          _creationTime: number;
          _id: Id<"subscriptions">;
          addonPurchaseCount: number;
          addonUnits: number;
          autoOverage?: boolean;
          autoTopupPendingSince?: number;
          cancelAtPeriodEnd?: boolean;
          currentPeriodEnd: number;
          currentPeriodOverageSpentCents: number;
          currentPeriodStart: number;
          deletionSchedulerId?: Id<"_scheduled_functions">;
          gracePeriodSchedulerId?: Id<"_scheduled_functions">;
          monthlyUnits: number;
          orgId: Id<"organizations">;
          overageCapCents?: number;
          status: "active" | "grace" | "suspended" | "canceled";
          stripePlanItemId?: string;
          stripeSubscriptionId?: string;
          tier: "hobby" | "pro" | "unlimited";
        }
      >;
      getByStripeSubscriptionId: FunctionReference<
        "query",
        "internal",
        { stripeSubscriptionId: string },
        null | {
          _creationTime: number;
          _id: Id<"subscriptions">;
          addonPurchaseCount: number;
          addonUnits: number;
          autoOverage?: boolean;
          autoTopupPendingSince?: number;
          cancelAtPeriodEnd?: boolean;
          currentPeriodEnd: number;
          currentPeriodOverageSpentCents: number;
          currentPeriodStart: number;
          deletionSchedulerId?: Id<"_scheduled_functions">;
          gracePeriodSchedulerId?: Id<"_scheduled_functions">;
          monthlyUnits: number;
          orgId: Id<"organizations">;
          overageCapCents?: number;
          status: "active" | "grace" | "suspended" | "canceled";
          stripePlanItemId?: string;
          stripeSubscriptionId?: string;
          tier: "hobby" | "pro" | "unlimited";
        }
      >;
      releaseAutoTopupReservation: FunctionReference<
        "mutation",
        "internal",
        { amountCents: number; orgId: Id<"organizations"> },
        null
      >;
      reserveAutoTopup: FunctionReference<
        "mutation",
        "internal",
        { amountCents: number; orgId: Id<"organizations"> },
        { idempotencyKey: string; ok: true } | { ok: false; reason: string }
      >;
      revertToHobby: FunctionReference<
        "mutation",
        "internal",
        { orgId: Id<"organizations"> },
        null
      >;
      revokeAddonPurchase: FunctionReference<
        "mutation",
        "internal",
        { stripePaymentIntentId: string },
        null
      >;
      scheduleGraceSuspension: FunctionReference<
        "mutation",
        "internal",
        { orgId: Id<"organizations"> },
        null
      >;
      setTier: FunctionReference<
        "mutation",
        "internal",
        { orgId: Id<"organizations">; tier: "hobby" | "pro" },
        null
      >;
      transitionGraceToSuspended: FunctionReference<
        "mutation",
        "internal",
        { orgId: Id<"organizations"> },
        null
      >;
      triggerAutoTopup: FunctionReference<
        "action",
        "internal",
        {
          amountCents: number;
          orgId: Id<"organizations">;
          quantity?: number;
          reason?: string;
        },
        { ok: false; reason: string } | { invoiceId: string; ok: true }
      >;
      upsertStripeSubscriptionState: FunctionReference<
        "mutation",
        "internal",
        {
          cancelAtPeriodEnd?: boolean;
          currentPeriodEnd?: number;
          currentPeriodStart?: number;
          orgId: Id<"organizations">;
          status: "active" | "grace" | "suspended" | "canceled";
          stripePlanItemId?: string;
          stripeSubscriptionId?: string;
        },
        null
      >;
    };
    usage: {
      checkAutoTopup: FunctionReference<
        "mutation",
        "internal",
        {
          addonUnitsUsed: number;
          orgId: Id<"organizations">;
          subscriptionUnitsUsed: number;
        },
        null
      >;
      recordUsage: FunctionReference<
        "mutation",
        "internal",
        {
          addonUnitsUsed: number;
          orgId: Id<"organizations">;
          periodEnd: number;
          periodStart: number;
          subscriptionUnitsUsed: number;
        },
        null
      >;
    };
  };
  bodyAccess: {
    authorizeSubject: FunctionReference<
      "query",
      "internal",
      { orgId: Id<"organizations">; sub: string; userId: Id<"users"> },
      null | number
    >;
    currentSubject: FunctionReference<
      "query",
      "internal",
      {},
      { orgId: Id<"organizations">; sub: string; userId: Id<"users"> }
    >;
  };
  collectorCompatibilityPolicy: {
    getActivePolicyInternal: FunctionReference<
      "query",
      "internal",
      {},
      null | {
        denylistedVersions: Array<string>;
        minDesktopVersion: string;
        minParserVersion: string;
        updatedAt: number;
      }
    >;
  };
  collectorLogin: {
    cleanupLoginCode: FunctionReference<
      "mutation",
      "internal",
      { id: Id<"collectorLoginCodes"> },
      null
    >;
    createLoginCode: FunctionReference<
      "mutation",
      "internal",
      {
        codeChallenge: string;
        scopes?: Array<"provider_quota">;
        userId: Id<"users">;
      },
      string
    >;
    mintForUser: FunctionReference<
      "mutation",
      "internal",
      {
        collectorId: string;
        name?: string;
        platform?: string;
        userId: Id<"users">;
      },
      {
        id: Id<"collectorCredentials">;
        orgId: Id<"organizations">;
        secret: string;
      }
    >;
    redeemLoginCode: FunctionReference<
      "mutation",
      "internal",
      { code: string; codeVerifier: string; collectorId: string },
      { orgId: Id<"organizations">; secret: string } | { error: string }
    >;
  };
  costAlerts: {
    cleanupDeliveries: FunctionReference<
      "mutation",
      "internal",
      { costAlertId: Id<"costAlerts"> },
      null
    >;
    cleanupOldDeliveries: FunctionReference<
      "mutation",
      "internal",
      {},
      { deleted: number }
    >;
    getRuntimeContext: FunctionReference<
      "query",
      "internal",
      { orgId: Id<"organizations"> },
      {
        alerts: Array<{
          _creationTime: number;
          _id: Id<"costAlerts">;
          apiKeyIds?: Array<Id<"apiKeys">>;
          channelIds: Array<Id<"costAlertChannels">>;
          condition:
            | {
                thresholdUsd: number;
                type: "absolute_spend_threshold";
                window: "last_hour" | "last_24_hours" | "month_to_date";
              }
            | { thresholdUsd: number; type: "projected_monthly_over" }
            | {
                thresholdUsd: number;
                type: "single_request_cost_threshold";
                window: "last_hour" | "last_24_hours" | "month_to_date";
              }
            | {
                baselineHours: number;
                minCurrentHourUsd: number;
                minIncreaseUsd: number;
                multiplier: number;
                type: "hourly_spend_spike";
              }
            | {
                approvedModels: Array<{
                  allowZeroCost?: boolean;
                  model: string;
                  provider: string;
                }>;
                type: "model_approval_and_pricing";
                window: "last_hour" | "last_24_hours" | "month_to_date";
              };
          cooldownMinutes: number;
          createdAt: number;
          createdByUserId: Id<"users">;
          enabled: boolean;
          name: string;
          notifyOnRecovery: boolean;
          orgId: Id<"organizations">;
          scope?: {
            baggageOperation?: string;
            baggageUserId?: string;
            model?: string;
            provider?: string;
          };
          severity: "info" | "warning" | "error";
          updatedAt: number;
          updatedByUserId: Id<"users">;
        }>;
        apiKeys: Array<{
          _creationTime: number;
          _id: Id<"apiKeys">;
          analyticsKeyId: string;
          expiresAt: number;
          keyPrefix: string;
          name?: string;
          orgId: Id<"organizations">;
          permissions?: Array<"ingest" | "mcp:read">;
          userId: Id<"users">;
        }>;
        channels: Array<{
          _creationTime: number;
          _id: Id<"costAlertChannels">;
          config:
            | { recipients: Array<string>; type: "email" }
            | {
                headers?: Array<{ key: string; value: string }>;
                secret?: string;
                type: "webhook";
                url: string;
              };
          createdAt: number;
          createdByUserId: Id<"users">;
          enabled: boolean;
          encryptionVersion?: number;
          name: string;
          orgId: Id<"organizations">;
          updatedAt: number;
        }>;
        org: {
          _creationTime: number;
          _id: Id<"organizations">;
          agentIngestionMigrationId?: string;
          agentSnapshotCleanupAt?: number;
          agentSnapshotCleanupFingerprint?: string;
          deletedAt?: number;
          deletionStartedAt?: number;
          name: string;
          onboardingCompletedAt?: number;
          ownerId: Id<"users">;
          stripeCustomerId?: string;
        } | null;
        states: Array<{
          _creationTime: number;
          _id: Id<"costAlertStates">;
          active: boolean;
          costAlertId: Id<"costAlerts">;
          lastDeliveryError?: string;
          lastEvaluatedAt: number;
          lastMetricLabel?: string;
          lastMetricValue?: number;
          lastNotificationAt?: number;
          lastRecoveredAt?: number;
          lastSummary?: string;
          lastTriggeredAt?: number;
          orgId: Id<"organizations">;
        }>;
      }
    >;
    recordDelivery: FunctionReference<
      "mutation",
      "internal",
      {
        attemptedAt: number;
        channelId: Id<"costAlertChannels">;
        costAlertId?: Id<"costAlerts">;
        deliveredAt?: number;
        error?: string;
        eventType: "triggered" | "recovered" | "test";
        idempotencyKey: string;
        orgId: Id<"organizations">;
        payloadSummary: string;
        status: "success" | "failed";
      },
      Id<"costAlertDeliveries"> | null
    >;
    recordState: FunctionReference<
      "mutation",
      "internal",
      {
        active: boolean;
        costAlertId: Id<"costAlerts">;
        lastDeliveryError?: string;
        lastEvaluatedAt: number;
        lastMetricLabel?: string;
        lastMetricValue?: number;
        lastNotificationAt?: number;
        lastRecoveredAt?: number;
        lastSummary?: string;
        lastTriggeredAt?: number;
        orgId: Id<"organizations">;
      },
      Id<"costAlertStates"> | null
    >;
    recoverStaleMonitors: FunctionReference<"mutation", "internal", {}, null>;
    syncMonitor: FunctionReference<
      "mutation",
      "internal",
      {
        delayMs: number | null;
        lastError?: string;
        lastEvaluatedAt?: number;
        orgId: Id<"organizations">;
      },
      null
    >;
  };
  integrations: {
    cloudflare: {
      checkSubscriptionInKV: FunctionReference<
        "action",
        "internal",
        { orgId: Id<"organizations"> },
        boolean
      >;
      deleteCollectorBatchFromKV: FunctionReference<
        "action",
        "internal",
        { hashes: Array<string>; retryCount?: number },
        null
      >;
      deleteCollectorCredFromKV: FunctionReference<
        "action",
        "internal",
        { hashedSecret: string; retryCount?: number },
        null
      >;
      getApiKeyAuthorizationData: FunctionReference<
        "query",
        "internal",
        { key: string },
        any
      >;
      getCollectorCredentialSyncData: FunctionReference<
        "query",
        "internal",
        { hashedSecret: string },
        {
          _creationTime: number;
          _id: Id<"collectorCredentials">;
          collectorId: string;
          expiresAt?: number;
          hashedSecret: string;
          lastSeenAt?: number;
          name?: string;
          orgId: Id<"organizations">;
          platform?: string;
          revokedAt?: number;
          scopes?: Array<"provider_quota">;
          status: "active" | "revoked";
          userId: Id<"users">;
        } | null
      >;
      getInactiveCollectorHashes: FunctionReference<
        "query",
        "internal",
        { hashes: Array<string> },
        Array<string>
      >;
      getSubscriptionSyncData: FunctionReference<
        "query",
        "internal",
        { orgId: Id<"organizations"> },
        {
          _creationTime: number;
          _id: Id<"subscriptions">;
          addonPurchaseCount: number;
          addonUnits: number;
          autoOverage?: boolean;
          autoTopupPendingSince?: number;
          cancelAtPeriodEnd?: boolean;
          currentPeriodEnd: number;
          currentPeriodOverageSpentCents: number;
          currentPeriodStart: number;
          deletionSchedulerId?: Id<"_scheduled_functions">;
          gracePeriodSchedulerId?: Id<"_scheduled_functions">;
          monthlyUnits: number;
          orgId: Id<"organizations">;
          overageCapCents?: number;
          status: "active" | "grace" | "suspended" | "canceled";
          stripePlanItemId?: string;
          stripeSubscriptionId?: string;
          tier: "hobby" | "pro" | "unlimited";
        } | null
      >;
      getSyncPage: FunctionReference<
        "query",
        "internal",
        {
          cursor: string | null;
          keyKind: "subscription" | "collector_credential";
        },
        {
          continueCursor: string;
          isDone: boolean;
          records: Array<{ key: string; value: string | null }>;
        }
      >;
      isCallerAdmin: FunctionReference<"query", "internal", {}, boolean>;
      repairSubscriptionSync: FunctionReference<
        "mutation",
        "internal",
        {
          records: Array<{ orgId: Id<"organizations">; value: string | null }>;
        },
        null
      >;
      resumeSyncAll: FunctionReference<
        "action",
        "internal",
        {
          cursor: string | null;
          keyKind: "subscription" | "collector_credential";
          retryCount?: number;
        },
        {
          collectorCredSynced: number;
          retryScheduled: boolean;
          subSynced: number;
        }
      >;
      syncCollectorCredToKV: FunctionReference<
        "action",
        "internal",
        {
          collectorId: string;
          createdAt: number;
          expiresAt?: number;
          hashedSecret: string;
          orgId: string;
          retryCount?: number;
          status: "active" | "revoked";
          userId: string;
        },
        null
      >;
      syncSubscriptionToKV: FunctionReference<
        "action",
        "internal",
        {
          addonUnits?: number;
          autoOverage?: boolean;
          cancelAtPeriodEnd?: boolean;
          currentPeriodEnd?: number;
          currentPeriodStart?: number;
          monthlyUnits?: number;
          orgId: string;
          overageCapCents?: number;
          retryCount?: number;
          status?: string;
          tier?: string;
        },
        null
      >;
    };
    costAlerts: {
      evaluateOrg: FunctionReference<
        "action",
        "internal",
        { orgId: Id<"organizations"> },
        null
      >;
      sendTestChannel: FunctionReference<
        "action",
        "internal",
        { channelId: Id<"costAlertChannels">; orgId: Id<"organizations"> },
        null
      >;
    };
    emails: {
      sendConfirmationEmail: FunctionReference<
        "action",
        "internal",
        { confirmationToken: string; email: string },
        null
      >;
      sendInviteEmail: FunctionReference<
        "action",
        "internal",
        { email: string; token: string },
        null
      >;
      sendSignupAdminEmail: FunctionReference<
        "action",
        "internal",
        {
          email: string;
          emailVerified: boolean;
          invited: boolean;
          name?: string;
          userId: Id<"users">;
        },
        null
      >;
      sendWaitlistAdminEmail: FunctionReference<
        "action",
        "internal",
        { email: string; waitlistId: Id<"waitlist"> },
        null
      >;
    };
    splitch: {
      install: FunctionReference<
        "action",
        "internal",
        {},
        {
          appId: string;
          environmentId: string;
          environmentVersion: number;
          installationId: string;
          status: "active" | "revoked";
        }
      >;
      proSubscriptionEnabledInternal: FunctionReference<
        "query",
        "internal",
        {
          email?: string;
          name?: string;
          tier?: "hobby" | "pro" | "unlimited";
          tokenIdentifier: string;
        },
        boolean
      >;
    };
    tinybird: {
      authorizePipesQuery: FunctionReference<
        "action",
        "internal",
        {
          orgId: Id<"organizations">;
          pipe: string;
          traceContext?: { sampled: boolean; spanId: string; traceId: string };
          userId: Id<"users">;
        },
        null | { expiresAt: number; token: string }
      >;
      deleteApiKeyTraces: FunctionReference<
        "action",
        "internal",
        {
          analyticsKeyId: string;
          attempt?: number;
          datasources?: Array<string>;
          erasureId?: Id<"apiKeyErasures">;
          pass?: "initial" | "final";
        },
        null
      >;
      deleteOrgTraces: FunctionReference<
        "action",
        "internal",
        { orgId: Id<"organizations"> },
        | { deleted: false; reason: string }
        | {
            deleted: true;
            results: Record<string, { error?: string; success: boolean }>;
          }
      >;
      generateTokenInternal: FunctionReference<
        "action",
        "internal",
        {
          analyticsKeyIds: Array<string>;
          orgId?: string;
          scopes: Array<{ resource: string; type: string }>;
          tier: "hobby" | "pro" | "unlimited";
          traceContext?: { sampled: boolean; spanId: string; traceId: string };
        },
        string
      >;
    };
  };
  mcp: {
    clients: {
      getClient: FunctionReference<
        "query",
        "internal",
        { clientId: string },
        any
      >;
      registerClient: FunctionReference<
        "mutation",
        "internal",
        { clientId: string; clientName?: string; redirectUris: Array<string> },
        { ok: true } | { ok: false; retryAfter: number }
      >;
    };
    tokens: {
      cleanupAuthCode: FunctionReference<
        "mutation",
        "internal",
        { codeHash: string },
        null
      >;
      cleanupRefreshToken: FunctionReference<
        "mutation",
        "internal",
        { hashedTokenId: string },
        null
      >;
      createAuthCode: FunctionReference<
        "mutation",
        "internal",
        {
          auth0RefreshToken: string;
          clientId: string;
          codeChallenge: string;
          codeChallengeMethod: "S256";
          redirectUri: string;
          resource: string;
          userId: Id<"users">;
        },
        string
      >;
      exchangeAuthCode: FunctionReference<
        "mutation",
        "internal",
        {
          clientId: string;
          code: string;
          codeVerifier: string;
          redirectUri: string;
          resource: string;
        },
        | { error: string; error_description: string }
        | { resource: string; tokenId: string; userId: Id<"users"> }
      >;
      getRefreshToken: FunctionReference<
        "query",
        "internal",
        { tokenId: string },
        {
          _creationTime: number;
          _id: Id<"mcpRefreshTokens">;
          clientId?: string;
          expiresAt: number;
          hashedTokenId: string;
          resource?: string;
          rotatedAt?: number;
          successorCount?: number;
          userId: Id<"users">;
        } | null
      >;
      rotateRefreshToken: FunctionReference<
        "mutation",
        "internal",
        { clientId: string; resource: string; tokenId: string },
        | { error: string; error_description: string }
        | {
            resource: string;
            reusedRotatedAt?: number;
            tokenId: string;
            userId: Id<"users">;
          }
      >;
    };
  };
  migrations: {
    advanceBillingPeriod: FunctionReference<
      "mutation",
      "internal",
      { orgId: Id<"organizations"> },
      any
    >;
    backfillAll: FunctionReference<"mutation", "internal", {}, any>;
    backfillOrgBilling: {
      backfillOrgBilling: FunctionReference<"mutation", "internal", any, any>;
    };
    backfillOrgs: {
      backfillOrgs: FunctionReference<"mutation", "internal", any, any>;
    };
    removeCollectorCredentialExpiry: {
      removeCollectorCredentialExpiry: FunctionReference<
        "mutation",
        "internal",
        {},
        { migrated: number; scanned: number }
      >;
    };
    repairOrganizationMemberships: {
      repairOrganizationMemberships: FunctionReference<
        "mutation",
        "internal",
        {
          dryRun?: boolean;
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
          table: "users" | "organizationMembers" | "organizations";
        },
        {
          continueCursor: string;
          isDone: boolean;
          missingOwnerUsers: number;
          nonOwnerRolesToRepair: number;
          orphanMemberships: number;
          ownerMembershipsToCreate: number;
          ownerRolesToRepair: number;
          scanned: number;
          usersWithoutActiveMembership: number;
        }
      >;
    };
  };
  providerQuota: {
    cleanupOldReadings: FunctionReference<
      "mutation",
      "internal",
      {},
      { deleted: number }
    >;
    report: FunctionReference<
      "mutation",
      "internal",
      {
        orgId: Id<"organizations">;
        readings: Array<{
          accountHint: string | null;
          accountKey: string;
          plan: string | null;
          provider: "codex";
          windows: Array<{
            key: string;
            label: string | null;
            lengthMinutes: number | null;
            resetsAt: number | null;
            usedPercent: number;
          }>;
        }>;
        userId: Id<"users">;
      },
      null | Array<{
        accountHint: string | null;
        accountKey: string;
        observedAt: number;
        plan: string | null;
        provider: "codex";
        windows: Array<{
          key: string;
          label: string | null;
          lengthMinutes: number | null;
          resetsAt: number | null;
          usedPercent: number;
        }>;
      }>
    >;
  };
  recap: {
    buildInput: FunctionReference<
      "query",
      "internal",
      { recapId: Id<"yearRecaps">; requestedAt: number },
      null | {
        apiKeys: Array<{ analyticsKeyId: string }>;
        orgId: Id<"organizations">;
        timeZone: string;
        userId: Id<"users">;
        year: number;
      }
    >;
    buildMissing: FunctionReference<
      "mutation",
      "internal",
      { cursor?: string },
      null
    >;
    finish: FunctionReference<
      "mutation",
      "internal",
      {
        outcome:
          | {
              coveredThrough: number;
              stats: {
                activeHours: number;
                agents: Array<{
                  costUsd: number;
                  source: string;
                  topModel: string | null;
                  turns: number;
                }>;
                api: {
                  costUsd: number;
                  requests: number;
                  tokens: number;
                  topModel: string;
                } | null;
                conversations: number;
                days: Array<{
                  costUsd: number;
                  day: string;
                  provider: string | null;
                  tokens: number;
                  turns: number;
                }>;
                estimatedCostUsd: number;
                files: {
                  count: number;
                  edits: number;
                  extensions: Array<{ edits: number; extension: string }>;
                  mostEdited: {
                    edits: number;
                    fingerprint: string;
                    path: string;
                  } | null;
                };
                hours: Array<number>;
                longest: {
                  costUsd: number;
                  endedAt: number;
                  project: {
                    fingerprint: string;
                    path: string;
                    remote: string;
                  };
                  source: string;
                  startedAt: number;
                  tokens: number;
                  turns: number;
                } | null;
                modelCount: number;
                models: Array<{
                  costUsd: number;
                  model: string;
                  tokens: number;
                  turns: number;
                }>;
                months: Array<{
                  costUsd: number;
                  tokens: number;
                  topModel: { model: string; turns: number } | null;
                  turns: number;
                }>;
                mostAtOnce: { agents: number; at: number } | null;
                pricedTurns: number;
                projectCount: number;
                projects: Array<{
                  activeDays: number;
                  costUsd: number;
                  fingerprint: string;
                  path: string;
                  remote: string;
                  turns: number;
                }>;
                prompts: number;
                providers: {
                  dailyChanges: number;
                  longestLead: {
                    days: number;
                    from: string;
                    provider: string;
                    to: string;
                  } | null;
                  ranked: Array<{
                    daysLed: number;
                    provider: string;
                    turns: number;
                  }>;
                  weeklyChanges: number;
                };
                pullRequests: number;
                subagents: {
                  count: number;
                  models: Array<{ model: string; turns: number }>;
                  mostInOneConversation: number;
                  turns: number;
                };
                tokens: {
                  cacheRead: number;
                  cacheWrite: number;
                  input: number;
                  output: number;
                };
                tools: {
                  activities: Array<{
                    activity:
                      | "command"
                      | "read"
                      | "search"
                      | "edit"
                      | "delegate"
                      | "web"
                      | "connected"
                      | "other";
                    calls: number;
                  }>;
                  calls: number;
                  failures: number;
                  topCommand: { calls: number; name: string } | null;
                };
                turns: number;
                week: Array<number>;
                workedMs: number;
              };
              status: "ready";
            }
          | { status: "empty" }
          | { status: "failed" };
        recapId: Id<"yearRecaps">;
        requestedAt: number;
      },
      null
    >;
    removeExpired: FunctionReference<"mutation", "internal", {}, null>;
  };
  recapBuild: {
    build: FunctionReference<
      "action",
      "internal",
      { attempt: number; recapId: Id<"yearRecaps">; requestedAt: number },
      null
    >;
  };
};

export declare const components: {
  rateLimiter: import("@convex-dev/rate-limiter/_generated/component.js").ComponentApi<"rateLimiter">;
  splitch: import("@splitch/convex/_generated/component.js").ComponentApi<"splitch">;
  agent: import("@convex-dev/agent/_generated/component.js").ComponentApi<"agent">;
};
