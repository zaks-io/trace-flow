import {
  query,
  mutation,
  internalQuery,
  internalMutation,
  type QueryCtx,
  type MutationCtx,
} from './_generated/server';
import { paginationOptsValidator } from 'convex/server';
import { v, ConvexError } from 'convex/values';
import type { Doc, Id } from './_generated/dataModel';
import { requireAuthenticated } from './auth/auth';
import { getCurrentEnabledUser } from './auth/userHelpers';
import { internal } from './_generated/api';
import {
  apiKeyValidator,
  costAlertChannelConfigValidator,
  costAlertChannelValidator,
  costAlertConditionValidator,
  costAlertScopeValidator,
  costAlertSeverityValidator,
  costAlertStateValidator,
  costAlertValidator,
  organizationValidator,
} from './validators';
import {
  normalizeWebhookHeaders,
  parseWebhookDeliveryUrl,
  sanitizeCostAlertDeliveryError,
} from './costAlertWebhookSecurity';
import { resolveApiKeyAnalyticsId } from './lib/apiKeyHelpers';
import {
  encryptField,
  ensureEncryptedField,
  FIELD_ENCRYPTION_PURPOSES,
  FIELD_ENCRYPTION_VERSION,
} from './lib/fieldEncryption';
import {
  isLiveOrganization,
  getActiveOrganizationMembership,
  requireOrganizationOwner,
} from './auth/userHelpers';

const CONFIG_CHANGE_RECHECK_MS = 5 * 1000;
const MAX_ALERT_STRING_LENGTH = 200;

const costAlertSettingsValidator = v.object({
  rules: v.array(costAlertValidator),
  channels: v.array(costAlertChannelValidator),
  states: v.array(costAlertStateValidator),
  apiKeys: v.array(
    v.object({
      _id: v.id('apiKeys'),
      name: v.optional(v.string()),
      identifier: v.string(),
    }),
  ),
  isOwner: v.boolean(),
});

type OrgContext = QueryCtx | MutationCtx;
type CostAlert = Doc<'costAlerts'>;
type CostAlertScope = NonNullable<CostAlert['scope']>;

export function isOrgOwner(userId: Id<'users'>, ownerId: Id<'users'>): boolean {
  return userId === ownerId;
}

function trimOptionalScopeValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_ALERT_STRING_LENGTH) {
    throw new ConvexError(
      `Scope filter values must be ${MAX_ALERT_STRING_LENGTH} characters or fewer`,
    );
  }
  return trimmed;
}

export function normalizeAlertScope(
  scope: CostAlert['scope'] | undefined,
): CostAlertScope | undefined {
  if (!scope) {
    return undefined;
  }

  const normalized = {
    provider: trimOptionalScopeValue(scope.provider),
    model: trimOptionalScopeValue(scope.model),
    baggageOperation: trimOptionalScopeValue(scope.baggageOperation),
    baggageUserId: trimOptionalScopeValue(scope.baggageUserId),
  };

  return Object.values(normalized).some(Boolean) ? normalized : undefined;
}

function trimModelApprovalValue(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new ConvexError(`${label} is required`);
  }
  if (trimmed.length > MAX_ALERT_STRING_LENGTH) {
    throw new ConvexError(`${label} values must be ${MAX_ALERT_STRING_LENGTH} characters or fewer`);
  }
  return trimmed;
}

export function normalizeApprovedModels(
  approvedModels: Extract<
    CostAlert['condition'],
    { type: 'model_approval_and_pricing' }
  >['approvedModels'],
) {
  const deduped = new Map<string, { provider: string; model: string; allowZeroCost?: boolean }>();

  for (const entry of approvedModels) {
    const provider = trimModelApprovalValue(entry.provider, 'Provider').toLowerCase();
    const model = trimModelApprovalValue(entry.model, 'Model').toLowerCase();
    const key = JSON.stringify([provider, model]);
    const existing = deduped.get(key);
    const allowZeroCost = existing?.allowZeroCost === true || entry.allowZeroCost === true;
    deduped.set(key, {
      provider,
      model,
      allowZeroCost: allowZeroCost ? true : undefined,
    });
  }

  const normalized = Array.from(deduped.values());
  if (normalized.length === 0) {
    throw new ConvexError('Add at least one approved provider/model pair');
  }

  return normalized;
}

export function normalizeAlertCondition(condition: CostAlert['condition']): CostAlert['condition'] {
  switch (condition.type) {
    case 'absolute_spend_threshold':
    case 'single_request_cost_threshold':
    case 'projected_monthly_over':
      if (condition.thresholdUsd <= 0) {
        throw new ConvexError('Threshold must be greater than zero');
      }
      return condition;
    case 'hourly_spend_spike':
      if (condition.baselineHours < 4 || condition.baselineHours > 168) {
        throw new ConvexError('Spike baseline must be between 4 and 168 hours');
      }
      if (condition.multiplier <= 1) {
        throw new ConvexError('Spike multiplier must be greater than 1');
      }
      if (condition.minCurrentHourUsd < 0 || condition.minIncreaseUsd < 0) {
        throw new ConvexError('Spike minimums cannot be negative');
      }
      return condition;
    case 'model_approval_and_pricing':
      return {
        ...condition,
        approvedModels: normalizeApprovedModels(condition.approvedModels),
      };
  }
}

function normalizeApiKeyIds(apiKeyIds: Id<'apiKeys'>[] | undefined): Id<'apiKeys'>[] | undefined {
  return apiKeyIds && apiKeyIds.length > 0 ? apiKeyIds : undefined;
}

export function normalizeChannelConfig(
  config:
    | Doc<'costAlertChannels'>['config']
    | {
        type: 'email';
        recipients: string[];
      }
    | {
        type: 'webhook';
        url: string;
        secret?: string;
        headers?: { key: string; value: string }[];
      },
  options?: { allowPlaceholderValues?: boolean },
) {
  if (config.type === 'email') {
    const recipients = Array.from(
      new Set(
        config.recipients
          .map((recipient) => recipient.trim().toLowerCase())
          .filter((recipient) => recipient.length > 0),
      ),
    );

    if (recipients.length === 0) {
      throw new ConvexError('Email channels require at least one recipient');
    }

    const invalidEmail = recipients.find((r) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r));
    if (invalidEmail) {
      throw new ConvexError(`Invalid email address: ${invalidEmail}`);
    }

    return { type: 'email' as const, recipients };
  }

  const url = config.url.trim();
  try {
    parseWebhookDeliveryUrl(url);
  } catch (error) {
    throw new ConvexError(error instanceof Error ? error.message : 'Invalid webhook URL');
  }

  let headers: { key: string; value: string }[];
  try {
    headers = normalizeWebhookHeaders(config.headers, {
      allowPlaceholderValue: options?.allowPlaceholderValues
        ? WEBHOOK_SECRET_PLACEHOLDER
        : undefined,
    });
  } catch (error) {
    throw new ConvexError(error instanceof Error ? error.message : 'Invalid webhook header');
  }

  const secretTrimmed = config.secret?.trim();
  const isPlaceholder = secretTrimmed === WEBHOOK_SECRET_PLACEHOLDER;

  return {
    type: 'webhook' as const,
    url,
    // Placeholder means "keep existing" — resolved in updateChannel
    secret: isPlaceholder
      ? WEBHOOK_SECRET_PLACEHOLDER
      : secretTrimmed && secretTrimmed.length > 0
        ? secretTrimmed
        : undefined,
    headers: headers.length > 0 ? headers : undefined,
  };
}

export function validateAlertCondition(condition: CostAlert['condition']) {
  normalizeAlertCondition(condition);
}

async function assertApiKeysBelongToOrg(
  ctx: OrgContext,
  orgId: Id<'organizations'>,
  apiKeyIds: Id<'apiKeys'>[] | undefined,
) {
  if (apiKeyIds === undefined || apiKeyIds.length === 0) {
    return;
  }

  for (const apiKeyId of apiKeyIds) {
    const apiKey = await ctx.db.get(apiKeyId);
    if (apiKey?.orgId !== orgId) {
      throw new ConvexError('Invalid API key selection');
    }
  }
}

async function assertChannelsBelongToOrg(
  ctx: OrgContext,
  orgId: Id<'organizations'>,
  channelIds: Id<'costAlertChannels'>[],
) {
  if (channelIds.length === 0) {
    throw new ConvexError('Select at least one channel');
  }

  for (const channelId of channelIds) {
    const channel = await ctx.db.get(channelId);
    if (channel?.orgId !== orgId) {
      throw new ConvexError('Invalid channel selection');
    }
  }
}

export const WEBHOOK_SECRET_PLACEHOLDER = '••••••••';

export function redactChannelConfig(channel: Doc<'costAlertChannels'>): Doc<'costAlertChannels'> {
  if (channel.config.type !== 'webhook') return channel;
  const hasSecret = Boolean(channel.config.secret);
  const hasHeaders = Boolean(channel.config.headers?.length);
  if (!hasSecret && !hasHeaders) return channel;
  return {
    ...channel,
    config: {
      ...channel.config,
      ...(hasSecret ? { secret: WEBHOOK_SECRET_PLACEHOLDER } : {}),
      ...(hasHeaders
        ? {
            headers: channel.config.headers!.map((header) => ({
              key: header.key,
              value: WEBHOOK_SECRET_PLACEHOLDER,
            })),
          }
        : {}),
    },
  };
}

async function prepareWebhookConfigForStorage(
  orgId: Id<'organizations'>,
  config: Doc<'costAlertChannels'>['config'],
  existing?: Pick<Doc<'costAlertChannels'>, 'config' | 'encryptionVersion'>,
): Promise<{ config: Doc<'costAlertChannels'>['config']; encryptionVersion?: number }> {
  if (config.type !== 'webhook') return { config, encryptionVersion: undefined };

  const existingWebhook = existing?.config.type === 'webhook' ? existing.config : undefined;
  const existingEncryptionVersion = existing?.encryptionVersion;
  let secret: string | undefined;
  if (config.secret === WEBHOOK_SECRET_PLACEHOLDER) {
    if (!existingWebhook?.secret) {
      throw new ConvexError('Enter a webhook signing secret');
    }
    secret = (
      await ensureEncryptedField(
        existingWebhook.secret,
        {
          purpose: FIELD_ENCRYPTION_PURPOSES.webhookSecret,
          binding: String(orgId),
        },
        existingEncryptionVersion,
      )
    ).value;
  } else if (config.secret) {
    secret = await encryptField(config.secret, {
      purpose: FIELD_ENCRYPTION_PURPOSES.webhookSecret,
      binding: String(orgId),
    });
  }

  let headers: { key: string; value: string }[] | undefined;
  if (config.headers && config.headers.length > 0) {
    const existingHeadersByKey = new Map<string, string[]>();
    for (const header of existingWebhook?.headers ?? []) {
      const lower = header.key.toLowerCase();
      const values = existingHeadersByKey.get(lower);
      if (values) {
        values.push(header.value);
      } else {
        existingHeadersByKey.set(lower, [header.value]);
      }
    }

    const incomingCountByKey = new Map<string, number>();
    const placeholderCountByKey = new Map<string, number>();
    for (const header of config.headers) {
      const lower = header.key.toLowerCase();
      incomingCountByKey.set(lower, (incomingCountByKey.get(lower) ?? 0) + 1);
      if (header.value === WEBHOOK_SECRET_PLACEHOLDER) {
        placeholderCountByKey.set(lower, (placeholderCountByKey.get(lower) ?? 0) + 1);
      }
    }

    const occurrenceByKey = new Map<string, number>();
    headers = await Promise.all(
      config.headers.map(async (header) => {
        const lower = header.key.toLowerCase();
        const occurrenceIndex = occurrenceByKey.get(lower) ?? 0;
        occurrenceByKey.set(lower, occurrenceIndex + 1);
        const binding = `${orgId}:${lower}`;

        if (header.value === WEBHOOK_SECRET_PLACEHOLDER) {
          const existingValues = existingHeadersByKey.get(lower) ?? [];
          if (existingValues.length === 0) {
            throw new ConvexError(`Enter a value for webhook header "${header.key}"`);
          }
          if (existingValues.length === 1) {
            if ((placeholderCountByKey.get(lower) ?? 0) > 1) {
              throw new ConvexError(`Enter a value for webhook header "${header.key}"`);
            }
            const { value } = await ensureEncryptedField(
              existingValues[0]!,
              {
                purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader,
                binding,
              },
              existingEncryptionVersion,
            );
            return { key: header.key, value };
          }

          const incomingCount = incomingCountByKey.get(lower) ?? 0;
          const placeholderCount = placeholderCountByKey.get(lower) ?? 0;
          // Without per-row IDs, editing, adding, or removing any entry of a duplicated
          // header name makes surviving placeholders ambiguous (e.g. removing row 0 and
          // adding a new value keeps count unchanged while shifting row 1 to index 0).
          // Only preserve duplicate placeholders when every occurrence remains masked
          // at the exact same count (e.g. editing URL or another header).
          if (
            incomingCount !== existingValues.length ||
            placeholderCount !== existingValues.length
          ) {
            throw new ConvexError(
              `Re-enter all values for duplicate webhook header "${header.key}" when editing it`,
            );
          }

          const { value } = await ensureEncryptedField(
            existingValues[occurrenceIndex]!,
            {
              purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader,
              binding,
            },
            existingEncryptionVersion,
          );
          return { key: header.key, value };
        }

        return {
          key: header.key,
          value: await encryptField(header.value, {
            purpose: FIELD_ENCRYPTION_PURPOSES.webhookHeader,
            binding,
          }),
        };
      }),
    );
  }

  return {
    config: {
      type: 'webhook' as const,
      url: config.url,
      ...(secret !== undefined ? { secret } : {}),
      ...(headers !== undefined ? { headers } : {}),
    },
    encryptionVersion: FIELD_ENCRYPTION_VERSION,
  };
}

async function getSettingsForOrg(ctx: QueryCtx, orgId: Id<'organizations'>, isOwner: boolean) {
  const [rules, channels, states, apiKeys] = await Promise.all([
    ctx.db
      .query('costAlerts')
      .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
      .collect(),
    ctx.db
      .query('costAlertChannels')
      .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
      .collect(),
    ctx.db
      .query('costAlertStates')
      .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
      .collect(),
    ctx.db
      .query('apiKeys')
      .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
      .collect(),
  ]);

  return {
    rules: rules.sort((a, b) => b.updatedAt - a.updatedAt),
    channels: channels.sort((a, b) => b.updatedAt - a.updatedAt).map(redactChannelConfig),
    states: states.map((state) => ({
      ...state,
      ...(state.lastDeliveryError !== undefined
        ? { lastDeliveryError: sanitizeCostAlertDeliveryError(state.lastDeliveryError) }
        : {}),
    })),
    apiKeys: (
      await Promise.all(
        apiKeys.map(async (apiKey) => {
          const identifier = await resolveApiKeyAnalyticsId(apiKey);
          if (!identifier) return null;
          return {
            _id: apiKey._id,
            name: apiKey.name,
            identifier,
          };
        }),
      )
    ).filter((entry): entry is NonNullable<typeof entry> => entry !== null),
    isOwner,
  };
}

async function updateMonitorSchedule(
  ctx: MutationCtx,
  orgId: Id<'organizations'>,
  delayMs: number | null,
  metadata?: { lastEvaluatedAt?: number; lastError?: string | undefined },
) {
  const [organization, existingMonitor, alerts] = await Promise.all([
    ctx.db.get(orgId),
    ctx.db
      .query('costAlertMonitors')
      .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
      .first(),
    ctx.db
      .query('costAlerts')
      .withIndex('by_org_id', (q) => q.eq('orgId', orgId))
      .collect(),
  ]);

  if (!isLiveOrganization(organization)) {
    if (existingMonitor?.schedulerId) {
      try {
        await ctx.scheduler.cancel(existingMonitor.schedulerId);
      } catch {
        // The scheduled evaluation already completed or was canceled.
      }
    }
    if (existingMonitor) await ctx.db.delete(existingMonitor._id);
    return;
  }

  const hasEnabledAlerts = alerts.some((alert) => alert.enabled);
  const shouldSchedule = hasEnabledAlerts && delayMs !== null;

  let schedulerId: Id<'_scheduled_functions'> | undefined;
  let nextEvaluationAt: number | undefined;

  // Schedule new function BEFORE cancelling old one so a failed runAfter
  // doesn't leave the monitor permanently dead.
  if (shouldSchedule) {
    schedulerId = await ctx.scheduler.runAfter(
      delayMs,
      internal.integrations.costAlerts.evaluateOrg,
      {
        orgId,
      },
    );
    nextEvaluationAt = Date.now() + delayMs;
  }

  // A scheduled evaluation reschedules itself through syncMonitor. Convex 1.50+ throws when a
  // scheduled job cancels itself, and the running evaluation is finishing anyway.
  const { scheduledFunctionId } = await ctx.meta.getRequestMetadata();
  if (existingMonitor?.schedulerId && existingMonitor.schedulerId !== scheduledFunctionId) {
    await ctx.scheduler.cancel(existingMonitor.schedulerId);
  }

  if (existingMonitor) {
    await ctx.db.patch(existingMonitor._id, {
      schedulerId,
      nextEvaluationAt,
      lastEvaluatedAt: metadata?.lastEvaluatedAt ?? existingMonitor.lastEvaluatedAt,
      lastError: metadata?.lastError,
    });
    return;
  }

  await ctx.db.insert('costAlertMonitors', {
    orgId,
    schedulerId,
    nextEvaluationAt,
    lastEvaluatedAt: metadata?.lastEvaluatedAt,
    lastError: metadata?.lastError,
  });
}

export const listForCurrentOrg = query({
  args: {},
  returns: costAlertSettingsValidator,
  handler: async (ctx) => {
    await requireAuthenticated(ctx);
    const user = await getCurrentEnabledUser(ctx);
    const active = await getActiveOrganizationMembership(ctx, user);
    if (!active) {
      return {
        rules: [],
        channels: [],
        states: [],
        apiKeys: [],
        isOwner: false,
      };
    }

    const isOwner = active.organization.ownerId === active.user._id;
    return getSettingsForOrg(ctx, active.orgId, isOwner);
  },
});

export const listDeliveries = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    await requireAuthenticated(ctx);
    const user = await getCurrentEnabledUser(ctx);
    const active = await getActiveOrganizationMembership(ctx, user);
    if (!active) {
      return { page: [], isDone: true, continueCursor: '' };
    }

    const result = await ctx.db
      .query('costAlertDeliveries')
      .withIndex('by_org_id_attempted_at', (q) => q.eq('orgId', active.orgId))
      .order('desc')
      .paginate(args.paginationOpts);

    return {
      ...result,
      page: result.page.map((delivery) => ({
        ...delivery,
        ...(delivery.error !== undefined
          ? { error: sanitizeCostAlertDeliveryError(delivery.error) }
          : {}),
      })),
    };
  },
});

export const createChannel = mutation({
  args: {
    name: v.string(),
    config: costAlertChannelConfigValidator,
  },
  returns: v.id('costAlertChannels'),
  handler: async (ctx, args) => {
    await requireAuthenticated(ctx);
    const { user, organization: org } = await requireOrganizationOwner(ctx);
    const name = args.name.trim();
    if (name.length === 0) {
      throw new ConvexError('Channel name is required');
    }

    const now = Date.now();
    const { config, encryptionVersion } = await prepareWebhookConfigForStorage(
      org._id,
      normalizeChannelConfig(args.config),
    );
    const channelId = await ctx.db.insert('costAlertChannels', {
      orgId: org._id,
      name,
      enabled: true,
      config,
      ...(encryptionVersion !== undefined ? { encryptionVersion } : {}),
      createdByUserId: user._id,
      createdAt: now,
      updatedAt: now,
    });

    await updateMonitorSchedule(ctx, org._id, CONFIG_CHANGE_RECHECK_MS);
    return channelId;
  },
});

export const updateChannel = mutation({
  args: {
    id: v.id('costAlertChannels'),
    name: v.optional(v.string()),
    config: v.optional(costAlertChannelConfigValidator),
    expectedUpdatedAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireAuthenticated(ctx);
    const { organization: org } = await requireOrganizationOwner(ctx);
    const channel = await ctx.db.get(args.id);
    if (channel?.orgId !== org._id) {
      throw new ConvexError('Channel not found');
    }
    if (args.expectedUpdatedAt !== undefined && args.expectedUpdatedAt !== channel.updatedAt) {
      throw new ConvexError('This channel was updated elsewhere. Reload and try again.');
    }

    const prepared = args.config
      ? await prepareWebhookConfigForStorage(
          org._id,
          normalizeChannelConfig(args.config, { allowPlaceholderValues: true }),
          channel,
        )
      : { config: channel.config, encryptionVersion: channel.encryptionVersion };

    await ctx.db.patch(args.id, {
      name: args.name?.trim() ?? channel.name,
      config: prepared.config,
      encryptionVersion: prepared.encryptionVersion,
      updatedAt: Math.max(Date.now(), channel.updatedAt + 1),
    });

    await updateMonitorSchedule(ctx, org._id, CONFIG_CHANGE_RECHECK_MS);
    return null;
  },
});

export const toggleChannel = mutation({
  args: { id: v.id('costAlertChannels') },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireAuthenticated(ctx);
    const { organization: org } = await requireOrganizationOwner(ctx);
    const channel = await ctx.db.get(args.id);
    if (channel?.orgId !== org._id) {
      throw new ConvexError('Channel not found');
    }

    await ctx.db.patch(args.id, {
      enabled: !channel.enabled,
      updatedAt: Math.max(Date.now(), channel.updatedAt + 1),
    });

    await updateMonitorSchedule(ctx, org._id, CONFIG_CHANGE_RECHECK_MS);
    return null;
  },
});

export const removeChannel = mutation({
  args: { id: v.id('costAlertChannels') },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireAuthenticated(ctx);
    const { user, organization: org } = await requireOrganizationOwner(ctx);
    const channel = await ctx.db.get(args.id);
    if (channel?.orgId !== org._id) {
      throw new ConvexError('Channel not found');
    }

    const alerts = await ctx.db
      .query('costAlerts')
      .withIndex('by_org_id', (q) => q.eq('orgId', org._id))
      .collect();

    await Promise.all(
      alerts
        .filter((alert) => alert.channelIds.includes(args.id))
        .map((alert) =>
          ctx.db.patch(alert._id, {
            channelIds: alert.channelIds.filter((channelId) => channelId !== args.id),
            updatedAt: Date.now(),
            updatedByUserId: user._id,
          }),
        ),
    );

    await ctx.db.delete(args.id);
    await updateMonitorSchedule(ctx, org._id, CONFIG_CHANGE_RECHECK_MS);
    return null;
  },
});

export const testChannel = mutation({
  args: { channelId: v.id('costAlertChannels') },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireAuthenticated(ctx);
    const { organization: org } = await requireOrganizationOwner(ctx);
    const channel = await ctx.db.get(args.channelId);
    if (channel?.orgId !== org._id) {
      throw new ConvexError('Channel not found');
    }

    await ctx.scheduler.runAfter(0, internal.integrations.costAlerts.sendTestChannel, {
      orgId: org._id,
      channelId: args.channelId,
    });
    return null;
  },
});

export const createAlert = mutation({
  args: {
    name: v.string(),
    severity: costAlertSeverityValidator,
    apiKeyIds: v.optional(v.array(v.id('apiKeys'))),
    scope: v.optional(costAlertScopeValidator),
    channelIds: v.array(v.id('costAlertChannels')),
    cooldownMinutes: v.number(),
    notifyOnRecovery: v.boolean(),
    condition: costAlertConditionValidator,
  },
  returns: v.id('costAlerts'),
  handler: async (ctx, args) => {
    await requireAuthenticated(ctx);
    const { user, organization: org } = await requireOrganizationOwner(ctx);
    const condition = normalizeAlertCondition(args.condition);
    await assertApiKeysBelongToOrg(ctx, org._id, args.apiKeyIds);
    await assertChannelsBelongToOrg(ctx, org._id, args.channelIds);

    const name = args.name.trim();
    if (name.length === 0) {
      throw new ConvexError('Alert name is required');
    }

    if (args.cooldownMinutes < 0) {
      throw new ConvexError('Cooldown must be zero or greater');
    }

    const now = Date.now();
    const alertId = await ctx.db.insert('costAlerts', {
      orgId: org._id,
      name,
      enabled: true,
      severity: args.severity,
      apiKeyIds: normalizeApiKeyIds(args.apiKeyIds),
      scope: normalizeAlertScope(args.scope),
      channelIds: args.channelIds,
      cooldownMinutes: args.cooldownMinutes,
      notifyOnRecovery: args.notifyOnRecovery,
      condition,
      createdByUserId: user._id,
      updatedByUserId: user._id,
      createdAt: now,
      updatedAt: now,
    });

    await updateMonitorSchedule(ctx, org._id, CONFIG_CHANGE_RECHECK_MS);
    return alertId;
  },
});

export const updateAlert = mutation({
  args: {
    id: v.id('costAlerts'),
    name: v.optional(v.string()),
    severity: v.optional(costAlertSeverityValidator),
    apiKeyIds: v.optional(v.array(v.id('apiKeys'))),
    scope: v.optional(costAlertScopeValidator),
    channelIds: v.optional(v.array(v.id('costAlertChannels'))),
    cooldownMinutes: v.optional(v.number()),
    notifyOnRecovery: v.optional(v.boolean()),
    condition: v.optional(costAlertConditionValidator),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireAuthenticated(ctx);
    const { user, organization: org } = await requireOrganizationOwner(ctx);
    const alert = await ctx.db.get(args.id);
    if (alert?.orgId !== org._id) {
      throw new ConvexError('Alert not found');
    }

    const nextCondition = normalizeAlertCondition(args.condition ?? alert.condition);
    const nextApiKeyIds =
      args.apiKeyIds === undefined ? alert.apiKeyIds : normalizeApiKeyIds(args.apiKeyIds);
    const nextScope = args.scope === undefined ? alert.scope : normalizeAlertScope(args.scope);
    const nextChannelIds = args.channelIds ?? alert.channelIds;
    await assertApiKeysBelongToOrg(ctx, org._id, nextApiKeyIds);
    await assertChannelsBelongToOrg(ctx, org._id, nextChannelIds);

    const nextCooldownMinutes = args.cooldownMinutes ?? alert.cooldownMinutes;
    if (nextCooldownMinutes < 0) {
      throw new ConvexError('Cooldown must be zero or greater');
    }

    await ctx.db.patch(args.id, {
      name: args.name?.trim() ?? alert.name,
      severity: args.severity ?? alert.severity,
      apiKeyIds: nextApiKeyIds,
      scope: nextScope,
      channelIds: nextChannelIds,
      cooldownMinutes: nextCooldownMinutes,
      notifyOnRecovery: args.notifyOnRecovery ?? alert.notifyOnRecovery,
      condition: nextCondition,
      updatedByUserId: user._id,
      updatedAt: Date.now(),
    });

    await updateMonitorSchedule(ctx, org._id, CONFIG_CHANGE_RECHECK_MS);
    return null;
  },
});

export const toggleAlert = mutation({
  args: { id: v.id('costAlerts') },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireAuthenticated(ctx);
    const { user, organization: org } = await requireOrganizationOwner(ctx);
    const alert = await ctx.db.get(args.id);
    if (alert?.orgId !== org._id) {
      throw new ConvexError('Alert not found');
    }

    await ctx.db.patch(args.id, {
      enabled: !alert.enabled,
      updatedByUserId: user._id,
      updatedAt: Date.now(),
    });

    await updateMonitorSchedule(ctx, org._id, CONFIG_CHANGE_RECHECK_MS);
    return null;
  },
});

export const removeAlert = mutation({
  args: { id: v.id('costAlerts') },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireAuthenticated(ctx);
    const { organization: org } = await requireOrganizationOwner(ctx);
    const alert = await ctx.db.get(args.id);
    if (alert?.orgId !== org._id) {
      throw new ConvexError('Alert not found');
    }

    const state = await ctx.db
      .query('costAlertStates')
      .withIndex('by_alert_id', (q) => q.eq('costAlertId', args.id))
      .first();

    if (state) await ctx.db.delete(state._id);
    await ctx.db.delete(args.id);

    await ctx.scheduler.runAfter(0, internal.costAlerts.cleanupDeliveries, {
      costAlertId: args.id,
    });

    await updateMonitorSchedule(ctx, org._id, CONFIG_CHANGE_RECHECK_MS);
    return null;
  },
});

const DELIVERY_CLEANUP_BATCH_SIZE = 200;

export const cleanupDeliveries = internalMutation({
  args: { costAlertId: v.id('costAlerts') },
  returns: v.null(),
  handler: async (ctx, args) => {
    const batch = await ctx.db
      .query('costAlertDeliveries')
      .withIndex('by_alert_id', (q) => q.eq('costAlertId', args.costAlertId))
      .take(DELIVERY_CLEANUP_BATCH_SIZE);

    if (batch.length === 0) return null;

    await Promise.all(batch.map((d) => ctx.db.delete(d._id)));

    if (batch.length === DELIVERY_CLEANUP_BATCH_SIZE) {
      await ctx.scheduler.runAfter(0, internal.costAlerts.cleanupDeliveries, {
        costAlertId: args.costAlertId,
      });
    }

    return null;
  },
});

export const getRuntimeContext = internalQuery({
  args: { orgId: v.id('organizations') },
  returns: v.object({
    org: v.union(organizationValidator, v.null()),
    alerts: v.array(costAlertValidator),
    channels: v.array(costAlertChannelValidator),
    states: v.array(costAlertStateValidator),
    apiKeys: v.array(apiKeyValidator),
  }),
  handler: async (ctx, args) => {
    const [org, alerts, channels, states, apiKeys] = await Promise.all([
      ctx.db.get(args.orgId),
      ctx.db
        .query('costAlerts')
        .withIndex('by_org_id', (q) => q.eq('orgId', args.orgId))
        .collect(),
      ctx.db
        .query('costAlertChannels')
        .withIndex('by_org_id', (q) => q.eq('orgId', args.orgId))
        .collect(),
      ctx.db
        .query('costAlertStates')
        .withIndex('by_org_id', (q) => q.eq('orgId', args.orgId))
        .collect(),
      ctx.db
        .query('apiKeys')
        .withIndex('by_org_id', (q) => q.eq('orgId', args.orgId))
        .collect(),
    ]);

    return { org, alerts, channels, states, apiKeys };
  },
});

export const recoverStaleMonitors = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    const staleThreshold = now - 15 * 60 * 1000;

    // Only fetch monitors that are overdue (nextEvaluationAt < staleThreshold). Bound the range
    // from below so deliberately-unscheduled monitors (nextEvaluationAt undefined, which sorts
    // before all numbers) don't fill the page and starve genuinely stale monitors out of take(50).
    const staleMonitors = await ctx.db
      .query('costAlertMonitors')
      .withIndex('by_next_evaluation', (q) =>
        q.gt('nextEvaluationAt', 0).lt('nextEvaluationAt', staleThreshold),
      )
      .take(50);

    for (const monitor of staleMonitors) {
      await updateMonitorSchedule(ctx, monitor.orgId, 0, {
        lastError: `Monitor recovered by cron at ${new Date(now).toISOString()}`,
      });
    }

    return null;
  },
});

export const syncMonitor = internalMutation({
  args: {
    orgId: v.id('organizations'),
    delayMs: v.union(v.number(), v.null()),
    lastEvaluatedAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await updateMonitorSchedule(ctx, args.orgId, args.delayMs, {
      lastEvaluatedAt: args.lastEvaluatedAt,
      lastError: args.lastError,
    });
    return null;
  },
});

export const recordState = internalMutation({
  args: {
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
  },
  returns: v.union(v.id('costAlertStates'), v.null()),
  handler: async (ctx, args) => {
    if (!isLiveOrganization(await ctx.db.get(args.orgId))) return null;
    const existing = await ctx.db
      .query('costAlertStates')
      .withIndex('by_alert_id', (q) => q.eq('costAlertId', args.costAlertId))
      .first();

    if (existing) {
      await ctx.db.patch(existing._id, {
        active: args.active,
        lastEvaluatedAt: args.lastEvaluatedAt,
        lastNotificationAt: args.lastNotificationAt,
        lastTriggeredAt: args.lastTriggeredAt,
        lastRecoveredAt: args.lastRecoveredAt,
        lastMetricValue: args.lastMetricValue,
        lastMetricLabel: args.lastMetricLabel,
        lastSummary: args.lastSummary,
        lastDeliveryError: args.lastDeliveryError,
      });
      return existing._id;
    }

    return await ctx.db.insert('costAlertStates', args);
  },
});

export const recordDelivery = internalMutation({
  args: {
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
  },
  returns: v.union(v.id('costAlertDeliveries'), v.null()),
  handler: async (ctx, args) => {
    if (!isLiveOrganization(await ctx.db.get(args.orgId))) return null;
    const existing = await ctx.db
      .query('costAlertDeliveries')
      .withIndex('by_idempotency_key', (q) => q.eq('idempotencyKey', args.idempotencyKey))
      .first();

    if (existing) {
      await ctx.db.patch(existing._id, {
        status: args.status,
        payloadSummary: args.payloadSummary,
        attemptedAt: args.attemptedAt,
        deliveredAt: args.deliveredAt,
        error: args.error,
      });
      return existing._id;
    }

    return await ctx.db.insert('costAlertDeliveries', args);
  },
});

export const COST_ALERT_DELIVERY_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const DELIVERY_RETENTION_BATCH_SIZE = 500;

export const cleanupOldDeliveries = internalMutation({
  args: {},
  returns: v.object({ deleted: v.number() }),
  handler: async (ctx) => {
    const cutoff = Date.now() - COST_ALERT_DELIVERY_RETENTION_MS;
    const oldDeliveries = await ctx.db
      .query('costAlertDeliveries')
      .withIndex('by_attempted_at', (q) => q.lt('attemptedAt', cutoff))
      .take(DELIVERY_RETENTION_BATCH_SIZE);

    for (const delivery of oldDeliveries) {
      await ctx.db.delete(delivery._id);
    }

    if (oldDeliveries.length === DELIVERY_RETENTION_BATCH_SIZE) {
      await ctx.scheduler.runAfter(0, internal.costAlerts.cleanupOldDeliveries, {});
    }

    return { deleted: oldDeliveries.length };
  },
});
