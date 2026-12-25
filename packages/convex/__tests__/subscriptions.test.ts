import { describe, it, expect } from 'vitest';
import { mapStripeStatusToInternal } from '../billing/subscriptions';

// ---------------------------------------------------------------------------
// Pure function tests — no Convex context needed
// ---------------------------------------------------------------------------

describe('mapStripeStatusToInternal', () => {
  it('maps active to active', () => {
    expect(mapStripeStatusToInternal('active')).toBe('active');
  });

  it('maps trialing to active', () => {
    expect(mapStripeStatusToInternal('trialing')).toBe('active');
  });

  it('maps past_due to grace', () => {
    expect(mapStripeStatusToInternal('past_due')).toBe('grace');
  });

  it('maps incomplete to suspended', () => {
    expect(mapStripeStatusToInternal('incomplete')).toBe('suspended');
  });

  it('maps unpaid to suspended', () => {
    expect(mapStripeStatusToInternal('unpaid')).toBe('suspended');
  });

  it('maps canceled to canceled', () => {
    expect(mapStripeStatusToInternal('canceled')).toBe('canceled');
  });

  it('maps incomplete_expired to canceled', () => {
    expect(mapStripeStatusToInternal('incomplete_expired')).toBe('canceled');
  });

  it('throws on unknown status', () => {
    expect(() => mapStripeStatusToInternal('unknown_status')).toThrow(
      'Unknown Stripe subscription status: unknown_status',
    );
  });

  it('throws on empty string', () => {
    expect(() => mapStripeStatusToInternal('')).toThrow('Unknown Stripe subscription status: ');
  });
});
