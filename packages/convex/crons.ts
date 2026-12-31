import { cronJobs } from 'convex/server';
import { internal } from './_generated/api';
import { scheduleAgentSnapshotCleanup } from './agentSnapshotCleanup';

const crons = cronJobs();

crons.weekly(
  'cleanup old stripe events',
  { dayOfWeek: 'sunday', hourUTC: 4, minuteUTC: 0 },
  internal.billing.stripeEvents.cleanupOldEvents,
);

crons.weekly(
  'cleanup old cost alert deliveries',
  { dayOfWeek: 'sunday', hourUTC: 4, minuteUTC: 15 },
  internal.costAlerts.cleanupOldDeliveries,
);

crons.weekly(
  'cleanup stale agent session owners',
  { dayOfWeek: 'sunday', hourUTC: 4, minuteUTC: 30 },
  internal.agentSessionOwners.cleanupStaleOwners,
);

crons.weekly(
  'cleanup old provider quota readings',
  { dayOfWeek: 'sunday', hourUTC: 4, minuteUTC: 45 },
  internal.providerQuota.cleanupOldReadings,
);

crons.hourly(
  'recover stale cost alert monitors',
  { minuteUTC: 5 },
  internal.costAlerts.recoverStaleMonitors,
);

// A message is priced once, so a new model's price has to reach KV soon after models.dev lists it.
crons.interval(
  'import model pricing from models.dev',
  { minutes: 5 },
  internal.billing.modelPricing.importFromModelsDevInternal,
);

crons.interval(
  'publish OpenRouter fallback prices',
  { minutes: 5 },
  internal.billing.pricingSync.publishOpenRouterCatalog,
  {},
);

crons.daily(
  'import model pricing from OpenRouter',
  { hourUTC: 6, minuteUTC: 45 },
  internal.billing.modelPricing.importFromOpenRouterInternal,
);

crons.hourly(
  'remove superseded agent snapshots',
  { minuteUTC: 20 },
  scheduleAgentSnapshotCleanup,
  {},
);

crons.daily(
  'remove expired year recaps',
  { hourUTC: 5, minuteUTC: 0 },
  internal.recap.removeExpired,
);

// January 2: the year is over everywhere, and builds stop at the end of the day (RECAP_BUILDS_UNTIL).
crons.cron('build missing year recaps', '0 12,15,18,21 2 1 *', internal.recap.buildMissing, {});

crons.weekly(
  'delete expired agent history',
  { dayOfWeek: 'sunday', hourUTC: 5, minuteUTC: 50 },
  internal.agentHistoryExpiry.start,
  {},
);

export default crons;
