import { BillingNoticeKind as K } from '../generated/prisma/client.js';
import { eligibility, planForGrace, type NoticeAccount, type NoticeRow } from './billing-notice-rules.js';

const DAY = 86_400_000;
const at = (d: number) => new Date(Date.UTC(2027, 0, 1) + d * DAY);
// A renewal due at day 0 failed: paid coverage ended at day 0, grace until day 7.
const P = at(0);
const inGrace = (status = 'past_due'): NoticeAccount => ({ subscriptionStatus: status, currentPeriodEnd: P, graceEndsAt: at(7) });
const paidAgain: NoticeAccount = { subscriptionStatus: 'active', currentPeriodEnd: at(30), graceEndsAt: null };
const none = { failureSentAt: null, cancellationSentAt: null };
const row = (kind: K, dueAt: Date, createdAt = dueAt): NoticeRow => ({ kind, periodEnd: P, dueAt, createdAt });

describe('billing notice planning', () => {
  it('a failed renewal (monthly or annual alike) plans failure, reminder 2 days before grace ends, and grace end', () => {
    expect(planForGrace(inGrace(), at(0.1))).toEqual([
      { kind: K.PAYMENT_FAILED, periodEnd: P, dueAt: at(0.1) },
      { kind: K.GRACE_REMINDER, periodEnd: P, dueAt: at(5) },
      { kind: K.GRACE_ENDED, periodEnd: P, dueAt: at(7) },
    ]);
    // Annual: same rules, a year-long period changes nothing but the dates.
    const annual = { subscriptionStatus: 'past_due', currentPeriodEnd: at(365), graceEndsAt: at(372) };
    expect(planForGrace(annual, at(365)).map((r) => r.dueAt)).toEqual([at(365), at(370), at(372)]);
  });

  it('a repeated failure of the same invoice plans the same rows (same renewal key), so nothing new is created', () => {
    expect(planForGrace(inGrace(), at(3)).map((r) => [r.kind, r.periodEnd])).toEqual(
      planForGrace(inGrace(), at(0)).map((r) => [r.kind, r.periodEnd]),
    );
  });

  it('a first purchase that never paid has no paid coverage, so no grace and no renewal notices', () => {
    expect(planForGrace({ subscriptionStatus: 'incomplete', currentPeriodEnd: at(30), graceEndsAt: null }, at(0))).toEqual([]);
    expect(planForGrace({ subscriptionStatus: 'past_due', currentPeriodEnd: null, graceEndsAt: null }, at(0))).toEqual([]);
  });

  it('state alone never plans a cancellation notice (sync records it when the cancellation happens)', () => {
    expect(planForGrace(inGrace('canceled'), at(6)).map((r) => r.kind)).not.toContain(K.CANCELLED_NONPAYMENT);
  });
});

describe('billing notice eligibility (checked again at send time)', () => {
  it('failure notice: sent during grace; suppressed after recovery, cancellation or once grace is over', () => {
    const r = row(K.PAYMENT_FAILED, at(0.1));
    expect(eligibility(r, inGrace(), none, at(0.2))).toEqual({ send: true });
    expect(eligibility(r, paidAgain, none, at(1))).toEqual({ send: false, reason: 'recovered' });
    expect(eligibility(r, inGrace('canceled'), none, at(1))).toEqual({ send: false, reason: 'cancelled' });
    expect(eligibility(r, inGrace(), none, at(7))).toEqual({ send: false, reason: 'grace_over' });
  });

  it('a newer failed renewal makes an older one\'s notices obsolete', () => {
    const later = { subscriptionStatus: 'past_due', currentPeriodEnd: at(30), graceEndsAt: at(37) };
    expect(eligibility(row(K.GRACE_REMINDER, at(5)), later, none, at(31))).toEqual({ send: false, reason: 'no_longer_applies' });
  });

  it('reminder: not before it is due, not within a day of a late failure notice, never after grace or recovery', () => {
    const r = row(K.GRACE_REMINDER, at(5), at(0));
    expect(eligibility(r, inGrace(), none, at(4.9))).toEqual({ send: false, reason: 'not_due' });
    expect(eligibility(r, inGrace(), { ...none, failureSentAt: at(0.1) }, at(5.1))).toEqual({ send: true });
    expect(eligibility(r, inGrace(), { ...none, failureSentAt: at(4.8) }, at(5.1))).toEqual({ send: false, reason: 'too_soon' });
    expect(eligibility(r, inGrace(), none, at(7.2))).toEqual({ send: false, reason: 'grace_over' });
    expect(eligibility(r, paidAgain, none, at(5.1))).toEqual({ send: false, reason: 'recovered' });
  });

  it('grace ended: at grace end while still unpaid; not if the cancellation was already sent; not days late', () => {
    const r = row(K.GRACE_ENDED, at(7), at(0));
    expect(eligibility(r, inGrace(), none, at(7.01))).toEqual({ send: true });
    expect(eligibility(r, inGrace('unpaid'), none, at(7.01))).toEqual({ send: true });
    expect(eligibility(r, inGrace('canceled'), { ...none, cancellationSentAt: at(6) }, at(7.01))).toEqual({ send: false, reason: 'cancelled' });
    expect(eligibility(r, inGrace(), none, at(11))).toEqual({ send: false, reason: 'too_late' });
    expect(eligibility(r, paidAgain, none, at(7.01))).toEqual({ send: false, reason: 'recovered' });
  });

  it('cancellation: only while cancelled for non-payment and not days late', () => {
    const r = row(K.CANCELLED_NONPAYMENT, at(6));
    expect(eligibility(r, inGrace('canceled'), none, at(6.1))).toEqual({ send: true });
    expect(eligibility(r, inGrace('canceled'), none, at(10))).toEqual({ send: false, reason: 'too_late' });
  });

  it('recovery: only after a sent failure notice, never after the cancellation, never days late', () => {
    const r = row(K.PAYMENT_RECOVERED, at(3));
    expect(eligibility(r, paidAgain, { ...none, failureSentAt: at(0.1) }, at(3.1))).toEqual({ send: true });
    expect(eligibility(r, paidAgain, none, at(3.1))).toEqual({ send: false, reason: 'no_failure_notice' });
    expect(eligibility(r, paidAgain, { failureSentAt: at(0.1), cancellationSentAt: at(2) }, at(3.1))).toEqual({ send: false, reason: 'cancelled' });
    expect(eligibility(r, inGrace(), { ...none, failureSentAt: at(0.1) }, at(3.1))).toEqual({ send: false, reason: 'not_recovered' });
    expect(eligibility(r, paidAgain, { ...none, failureSentAt: at(0.1) }, at(7))).toEqual({ send: false, reason: 'too_late' });
  });
});
