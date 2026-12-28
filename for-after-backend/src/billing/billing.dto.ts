import { Transform } from 'class-transformer';
import { Equals, IsBoolean, IsEnum, IsIn, IsISO8601, IsNotEmpty, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import { PageQueryDto } from '../admin/dto/admin.dto.js';
import { trim } from '../auth/dto/register.dto.js';
import { AfterDeathAuthority, AfterDeathDecision, AfterDeathEntryKind, PaidTier } from '../generated/prisma/client.js';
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

/** Task 24: one step on a verified death's case. AfterDeathCaseService checks which fields belong together. */
export class AfterDeathEntryDto {
  @IsEnum(AfterDeathEntryKind)
  kind: AfterDeathEntryKind;

  @IsOptional()
  @IsEnum(AfterDeathDecision)
  decision?: AfterDeathDecision;

  @IsOptional()
  @IsEnum(AfterDeathAuthority)
  authority?: AfterDeathAuthority;

  @IsOptional()
  @IsBoolean()
  identityVerified?: boolean;

  @IsOptional()
  @IsBoolean()
  authorityVerified?: boolean;

  @IsOptional()
  @IsBoolean()
  scopeVerified?: boolean;

  /** RENEWAL: the authorised person was told the date and the amount. */
  @IsOptional()
  @IsBoolean()
  billingInformationShared?: boolean;

  /** RENEWAL: the version of the cancellation review statement the reviewer confirmed (CANCELLATION_REVIEW_VERSION). */
  @IsOptional()
  @IsString()
  cancellationReviewVersion?: string;

  /** RENEWAL: the date the reviewer saw; an approval never covers another one. */
  @IsOptional()
  @IsISO8601({ strict: true })
  renewalDate?: string;

  /** STOP_DELIVERY: the one message. */
  @IsOptional()
  @IsUUID()
  messageId?: string;

  /** Staff only. Never logged. */
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  note: string;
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
