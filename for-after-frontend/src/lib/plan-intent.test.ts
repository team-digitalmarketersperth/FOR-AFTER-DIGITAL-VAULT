import { beforeEach, describe, expect, it } from 'vitest';
import { parsePlanIntent, rememberPlanIntent, takePlanIntent } from './plan-intent';

describe('plan intent', () => {
  beforeEach(() => localStorage.clear());

  it('accepts only the allowlisted plan and interval values', () => {
    expect(parsePlanIntent(new URLSearchParams('plan=Premium&interval=annual'))).toEqual({ tier: 'PREMIUM', interval: 'annual' });
    expect(parsePlanIntent(new URLSearchParams('plan=complete'))).toEqual({ tier: 'COMPLETE', interval: 'monthly' });
    for (const q of ['plan=free', 'plan=premium&interval=weekly', 'plan=price_123', 'interval=annual', 'plan=premium&interval=https://evil.example'])
      expect(parsePlanIntent(new URLSearchParams(q))).toBeNull();
  });

  it('builds one fixed path, once, and forgets it', () => {
    rememberPlanIntent('?plan=complete&interval=annual&next=https://evil.example');
    expect(takePlanIntent()).toBe('/settings/plan/choose?plan=complete&interval=annual');
    expect(takePlanIntent()).toBeNull();
  });

  it('ignores invalid queries, tampered storage and stale choices', () => {
    rememberPlanIntent('?plan=gold');
    expect(takePlanIntent()).toBeNull();
    localStorage.setItem('for-after:plan-intent', JSON.stringify({ tier: '//evil.example', interval: 'monthly', at: Date.now() }));
    expect(takePlanIntent()).toBeNull();
    localStorage.setItem('for-after:plan-intent', '{not json');
    expect(takePlanIntent()).toBeNull();
    rememberPlanIntent('?plan=premium', 0);
    expect(takePlanIntent(8 * 86_400_000)).toBeNull();
  });
});
