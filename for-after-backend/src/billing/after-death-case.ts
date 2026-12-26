import type { Prisma } from '../generated/prisma/client.js';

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
