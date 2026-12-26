import { BillingNoticeKind } from '../generated/prisma/client.js';

const DAY = 24 * 60 * 60 * 1000;
/** The reminder goes out this long before the grace ends. */
export const REMINDER_BEFORE_MS = 2 * DAY;
/** Not within a day of the failure notice (a late failure notice already gives the end date). */
export const REMINDER_MIN_GAP_MS = DAY;
/** A grace-ended, cancellation or recovery notice found later than this after it became true is obsolete. */
export const LATE_LIMIT_MS = 3 * DAY;
/** Task 24: renewal reminders, this long before the renewal. Later than `until` before it, the notice is obsolete. */
export const RENEWAL_REMINDERS = [
  { kind: BillingNoticeKind.RENEWAL_REMINDER_3_DAYS, before: 3 * DAY, until: DAY },
  { kind: BillingNoticeKind.RENEWAL_REMINDER_1_DAY, before: DAY, until: 0 },
] as const;

/** Task 24: a planned price increase (BILLING_PRICE_INCREASE). It only announces: nothing here changes a Stripe price. */
export type PriceIncrease = { priceId: string; fromCents: number; toCents: number; from: Date };
export const PRICE_NOTICE_MS = 30 * DAY;

/** `<current price id>,<current cents>,<new cents>,<YYYY-MM-DD it applies from>`; null when unset. Throws when malformed. */
export function parsePriceIncrease(value: string | undefined): PriceIncrease | null {
  if (!value?.trim()) return null;
  const m = /^(price_\w+),(\d+),(\d+),(\d{4}-\d{2}-\d{2})$/.exec(value.trim());
  const from = new Date(`${m?.[4]}T00:00:00Z`);
  if (!m || Number.isNaN(from.getTime()) || Number(m[3]) <= Number(m[2])) {
    throw new Error('BILLING_PRICE_INCREASE must be <price id>,<current cents>,<higher new cents>,<YYYY-MM-DD>.');
  }
  return { priceId: m[1], fromCents: Number(m[2]), toCents: Number(m[3]), from };
}

/** Task 24: content stays readable this long after paid coverage ends. Nothing in the app removes content. */
export const RETENTION_MS = 90 * DAY;
export const RETENTION_NOTICES = [
  { kind: BillingNoticeKind.RETENTION_30_DAYS, before: 30 * DAY },
  { kind: BillingNoticeKind.RETENTION_7_DAYS, before: 7 * DAY },
] as const;

export type NoticeSettings = { priceIncrease: PriceIncrease | null; retention: boolean };
const OFF: NoticeSettings = { priceIncrease: null, retention: false };

/** What the rules read: the account's stored state (BillingService.sync keeps it equal to Stripe's). */
export type NoticeAccount = {
  subscriptionStatus: string | null;
  cancelAtPeriodEnd: boolean;
  /** End of PAID coverage while a renewal is unpaid (S2-002), else the subscription period end. */
  currentPeriodEnd: Date | null;
  /** Set only while a paid subscription's renewal is unpaid (past_due, unpaid, or cancelled for non-payment). */
  graceEndsAt: Date | null;
  /** The Stripe price it is billed at now. */
  stripePriceId?: string | null;
  /** Task 24: a renewal on hold after a verified death. Staff are reminded, so they can decide before it lapses. */
  onHold?: boolean;
};

export type NoticeRow = { kind: BillingNoticeKind; periodEnd: Date; dueAt: Date; createdAt: Date };

/** The other notices for the same account and renewal (periodEnd). */
export type NoticeContext = { failureSentAt: Date | null; cancellationSentAt: Date | null };

export type Verdict = { send: true } | { send: false; reason: string };

const same = (a: Date | null, b: Date) => !!a && a.getTime() === b.getTime();
/** The account is still in the unpaid renewal that started at periodEnd. */
const stillUnpaid = (a: NoticeAccount, periodEnd: Date) => !!a.graceEndsAt && same(a.currentPeriodEnd, periodEnd);
const recovered = (a: NoticeAccount, periodEnd: Date) =>
  !a.graceEndsAt && !!a.currentPeriodEnd && a.currentPeriodEnd > periodEnd && ['active', 'trialing'].includes(a.subscriptionStatus ?? '');

/**
 * The notices an account in renewal grace should have, all planned at once (unique per account, kind and renewal, so
 * planning again changes nothing). A first purchase that never paid has no paid coverage, so no graceEndsAt: nothing.
 * The cancellation notice is not planned here: BillingService.sync records it when the cancellation happens.
 */
export function planForGrace(a: NoticeAccount, now: Date): Omit<NoticeRow, 'createdAt'>[] {
  // Active with a grace: staff paused collection in Stripe (coverageFromInvoices). No payment failed.
  if (!a.graceEndsAt || !a.currentPeriodEnd || a.subscriptionStatus === 'active') return [];
  const periodEnd = a.currentPeriodEnd;
  const rows: Omit<NoticeRow, 'createdAt'>[] = [
    { kind: BillingNoticeKind.PAYMENT_FAILED, periodEnd, dueAt: now },
    { kind: BillingNoticeKind.GRACE_REMINDER, periodEnd, dueAt: new Date(a.graceEndsAt.getTime() - REMINDER_BEFORE_MS) },
    { kind: BillingNoticeKind.GRACE_ENDED, periodEnd, dueAt: a.graceEndsAt },
  ];
  return rows;
}

const remind = (a: NoticeAccount) => renews(a) || (!!a.onHold && a.subscriptionStatus === 'active' && !a.graceEndsAt);
const renews = (a: NoticeAccount) => a.subscriptionStatus === 'active' && !a.cancelAtPeriodEnd && !a.graceEndsAt;

/**
 * The renewal reminder due now, if any. Planned only once due, so a cancellation made (or undone) before then leaves no
 * suppressed row behind that would block it. A moved renewal date is a new periodEnd, so it gets its own reminders.
 */
export function planRenewal(a: NoticeAccount, now: Date): Omit<NoticeRow, 'createdAt'>[] {
  if (!remind(a) || !a.currentPeriodEnd) return [];
  const periodEnd = a.currentPeriodEnd;
  const left = periodEnd.getTime() - now.getTime();
  return RENEWAL_REMINDERS.filter((r) => left <= r.before && left > r.until).map((r) => ({
    kind: r.kind,
    periodEnd,
    dueAt: new Date(periodEnd.getTime() - r.before),
  }));
}

export function planPriceIncrease(a: NoticeAccount, p: PriceIncrease, now: Date): Omit<NoticeRow, 'createdAt'>[] {
  if (!renews(a) || a.stripePriceId !== p.priceId || p.from.getTime() - now.getTime() < PRICE_NOTICE_MS) return [];
  return [{ kind: BillingNoticeKind.PRICE_INCREASE, periodEnd: p.from, dueAt: now }];
}

/** The date a paid plan's content is proposed for removal; null while it has access, or never had a paid plan. */
const removalDate = (a: NoticeAccount, now: Date) => {
  const over = a.graceEndsAt ?? a.currentPeriodEnd;
  return a.currentPeriodEnd && over && over <= now && ['canceled', 'unpaid', 'past_due'].includes(a.subscriptionStatus ?? '')
    ? new Date(a.currentPeriodEnd.getTime() + RETENTION_MS)
    : null;
};

/** Planned only once due, so a new purchase before then leaves nothing behind. Found late, it is never sent. */
export function planRetention(a: NoticeAccount, now: Date): Omit<NoticeRow, 'createdAt'>[] {
  const periodEnd = removalDate(a, now);
  if (!periodEnd) return [];
  return RETENTION_NOTICES.map((r) => ({ kind: r.kind, periodEnd, dueAt: new Date(periodEnd.getTime() - r.before) })).filter(
    (r) => r.dueAt <= now && now.getTime() - r.dueAt.getTime() <= DAY,
  );
}

/** A recovery notice is planned for a renewal whose failure notice was sent and which has since been paid. */
export const needsRecoveryNotice = (a: NoticeAccount, failedPeriodEnd: Date) => recovered(a, failedPeriodEnd);

/**
 * Checked again right before every send, against the state as it is now: anything no longer true, or no longer
 * useful (late processing), is suppressed with a safe reason, never sent.
 */
export function eligibility(row: NoticeRow, a: NoticeAccount, ctx: NoticeContext, now: Date, settings: NoticeSettings = OFF): Verdict {
  const no = (reason: string): Verdict => ({ send: false, reason });
  if (now < row.dueAt) return no('not_due');
  const { periodEnd } = row;
  const reminder = RENEWAL_REMINDERS.find((r) => r.kind === row.kind);
  if (reminder) {
    if (!same(a.currentPeriodEnd, periodEnd)) return no('renewal_date_changed');
    if (!remind(a)) return no(a.cancelAtPeriodEnd || a.subscriptionStatus === 'canceled' ? 'cancelled' : 'no_longer_applies');
    return periodEnd.getTime() - now.getTime() > reminder.until ? { send: true } : no('too_late');
  }
  if (row.kind === BillingNoticeKind.PRICE_INCREASE) {
    const p = settings.priceIncrease;
    if (!p || !same(p.from, periodEnd)) return no('no_longer_applies');
    if (!renews(a)) return no('cancelled');
    if (a.stripePriceId !== p.priceId) return no('price_changed');
    // Less than the promised notice: not sent, and this account must not be moved to the new price.
    return periodEnd.getTime() - now.getTime() >= PRICE_NOTICE_MS ? { send: true } : no('too_late');
  }
  if (RETENTION_NOTICES.some((r) => r.kind === row.kind)) {
    if (!settings.retention) return no('no_longer_applies');
    if (!same(removalDate(a, now), periodEnd)) return no('has_access');
    return now.getTime() - row.dueAt.getTime() <= DAY ? { send: true } : no('too_late');
  }
  if (row.kind === BillingNoticeKind.PAYMENT_RECOVERED) {
    if (!recovered(a, periodEnd)) return no('not_recovered');
    if (!ctx.failureSentAt) return no('no_failure_notice');
    if (ctx.cancellationSentAt) return no('cancelled');
    if (now.getTime() - row.createdAt.getTime() > LATE_LIMIT_MS) return no('too_late');
    return { send: true };
  }
  if (!stillUnpaid(a, periodEnd)) return no(recovered(a, periodEnd) ? 'recovered' : 'no_longer_applies');
  const graceEndsAt = a.graceEndsAt!;
  const cancelled = a.subscriptionStatus === 'canceled';
  switch (row.kind) {
    case BillingNoticeKind.PAYMENT_FAILED:
      if (cancelled) return no('cancelled');
      if (now >= graceEndsAt) return no('grace_over');
      return { send: true };
    case BillingNoticeKind.GRACE_REMINDER:
      if (cancelled) return no('cancelled');
      if (now >= graceEndsAt) return no('grace_over');
      if (ctx.failureSentAt && now.getTime() - ctx.failureSentAt.getTime() < REMINDER_MIN_GAP_MS) return no('too_soon');
      return { send: true };
    case BillingNoticeKind.GRACE_ENDED:
      if (ctx.cancellationSentAt) return no('cancelled');
      if (now.getTime() - graceEndsAt.getTime() > LATE_LIMIT_MS) return no('too_late');
      return { send: true };
    case BillingNoticeKind.CANCELLED_NONPAYMENT:
      if (!cancelled) return no('no_longer_applies');
      if (now.getTime() - row.createdAt.getTime() > LATE_LIMIT_MS) return no('too_late');
      return { send: true };
    default:
      return no('unknown_kind');
  }
}
