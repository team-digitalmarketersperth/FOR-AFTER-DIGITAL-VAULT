import { BillingNoticeKind } from '../generated/prisma/client.js';

const DAY = 24 * 60 * 60 * 1000;
/** The reminder goes out this long before the grace ends. */
export const REMINDER_BEFORE_MS = 2 * DAY;
/** Not within a day of the failure notice (a late failure notice already gives the end date). */
export const REMINDER_MIN_GAP_MS = DAY;
/** A grace-ended, cancellation or recovery notice found later than this after it became true is obsolete. */
export const LATE_LIMIT_MS = 3 * DAY;

/** What the rules read: the account's stored state (BillingService.sync keeps it equal to Stripe's). */
export type NoticeAccount = {
  subscriptionStatus: string | null;
  /** End of PAID coverage while a renewal is unpaid (S2-002), else the subscription period end. */
  currentPeriodEnd: Date | null;
  /** Set only while a paid subscription's renewal is unpaid (past_due, unpaid, or cancelled for non-payment). */
  graceEndsAt: Date | null;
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
  if (!a.graceEndsAt || !a.currentPeriodEnd) return [];
  const periodEnd = a.currentPeriodEnd;
  const rows: Omit<NoticeRow, 'createdAt'>[] = [
    { kind: BillingNoticeKind.PAYMENT_FAILED, periodEnd, dueAt: now },
    { kind: BillingNoticeKind.GRACE_REMINDER, periodEnd, dueAt: new Date(a.graceEndsAt.getTime() - REMINDER_BEFORE_MS) },
    { kind: BillingNoticeKind.GRACE_ENDED, periodEnd, dueAt: a.graceEndsAt },
  ];
  return rows;
}

/** A recovery notice is planned for a renewal whose failure notice was sent and which has since been paid. */
export const needsRecoveryNotice = (a: NoticeAccount, failedPeriodEnd: Date) => recovered(a, failedPeriodEnd);

/**
 * Checked again right before every send, against the state as it is now: anything no longer true, or no longer
 * useful (late processing), is suppressed with a safe reason, never sent.
 */
export function eligibility(row: NoticeRow, a: NoticeAccount, ctx: NoticeContext, now: Date): Verdict {
  const no = (reason: string): Verdict => ({ send: false, reason });
  if (now < row.dueAt) return no('not_due');
  const { periodEnd } = row;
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
