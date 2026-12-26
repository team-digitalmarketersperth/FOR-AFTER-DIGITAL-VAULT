import { BillingNoticeKind as K } from '../generated/prisma/client.js';
import {
  eligibility,
  parsePriceIncrease,
  planForGrace,
  planPriceIncrease,
  planRenewal,
  planRetention,
  type NoticeAccount,
  type NoticeRow,
} from './billing-notice-rules.js';

const DAY = 86_400_000;
const at = (d: number) => new Date(Date.UTC(2027, 0, 1) + d * DAY);
// A renewal due at day 0 failed: paid coverage ended at day 0, grace until day 7.
const P = at(0);
const inGrace = (status = 'past_due'): NoticeAccount => ({ subscriptionStatus: status, cancelAtPeriodEnd: false, currentPeriodEnd: P, graceEndsAt: at(7) });
const paidAgain: NoticeAccount = { subscriptionStatus: 'active', cancelAtPeriodEnd: false, currentPeriodEnd: at(30), graceEndsAt: null };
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
    const annual = { subscriptionStatus: 'past_due', cancelAtPeriodEnd: false, currentPeriodEnd: at(365), graceEndsAt: at(372) };
    expect(planForGrace(annual, at(365)).map((r) => r.dueAt)).toEqual([at(365), at(370), at(372)]);
  });

  it('a repeated failure of the same invoice plans the same rows (same renewal key), so nothing new is created', () => {
    expect(planForGrace(inGrace(), at(3)).map((r) => [r.kind, r.periodEnd])).toEqual(
      planForGrace(inGrace(), at(0)).map((r) => [r.kind, r.periodEnd]),
    );
  });

  it('a first purchase that never paid has no paid coverage, so no grace and no renewal notices', () => {
    expect(planForGrace({ subscriptionStatus: 'incomplete', cancelAtPeriodEnd: false, currentPeriodEnd: at(30), graceEndsAt: null }, at(0))).toEqual([]);
    expect(planForGrace({ subscriptionStatus: 'past_due', cancelAtPeriodEnd: false, currentPeriodEnd: null, graceEndsAt: null }, at(0))).toEqual([]);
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
    const later = { subscriptionStatus: 'past_due', cancelAtPeriodEnd: false, currentPeriodEnd: at(30), graceEndsAt: at(37) };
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

describe('renewal reminders (Task 24): 3 days and 1 day before', () => {
  const active = (over: Partial<NoticeAccount> = {}): NoticeAccount => ({ subscriptionStatus: 'active', cancelAtPeriodEnd: false, currentPeriodEnd: P, graceEndsAt: null, ...over });
  const kinds = (a: NoticeAccount, d: number) => planRenewal(a, at(d)).map((r) => r.kind);

  it('after a verified death a renewal on hold is still announced (to staff), a plan the customer cancelled is not', () => {
    const held = { ...active(), cancelAtPeriodEnd: true };
    expect(planRenewal(held, at(-3))).toEqual([]);
    expect(planRenewal({ ...held, onHold: true }, at(-3))).toEqual([{ kind: K.RENEWAL_REMINDER_3_DAYS, periodEnd: P, dueAt: at(-3) }]);
    expect(planRenewal({ ...held, onHold: true, subscriptionStatus: 'past_due' }, at(-3))).toEqual([]);
  });

  it('each is planned only in its own window; a scheduler that was down never sends both at once', () => {
    expect(kinds(active(), -3.01)).toEqual([]);
    expect(planRenewal(active(), at(-3))).toEqual([{ kind: K.RENEWAL_REMINDER_3_DAYS, periodEnd: P, dueAt: at(-3) }]);
    expect(kinds(active(), -1.01)).toEqual([K.RENEWAL_REMINDER_3_DAYS]);
    expect(kinds(active(), -1)).toEqual([K.RENEWAL_REMINDER_1_DAY]);
    expect(kinds(active(), 0)).toEqual([]);
  });

  it('nothing that will not renew is reminded: cancelled, unpaid, ended, no date', () => {
    expect(kinds(active({ cancelAtPeriodEnd: true }), -2)).toEqual([]);
    expect(kinds(active({ subscriptionStatus: 'canceled' }), -2)).toEqual([]);
    expect(kinds(active({ subscriptionStatus: 'past_due', graceEndsAt: at(7) }), -2)).toEqual([]);
    expect(kinds(active({ currentPeriodEnd: null }), -2)).toEqual([]);
  });

  it('checked again at send time: cancelled, moved or late is suppressed', () => {
    const r = row(K.RENEWAL_REMINDER_3_DAYS, at(-3));
    expect(eligibility(r, active(), none, at(-2.9))).toEqual({ send: true });
    expect(eligibility(r, active({ cancelAtPeriodEnd: true }), none, at(-2.9))).toEqual({ send: false, reason: 'cancelled' });
    expect(eligibility(r, active({ currentPeriodEnd: at(30) }), none, at(-2.9))).toEqual({ send: false, reason: 'renewal_date_changed' });
    expect(eligibility(r, active(), none, at(-1))).toEqual({ send: false, reason: 'too_late' });
    expect(eligibility(row(K.RENEWAL_REMINDER_1_DAY, at(-1)), active(), none, at(0))).toEqual({ send: false, reason: 'too_late' });
  });
});

it('collection paused by staff on an active plan (coverageFromInvoices) is not a failed payment', () => {
  expect(planForGrace(inGrace('active'), at(1))).toEqual([]);
});

describe('price increase notice (Task 24): at least 30 days ahead, only to those still on the old price', () => {
  const increase = parsePriceIncrease('price_old,599,659,2027-03-01')!;
  const on = { priceIncrease: increase, retention: false };
  const before = (d: number) => new Date(increase.from.getTime() - d * DAY);
  const a = (over: Partial<NoticeAccount> = {}): NoticeAccount => ({ ...paidAgain, stripePriceId: 'price_old', ...over });

  it('reads the setting, and refuses a malformed one', () => {
    expect(increase).toEqual({ priceId: 'price_old', fromCents: 599, toCents: 659, from: new Date('2027-03-01T00:00:00Z') });
    expect(parsePriceIncrease(' ')).toBeNull();
    for (const bad of ['price_old,599', 'price_old,659,599,2027-03-01', 'price_old,599,659,2027-13-01']) expect(() => parsePriceIncrease(bad), bad).toThrow();
  });

  it('is planned and sent at exactly 30 days, never later', () => {
    const [r] = planPriceIncrease(a(), increase, before(30));
    expect(r).toEqual({ kind: K.PRICE_INCREASE, periodEnd: increase.from, dueAt: before(30) });
    const row = { ...r, createdAt: r.dueAt };
    expect(eligibility(row, a(), none, before(30), on)).toEqual({ send: true });
    expect(planPriceIncrease(a(), increase, before(29.99))).toEqual([]);
    expect(eligibility(row, a(), none, before(29.99), on)).toEqual({ send: false, reason: 'too_late' });
  });

  it('not for another price, a cancelled plan, or a withdrawn or moved increase', () => {
    expect(planPriceIncrease(a({ stripePriceId: 'price_new' }), increase, before(40))).toEqual([]);
    expect(planPriceIncrease(a({ cancelAtPeriodEnd: true }), increase, before(40))).toEqual([]);
    const row = { kind: K.PRICE_INCREASE, periodEnd: increase.from, dueAt: before(40), createdAt: before(40) };
    expect(eligibility(row, a({ cancelAtPeriodEnd: true }), none, before(39), on)).toEqual({ send: false, reason: 'cancelled' });
    expect(eligibility(row, a({ stripePriceId: 'price_new' }), none, before(39), on)).toEqual({ send: false, reason: 'price_changed' });
    expect(eligibility(row, a(), none, before(39))).toEqual({ send: false, reason: 'no_longer_applies' });
  });
});

describe('retention notices (Task 24): 30 and 7 days before day 90 after paid coverage', () => {
  const on = { priceIncrease: null, retention: true };
  const ended: NoticeAccount = { subscriptionStatus: 'canceled', cancelAtPeriodEnd: false, currentPeriodEnd: P, graceEndsAt: null };

  it('each is planned only when due; a late start sends nothing', () => {
    expect(planRetention(ended, at(59))).toEqual([]);
    expect(planRetention(ended, at(60))).toEqual([{ kind: K.RETENTION_30_DAYS, periodEnd: at(90), dueAt: at(60) }]);
    expect(planRetention(ended, at(62))).toEqual([]);
    expect(planRetention(ended, at(83.5))).toEqual([{ kind: K.RETENTION_7_DAYS, periodEnd: at(90), dueAt: at(83) }]);
  });

  it('never without a paid plan that ended, and withdrawn after a new purchase or when switched off', () => {
    expect(planRetention({ ...ended, subscriptionStatus: 'active' }, at(60))).toEqual([]);
    expect(planRetention({ ...ended, currentPeriodEnd: null }, at(60))).toEqual([]);
    const row = { kind: K.RETENTION_30_DAYS, periodEnd: at(90), dueAt: at(60), createdAt: at(60) };
    expect(eligibility(row, ended, none, at(60.1), on)).toEqual({ send: true });
    expect(eligibility(row, paidAgain, none, at(60.1), on)).toEqual({ send: false, reason: 'has_access' });
    expect(eligibility(row, ended, none, at(60.1))).toEqual({ send: false, reason: 'no_longer_applies' });
  });
});
