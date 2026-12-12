export type SubscriptionTier = 'hobby' | 'pro';
export type BillingStatus = 'active' | 'grace' | 'suspended' | 'canceled';

export const TIER_CONFIG = {
  hobby: { monthlyUnits: 25_000, overagePer100kCents: 0 },
  pro: { monthlyUnits: 100_000, overagePer100kCents: 500 },
} as const;

export const UNITS_PER_ADDON = 100_000;

export const RETENTION_DAYS = {
  hobby: 7,
  pro: 30,
} as const;

export const LLM_ROLLUP_VISIBILITY_DAYS = {
  hobby: 7,
  pro: 365,
} as const;

/**
 * How far back each tier may read agent facts. Agent facts keep a one-calendar-year TTL whatever
 * the tier, so Pro sees all of it (366 days when the year spans February 29) and Hobby only its
 * last week (ADR 0012, Retention and visibility).
 */
export const AGENT_VISIBILITY_DAYS = {
  hobby: 7,
  pro: 366,
} as const;

export interface SubscriptionKVData {
  tier: SubscriptionTier;
  status: BillingStatus;
  monthlyUnits: number;
  addonUnits: number;
  currentPeriodStart?: number;
  currentPeriodEnd?: number;
  autoOverage?: boolean;
  overageCapCents?: number;
  cancelAtPeriodEnd?: boolean;
}
