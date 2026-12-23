import { Equals, IsIn, IsISO8601, IsOptional, IsUUID, Matches } from 'class-validator';
import { PageQueryDto } from '../admin/dto/admin.dto.js';
import { PaidTier } from '../generated/prisma/client.js';
import { ADMIN_BILLING_FILTERS, AFTER_DEATH_POLICY_VERSION, type AdminBillingFilter } from './billing-access.js';

/**
 * Updated Plans Step 6: a tier and an interval only; the server picks the price. Never a price id, amount, currency or
 * metadata from the client (any other field is refused by the global whitelist).
 */
export class CheckoutDto {
  @IsIn([PaidTier.PREMIUM, PaidTier.COMPLETE], { message: 'tier must be one of: PREMIUM, COMPLETE' })
  tier: PaidTier;

  @IsIn(['monthly', 'annual'], { message: 'interval must be one of: monthly, annual' })
  interval: 'monthly' | 'annual';

  /** The version of the after-death notice the Customer ticked. A page showing an older notice is refused. */
  @Equals(AFTER_DEATH_POLICY_VERSION, {
    message: 'Please read and accept the after-death cancellation and scheduled messages notice. If you already have, refresh this page.',
  })
  afterDeathPolicyVersion: string;
}

export class BillingAdminQueryDto extends PageQueryDto {
  @IsOptional()
  @IsIn(ADMIN_BILLING_FILTERS, { message: `state must be one of: ${ADMIN_BILLING_FILTERS.join(', ')}` })
  state?: AdminBillingFilter;

  @IsOptional()
  @IsIn(['monthly', 'annual', 'unknown'], { message: 'plan must be one of: monthly, annual, unknown' })
  plan?: 'monthly' | 'annual' | 'unknown';

  /** Exact account (User) id. */
  @IsOptional()
  @IsUUID()
  accountId?: string;

  /** Exact Stripe subscription id (sub_…). */
  @IsOptional()
  @Matches(/^sub_[A-Za-z0-9]{1,100}$/, { message: 'subscriptionReference is invalid' })
  subscriptionReference?: string;

  /** S2-001: only accounts holding more than one live subscription. sync_failing: reconciliation reads failing. */
  @IsOptional()
  @IsIn(['multiple_subscriptions', 'sync_failing'], { message: 'alert must be: multiple_subscriptions or sync_failing' })
  alert?: 'multiple_subscriptions' | 'sync_failing';

  /** Account-created range; at most 366 days. */
  @IsOptional()
  @IsISO8601({ strict: true })
  from?: string;

  @IsOptional()
  @IsISO8601({ strict: true })
  to?: string;
}
