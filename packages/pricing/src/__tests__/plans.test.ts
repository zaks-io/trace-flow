import { describe, expect, it } from 'vitest';
import { accountPlanPrice, planListPrice } from '../plans';

describe('account plan list prices', () => {
  it.each(['', 'claude_max', 'constructor', 'toString', '__proto__'])(
    'treats %j as an unrecognized plan',
    (plan) => {
      expect(accountPlanPrice(plan)).toBeNull();
      expect(planListPrice(plan)).toBeNull();
    },
  );
});
