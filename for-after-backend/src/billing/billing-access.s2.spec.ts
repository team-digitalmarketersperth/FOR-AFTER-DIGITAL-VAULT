import { accessState } from './billing-access.js';

// Production Readiness Step 2, finding S2-002 (characterisation, passes today).
// On a renewal, Stripe moves the subscription's current period forward when the
// renewal invoice is created; if that payment then fails the status becomes
// past_due with currentPeriodEnd = the end of the NEW, unpaid period. The app
// grants access for every past_due second until that end, so a failed annual
// renewal keeps paid access for up to a year unless Stripe's own dunning settings
// cancel the subscription first (an external setting, not checked here).
// docs/billing.md §4 describes past_due access as "within their paid period".
const policy = { enabled: true, enforceFrom: new Date('2026-01-01T00:00:00Z') };
const now = new Date('2026-12-09T00:00:00Z');
const account = (periodEnd: Date, plan = 'annual') => ({
  plan,
  tier: 'PREMIUM' as const,
  priceUnresolved: false,
  subscriptionStatus: 'past_due',
  cancelAtPeriodEnd: false,
  currentPeriodEnd: periodEnd,
});

describe('S2-002 past_due access length (characterisation)', () => {
  it('a renewal that failed today (annual) keeps write access until the end of the unpaid year', () => {
    const unpaidYearEnds = new Date('2027-12-09T00:00:00Z');
    const a = accessState({ userCreatedAt: new Date('2026-06-01T00:00:00Z'), trial: null, account: account(unpaidYearEnds) }, policy, now);
    expect(a).toMatchObject({ state: 'payment_issue', hasAccess: true });
    // Still entitled 364 days later, with no payment ever made for that year.
    const later = accessState({ userCreatedAt: new Date('2026-06-01T00:00:00Z'), trial: null, account: account(unpaidYearEnds) }, policy, new Date('2027-12-08T00:00:00Z'));
    expect(later).toMatchObject({ state: 'payment_issue', hasAccess: true });
  });
});
