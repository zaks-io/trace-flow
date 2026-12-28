/** `unlimited` is private: only an administrator grants it, and Stripe never assigns or removes it. */
export type SubscriptionTier = 'hobby' | 'pro' | 'unlimited';
export type BillingStatus = 'active' | 'grace' | 'suspended' | 'canceled';

export const TIER_CONFIG = {
  hobby: { monthlyUnits: 25_000, overagePer100kCents: 0 },
  pro: { monthlyUnits: 100_000, overagePer100kCents: 500 },
  unlimited: { monthlyUnits: 999_999_999, overagePer100kCents: 0 },
} as const;

/** Whether a tier includes the paid product features, however it was granted. */
export function hasProFeatures(tier: SubscriptionTier | undefined): boolean {
  return tier === 'pro' || tier === 'unlimited';
}

/**
 * 50 years stands in for "forever". ClickHouse `DateTime` spans 1970 to 2106 and wraps outside it, so
 * both `now() - days` (read cutoffs) and `ReceivedAt + days` (row expiry) must stay inside that range.
 */
const UNLIMITED_DAYS = 18_250;

export const UNITS_PER_ADDON = 100_000;

export const RETENTION_DAYS = {
  hobby: 7,
  pro: 30,
  unlimited: UNLIMITED_DAYS,
} as const;

export const LLM_ROLLUP_VISIBILITY_DAYS = {
  hobby: 7,
  pro: 365,
  unlimited: UNLIMITED_DAYS,
} as const;

/**
 * How far back each tier may read agent facts. Hobby and Pro facts are deleted after one calendar
 * year, so Pro sees all of it (366 days when the year spans February 29) and Hobby only its last week
 * (ADR 0012, Retention and visibility). Unlimited facts are kept.
 */
export const AGENT_VISIBILITY_DAYS = {
  hobby: 7,
  pro: 366,
  unlimited: UNLIMITED_DAYS,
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
