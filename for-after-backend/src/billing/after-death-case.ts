import type { Prisma } from '../generated/prisma/client.js';

/**
 * The statement a super admin confirms before approving a renewal: they reviewed cancellation requests, also ones made in
 * Stripe during the hold, which can look the same there as this app's own hold. The frontend holds the words
 * (after-death-case.tsx); change both when they change.
 */
export const CANCELLATION_REVIEW_VERSION = '2026-12-28';

export const renewalStatusSelect = {
  confirmedAt: true,
  heldSubscriptionIds: true,
  renewalApprovedFor: true,
  renewalCancelledAt: true,
} satisfies Prisma.AfterDeathCancellationSelect;

/**
 * Where the renewal stands after a verified death: CANCELLED (a person with authority ended it), ENDING (it will not renew
 * and nothing is waiting), APPROVED (this one renewal may go ahead), ON_HOLD (waiting for staff), SETTING_UP (Stripe has
 * not been told yet).
 */
export type RenewalStatus = 'CANCELLED' | 'ENDING' | 'APPROVED' | 'ON_HOLD' | 'SETTING_UP';
export const renewalStatus = (r: Prisma.AfterDeathCancellationGetPayload<{ select: typeof renewalStatusSelect }>, periodEnd: Date | null): RenewalStatus => {
  if (r.renewalCancelledAt) return 'CANCELLED';
  if (r.confirmedAt) return 'ENDING';
  if (r.renewalApprovedFor && periodEnd && r.renewalApprovedFor.getTime() === periodEnd.getTime()) return 'APPROVED';
  return r.heldSubscriptionIds.length ? 'ON_HOLD' : 'SETTING_UP';
};
