import { cronJobs } from 'convex/server';
import { internal } from './_generated/api';
import { scheduleAgentSnapshotCleanup } from './agentSnapshotCleanup';

const crons = cronJobs();

crons.weekly(
  'cleanup old stripe events',
  { dayOfWeek: 'sunday', hourUTC: 4, minuteUTC: 0 },
  internal.billing.stripeEvents.cleanupOldEvents,
);

crons.hourly(
  'recover stale cost alert monitors',
  { minuteUTC: 5 },
  internal.costAlerts.recoverStaleMonitors,
);

crons.daily(
  'import model pricing from models.dev',
  { hourUTC: 6, minuteUTC: 30 },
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

export default crons;
