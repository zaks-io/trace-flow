import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isProviderQuotaReport, type ProviderQuotaResponse } from '../provider-quota';

const window = {
  key: 'codex/primary',
  label: null,
  length_minutes: 10_080,
  used_percent: 72,
  resets_at: 1_798_322_338,
};
const reading = {
  provider: 'codex',
  account_key: 'a'.repeat(64),
  account_hint: 'u***@example.com',
  plan: 'pro',
  windows: [window],
};

const withReading = (over: Record<string, unknown>) => ({ readings: [{ ...reading, ...over }] });
const withWindow = (over: Record<string, unknown>) =>
  withReading({ windows: [{ ...window, ...over }] });

describe('isProviderQuotaReport', () => {
  it('accepts the fixture the Rust Collector serializes', () => {
    const fixture = JSON.parse(
      readFileSync(
        new URL('../../../../fixtures/provider-quota.sample.json', import.meta.url),
        'utf8',
      ),
    ) as { report: unknown; response: ProviderQuotaResponse };
    expect(isProviderQuotaReport(fixture.report)).toBe(true);
    const { observed_at, ...stored } = fixture.response.accounts[0]!;
    expect(observed_at).toEqual(expect.any(Number));
    expect(isProviderQuotaReport({ readings: [stored] })).toBe(true);
  });

  it('accepts a reading, a reading with nothing optional reported, and a read-only report', () => {
    expect(isProviderQuotaReport({ readings: [reading] })).toBe(true);
    expect(
      isProviderQuotaReport({
        readings: [
          {
            ...reading,
            account_hint: null,
            plan: null,
            windows: [{ ...window, length_minutes: null, resets_at: null }],
          },
        ],
      }),
    ).toBe(true);
    expect(isProviderQuotaReport({ readings: [] })).toBe(true);
  });

  it.each([
    ['a raw email', withReading({ account_hint: 'user@example.com' })],
    ['a barely redacted email', withReading({ account_hint: 'use***@example.com' })],
    ['an email in a limit name', withWindow({ label: 'user@example.com' })],
    ['a raw account ID', withReading({ account_key: 'acct_1234' })],
    ['a field outside the contract', withReading({ email: 'user@example.com' })],
    ['a field outside the window contract', withWindow({ token: 'secret' })],
  ])('refuses %s', (_label, report) => {
    expect(isProviderQuotaReport(report)).toBe(false);
  });

  it.each([
    ['a missing report', null],
    ['an unknown provider', withReading({ provider: 'other' })],
    ['no windows', withReading({ windows: [] })],
    [
      'too many windows',
      withReading({ windows: Array.from({ length: 17 }, (_, i) => ({ ...window, key: `w${i}` })) }),
    ],
    ['two windows with one key', withReading({ windows: [window, window] })],
    ['one account twice', { readings: [reading, reading] }],
    [
      'too many readings',
      {
        readings: Array.from({ length: 9 }, (_, i) => ({
          ...reading,
          account_key: `${i}`.repeat(64),
        })),
      },
    ],
    ['a negative percentage', withWindow({ used_percent: -1 })],
    ['a percentage that is not a number', withWindow({ used_percent: Number.NaN })],
    ['a reset in milliseconds', withWindow({ resets_at: 1_798_322_338_000 })],
    ['a fractional length', withWindow({ length_minutes: 1.5 })],
  ])('refuses %s', (_label, report) => {
    expect(isProviderQuotaReport(report)).toBe(false);
  });
});
