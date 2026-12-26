import type Stripe from 'stripe';
import { accessState, paidCoverage } from './billing-access.js';
import { coverageFromInvoices, paidCoverageEnd, RENEWAL_GRACE_MS } from './billing.service.js';

// S2-002: a failed renewal. Stripe advances current_period_end when it bills a renewal, paid or not, so sync stores the
// end of PAID coverage (from paid invoices) and the approved grace end (coverage + 7 days); see BillingService.sync.
const policy = { enabled: true, enforceFrom: new Date('2026-01-01T00:00:00Z') };
const covered = new Date('2026-12-09T00:00:00Z');
const graceEndsAt = new Date(covered.getTime() + RENEWAL_GRACE_MS);
const at = (now: Date, subscriptionStatus = 'past_due', grace: Date | null = graceEndsAt) =>
  accessState(
    {
      userCreatedAt: new Date('2026-06-01T00:00:00Z'),
      trial: null,
      account: { plan: 'annual', tier: 'PREMIUM', priceUnresolved: false, subscriptionStatus, cancelAtPeriodEnd: false, currentPeriodEnd: covered, graceEndsAt: grace },
    },
    policy,
    now,
  );

describe('S2-002 renewal grace (controlled time)', () => {
  it('full access for exactly seven days from the end of paid coverage, then read/download/delete only', () => {
    expect(graceEndsAt.toISOString()).toBe('2026-12-16T00:00:00.000Z');
    expect(at(new Date(covered.getTime() + 1))).toMatchObject({ state: 'payment_issue', hasAccess: true });
    expect(at(new Date(graceEndsAt.getTime() - 1))).toMatchObject({ state: 'payment_issue', hasAccess: true });
    expect(at(graceEndsAt)).toMatchObject({ state: 'access_ended', hasAccess: false });
  });

  it('applies to unpaid and dunning-cancelled subscriptions; never without a stored grace (requested cancel, never paid)', () => {
    const mid = new Date('2026-12-12T00:00:00Z');
    expect(at(mid, 'unpaid').state).toBe('payment_issue');
    expect(at(mid, 'canceled').state).toBe('payment_issue');
    expect(at(mid, 'canceled', null).state).toBe('access_ended');
    expect(at(mid, 'incomplete_expired').state).toBe('access_ended');
    expect(at(mid, 'past_due', null).state).toBe('access_ended');
  });
});

describe('S2-002 paid coverage from invoices', () => {
  const line = (end: number, proration = false) => ({ parent: { type: 'subscription_item_details', subscription_item_details: { proration } }, period: { end } });
  const inv = (status: string, ...lines: object[]) => ({ status, lines: { data: lines } }) as unknown as Stripe.Invoice;

  it('the newest paid non-proration subscription line; prorations, one-off items and unpaid invoices never count', () => {
    const oneOff = { parent: { type: 'invoice_item_details', invoice_item_details: {} }, period: { end: 9_000 } };
    expect(paidCoverageEnd([inv('open', line(5_000)), inv('paid', line(4_000, true), oneOff), inv('paid', line(3_000))])).toEqual(new Date(3_000_000));
    expect(paidCoverageEnd([inv('paid', line(2_000), line(2_500))])).toEqual(new Date(2_500_000));
    expect(paidCoverageEnd([])).toBeNull();
    expect(paidCoverageEnd([inv('paid', line(1_000, true))])).toBeNull();
  });

  it('only failed renewals and dunning cancellations read invoices', () => {
    const sub = (status: string, reason: string | null = null) => ({ status, cancellation_details: { reason } }) as unknown as Stripe.Subscription;
    expect(['past_due', 'unpaid'].map((s) => coverageFromInvoices(sub(s)))).toEqual([true, true]);
    expect(coverageFromInvoices(sub('canceled', 'payment_failed'))).toBe(true);
    expect(coverageFromInvoices(sub('canceled', 'cancellation_requested'))).toBe(false);
    expect(['active', 'trialing', 'incomplete', 'incomplete_expired'].map((s) => coverageFromInvoices(sub(s)))).toEqual([false, false, false, false]);
  });
});

describe('Task 24: when scheduled messages stop (paidCoverage)', () => {
  const end = covered;
  const cover = (over: object | null, now = new Date(end.getTime() + 1), p = policy) =>
    paidCoverage(
      {
        userCreatedAt: new Date('2026-06-01T00:00:00Z'),
        trial: null,
        account: over && { plan: 'monthly', subscriptionStatus: 'active', cancelAtPeriodEnd: false, currentPeriodEnd: end, graceEndsAt: null, ...over },
      },
      p,
      now,
    );

  it('a cancelled plan covers up to the exact end of the paid period, not one instant more', () => {
    const cancelled = { cancelAtPeriodEnd: true };
    expect(cover(cancelled, new Date(end.getTime() - 1))).toBe('covered');
    expect(cover(cancelled, end)).toBe('ended');
    expect(cover({ subscriptionStatus: 'canceled' })).toBe('ended');
  });

  it('renewal grace still covers; its end does not', () => {
    const unpaid = { subscriptionStatus: 'past_due', graceEndsAt };
    expect(cover(unpaid)).toBe('covered');
    expect(cover(unpaid, graceEndsAt)).toBe('ended');
  });

  it('a renewal, first payment or price Stripe has not settled yet waits, never ends', () => {
    expect(cover({})).toBe('unsettled');
    expect(cover({ subscriptionStatus: 'incomplete' })).toBe('unsettled');
    expect(cover({ priceUnresolved: true }, new Date(end.getTime() - 1))).toBe('unsettled');
  });

  it('an ended trial, or no trial or plan at all, covers nothing; a running trial does', () => {
    expect(cover(null)).toBe('ended');
    expect(cover({ subscriptionStatus: 'incomplete_expired' })).toBe('ended');
    const trial = { startedAt: new Date('2026-06-01T00:00:00Z'), endsAt: new Date('2026-06-15T00:00:00Z') };
    const during = (now: Date) => paidCoverage({ userCreatedAt: new Date('2026-06-01T00:00:00Z'), trial, account: null }, policy, now);
    expect(during(new Date(trial.endsAt.getTime() - 1))).toBe('covered');
    expect(during(trial.endsAt)).toBe('ended');
  });

  it('collection paused in Stripe: covered to the end of what was paid, then ended (not waiting for ever)', () => {
    expect(coverageFromInvoices({ status: 'active', cancellation_details: null, pause_collection: { behavior: 'keep_as_draft' } } as never)).toBe(true);
    expect(cover({ graceEndsAt }, new Date(end.getTime() - 1))).toBe('covered');
    expect(cover({ graceEndsAt })).toBe('ended');
  });

  it('enforcement off: not this rule', () => {
    expect(cover({ subscriptionStatus: 'canceled' }, undefined, { enabled: false, enforceFrom: null as never })).toBe('covered');
  });
});
