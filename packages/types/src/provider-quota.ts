/**
 * Wire contract for `POST /v1/provider-quota`: what each provider says is left of the user's own
 * coding subscription. `packages/collector-contracts/src/provider_quota.rs` mirrors it, and both test
 * against `fixtures/provider-quota.sample.json`. See docs/adr/0016-provider-usage-tracking.md.
 */

export const QUOTA_PROVIDERS = ['codex'] as const;
export type QuotaProvider = (typeof QUOTA_PROVIDERS)[number];

export interface ProviderQuotaWindow {
  /** Names the same limit across readings, for example `codex/primary/10080m`. */
  key: string;
  /** The provider's own name for the limit, when it has one. */
  label: string | null;
  length_minutes: number | null;
  /** Can pass 100 when the provider allows overage. */
  used_percent: number;
  /** Unix seconds. */
  resets_at: number | null;
}

export interface ProviderQuotaReading {
  provider: QuotaProvider;
  /** SHA-256 of the provider and its account ID, computed on the user's machine. */
  account_key: string;
  /** A redacted email such as `i***@example.com`. */
  account_hint: string | null;
  plan: string | null;
  windows: ProviderQuotaWindow[];
}

/** This machine's readings. An empty list only asks for the current accounts. */
export interface ProviderQuotaReport {
  readings: ProviderQuotaReading[];
}

export interface ProviderQuotaAccount extends ProviderQuotaReading {
  /** When Trace Flow stored the reading, in Unix milliseconds. */
  observed_at: number;
}

export interface ProviderQuotaResponse {
  accounts: ProviderQuotaAccount[];
}

const MAX_READINGS = 8;
const MAX_WINDOWS = 16;
const MAX_WINDOW_MINUTES = 366 * 24 * 60;
const MAX_USED_PERCENT = 1000;
// Bounds that only a Unix time in seconds falls inside, so milliseconds are refused.
const MIN_RESET_SECONDS = 1_000_000_000;
const MAX_RESET_SECONDS = 100_000_000_000;

const ACCOUNT_KEY = /^[a-f0-9]{64}$/;
const REDACTED_EMAIL = /^[^\s@*]\*{3}@[^\s@*]{1,253}$/u;
const PLAN = /^[a-z0-9_]{1,64}$/;
const WINDOW_KEY = /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,127}$/;
// Provider text shown to the user. Without `@` it cannot carry an email address.
const WINDOW_LABEL = /^[^\p{Cc}@]{1,64}$/u;

const REPORT_FIELDS = ['readings'];
const READING_FIELDS = ['provider', 'account_key', 'account_hint', 'plan', 'windows'];
const WINDOW_FIELDS = ['key', 'label', 'length_minutes', 'used_percent', 'resets_at'];

/** True for an object with exactly `fields`, so an unexpected field is refused, never stored. */
function hasExactly(value: unknown, fields: string[]): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === fields.length && fields.every((field) => keys.includes(field));
}

function isNullOr(value: unknown, pattern: RegExp): boolean {
  return value === null || (typeof value === 'string' && pattern.test(value));
}

function isWithin(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && value >= min && value <= max;
}

function isWindow(value: unknown): value is ProviderQuotaWindow {
  return (
    hasExactly(value, WINDOW_FIELDS) &&
    typeof value.key === 'string' &&
    WINDOW_KEY.test(value.key) &&
    isNullOr(value.label, WINDOW_LABEL) &&
    (value.length_minutes === null ||
      (Number.isInteger(value.length_minutes) &&
        isWithin(value.length_minutes, 1, MAX_WINDOW_MINUTES))) &&
    isWithin(value.used_percent, 0, MAX_USED_PERCENT) &&
    (value.resets_at === null ||
      (Number.isInteger(value.resets_at) &&
        isWithin(value.resets_at, MIN_RESET_SECONDS, MAX_RESET_SECONDS)))
  );
}

function isReading(value: unknown): value is ProviderQuotaReading {
  return (
    hasExactly(value, READING_FIELDS) &&
    QUOTA_PROVIDERS.some((provider) => provider === value.provider) &&
    typeof value.account_key === 'string' &&
    ACCOUNT_KEY.test(value.account_key) &&
    isNullOr(value.account_hint, REDACTED_EMAIL) &&
    isNullOr(value.plan, PLAN) &&
    Array.isArray(value.windows) &&
    value.windows.length > 0 &&
    value.windows.length <= MAX_WINDOWS &&
    value.windows.every(isWindow) &&
    new Set(value.windows.map((window) => window.key)).size === value.windows.length
  );
}

export function isProviderQuotaReport(value: unknown): value is ProviderQuotaReport {
  return (
    hasExactly(value, REPORT_FIELDS) &&
    Array.isArray(value.readings) &&
    value.readings.length <= MAX_READINGS &&
    value.readings.every(isReading) &&
    new Set(value.readings.map((reading) => `${reading.provider}:${reading.account_key}`)).size ===
      value.readings.length
  );
}
