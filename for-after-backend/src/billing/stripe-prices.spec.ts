import { accessState } from './billing-access.js';
import { PriceCatalog, priceProblem } from './stripe-prices.js';

const env = (over: Record<string, string> = {}) => (key: string) =>
  ({
    STRIPE_PRICE_PREMIUM_MONTHLY: '',
    STRIPE_PRICE_PREMIUM_ANNUAL: '',
    STRIPE_PRICE_COMPLETE_MONTHLY: 'price_cm',
    STRIPE_PRICE_COMPLETE_ANNUAL: 'price_ca',
    STRIPE_PRICE_MONTHLY: 'price_legacy_m',
    ...over,
  })[key];
const item = (id: string | null, quantity = 1) => ({ price: id ? { id } : null, quantity });

describe('PriceCatalog (Updated Plans Step 6)', () => {
  it('maps each configured tier/interval; unconfigured Premium is simply not offered', () => {
    const c = PriceCatalog.fromConfig(env({ STRIPE_PRICE_PREMIUM_MONTHLY: 'price_pm', STRIPE_PRICE_PREMIUM_ANNUAL: 'price_pa' }));
    expect(c.options).toEqual([
      { tier: 'PREMIUM', interval: 'monthly' },
      { tier: 'PREMIUM', interval: 'annual' },
      { tier: 'COMPLETE', interval: 'monthly' },
      { tier: 'COMPLETE', interval: 'annual' },
    ]);
    for (const [id, tier, interval] of [['price_pm', 'PREMIUM', 'monthly'], ['price_pa', 'PREMIUM', 'annual'], ['price_cm', 'COMPLETE', 'monthly'], ['price_ca', 'COMPLETE', 'annual']])
      expect(c.resolve([item(id)])).toEqual({ kind: 'mapped', tier, interval });
    const noPremium = PriceCatalog.fromConfig(env());
    expect(noPremium.priceFor('PREMIUM', 'monthly')).toBeUndefined();
    expect(noPremium.options.map((o) => o.tier)).toEqual(['COMPLETE', 'COMPLETE']);
  });

  it('a superseded price keeps its tier for existing subscriptions but is never sold', () => {
    const c = PriceCatalog.fromConfig(env({ STRIPE_PRICE_PREMIUM_MONTHLY: 'price_pm599', STRIPE_PRICE_PREMIUM_MONTHLY_PREVIOUS: ' price_pm659 , price_pm_older,' }));
    expect(c.priceFor('PREMIUM', 'monthly')).toBe('price_pm599');
    for (const id of ['price_pm599', 'price_pm659', 'price_pm_older']) expect(c.resolve([item(id)])).toEqual({ kind: 'mapped', tier: 'PREMIUM', interval: 'monthly' });
    expect(c.options.filter((o) => o.tier === 'PREMIUM')).toEqual([{ tier: 'PREMIUM', interval: 'monthly' }]);
    expect(() => PriceCatalog.fromConfig(env({ STRIPE_PRICE_PREMIUM_MONTHLY_PREVIOUS: 'price_cm' }))).toThrow(/same Stripe price/);
    // Previous alone sells nothing; a restored id left in its own _PREVIOUS fails start-up.
    expect(PriceCatalog.fromConfig(env({ STRIPE_PRICE_PREMIUM_MONTHLY_PREVIOUS: 'price_pm659' })).priceFor('PREMIUM', 'monthly')).toBeUndefined();
    expect(() => PriceCatalog.fromConfig(env({ STRIPE_PRICE_COMPLETE_MONTHLY_PREVIOUS: 'price_cm2199,price_cm' }))).toThrow(/same Stripe price/);
  });

  it('legacy settings stay interval-only (no tier) and are never sold', () => {
    const c = PriceCatalog.fromConfig(env());
    expect(c.resolve([item('price_legacy_m')])).toEqual({ kind: 'legacy', interval: 'monthly' });
    expect(c.options.some((o) => o.interval === 'monthly' && c.priceFor(o.tier, o.interval) === 'price_legacy_m')).toBe(false);
  });

  it('one price in two settings, or a malformed id, fails start-up', () => {
    expect(() => PriceCatalog.fromConfig(env({ STRIPE_PRICE_PREMIUM_MONTHLY: 'price_cm' }))).toThrow(/same Stripe price/);
    expect(() => PriceCatalog.fromConfig(env({ STRIPE_PRICE_MONTHLY: 'price_ca' }))).toThrow(/STRIPE_PRICE_MONTHLY and STRIPE_PRICE_COMPLETE_ANNUAL/);
    expect(() => PriceCatalog.fromConfig(env({ STRIPE_PRICE_COMPLETE_MONTHLY: 'prod_123' }))).toThrow(/price id/);
  });

  it('unknown, several items, no items and other quantities never resolve (no first-item guess)', () => {
    const c = PriceCatalog.fromConfig(env());
    expect(c.resolve([item('price_other')])).toMatchObject({ kind: 'unknown', reason: 'unknown_price' });
    expect(c.resolve([item('price_cm'), item('price_ca')])).toMatchObject({ kind: 'ambiguous', reason: 'several_items' });
    expect(c.resolve([item('price_cm'), item('price_other')])).toMatchObject({ kind: 'ambiguous' });
    expect(c.resolve([])).toMatchObject({ kind: 'ambiguous', reason: 'no_items' });
    expect(c.resolve([item('price_cm', 2)])).toMatchObject({ kind: 'ambiguous', reason: 'quantity' });
    expect(c.resolve([item(null)])).toMatchObject({ kind: 'unknown' });
  });

  it('Checkout price checks: this mode, active, AUD, not tax-exclusive, recurring, the intended interval, licensed, the approved amount', () => {
    const ok = { active: true, livemode: false, type: 'recurring', currency: 'aud', unit_amount: 599, recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } };
    expect(priceProblem(ok, 'PREMIUM', 'monthly', false)).toBeNull();
    expect(priceProblem(ok, 'PREMIUM', 'annual', false)).toBe('wrong_interval');
    expect(priceProblem({ ...ok, recurring: { ...ok.recurring, interval_count: 3 } }, 'PREMIUM', 'monthly', false)).toBe('wrong_interval');
    expect(priceProblem({ ...ok, active: false }, 'PREMIUM', 'monthly', false)).toBe('inactive');
    expect(priceProblem({ ...ok, type: 'one_time', recurring: null }, 'PREMIUM', 'monthly', false)).toBe('not_recurring');
    expect(priceProblem({ ...ok, recurring: { ...ok.recurring, usage_type: 'metered' } }, 'PREMIUM', 'monthly', false)).toBe('metered');
    expect(priceProblem({ ...ok, recurring: { interval: 'month', interval_count: 1 } }, 'PREMIUM', 'monthly', false)).toBe('metered');
    expect(priceProblem(ok, 'PREMIUM', 'monthly', true)).toBe('wrong_mode');
    // Task 17: final AUD totals only; inclusive or unset tax behaviour keeps the total, exclusive would add tax on top.
    expect(priceProblem({ ...ok, currency: 'usd' }, 'PREMIUM', 'monthly', false)).toBe('wrong_currency');
    expect(priceProblem({ ...ok, tax_behavior: 'exclusive' }, 'PREMIUM', 'monthly', false)).toBe('tax_exclusive');
    expect(priceProblem({ ...ok, tax_behavior: 'inclusive' }, 'PREMIUM', 'monthly', false)).toBeNull();
    expect(priceProblem({ ...ok, tax_behavior: 'unspecified' }, 'PREMIUM', 'monthly', false)).toBeNull();
    // Exactly the four approved totals, each only for its own tier and interval.
    for (const [tier, interval, cents, replaced] of [['PREMIUM', 'monthly', 599, 659], ['PREMIUM', 'annual', 5900, 6490], ['COMPLETE', 'monthly', 1999, 2199], ['COMPLETE', 'annual', 9900, 10890]] as const) {
      const p = { ...ok, unit_amount: cents, recurring: { ...ok.recurring, interval: interval === 'monthly' ? 'month' : 'year' } };
      expect(priceProblem(p, tier, interval, false)).toBeNull();
      expect(priceProblem({ ...p, unit_amount: cents + 1 }, tier, interval, false)).toBe('wrong_amount');
      expect(priceProblem({ ...p, unit_amount: null }, tier, interval, false)).toBe('wrong_amount');
      expect(priceProblem({ ...p, unit_amount: replaced }, tier, interval, false)).toBe('wrong_amount'); // the replaced Task 28 totals
    }
    expect(priceProblem({ ...ok, unit_amount: 1999 }, 'PREMIUM', 'monthly', false)).toBe('wrong_amount');
  });
});

describe('plan_unresolved access state', () => {
  const policy = { enabled: true, enforceFrom: new Date('2026-01-01T00:00:00Z') };
  const now = new Date('2026-11-17T00:00:00Z');
  const later = new Date('2026-12-17T00:00:00Z');
  const acct = (priceUnresolved: boolean, status = 'active') => ({ plan: 'unknown', tier: 'PREMIUM' as const, priceUnresolved, subscriptionStatus: status, cancelAtPeriodEnd: false, currentPeriodEnd: later });
  const at = (account: ReturnType<typeof acct>, trial: { startedAt: Date; endsAt: Date } | null = null, userCreatedAt = new Date('2026-06-01T00:00:00Z')) =>
    accessState({ userCreatedAt, trial, account }, policy, now);

  it('paid in Stripe but unresolved: no access (fail closed); an active trial still applies; grandfathered keep access', () => {
    expect(at(acct(false))).toMatchObject({ state: 'paid_active', hasAccess: true });
    expect(at(acct(true))).toMatchObject({ state: 'plan_unresolved', hasAccess: false });
    expect(at(acct(true, 'past_due'))).toMatchObject({ state: 'plan_unresolved', hasAccess: false });
    expect(at(acct(true, 'canceled'))).toMatchObject({ state: 'access_ended', hasAccess: false });
    expect(at(acct(true), { startedAt: now, endsAt: later })).toMatchObject({ state: 'trial_active', hasAccess: true });
    expect(at(acct(true), null, new Date('2025-01-01T00:00:00Z'))).toMatchObject({ state: 'plan_unresolved', hasAccess: true, enforced: false });
  });
});
