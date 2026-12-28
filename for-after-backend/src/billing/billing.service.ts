import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type Stripe from 'stripe';
import { paginate, writeAuditLog, type AuditActor } from '../audit/audit-log.service.js';
import { AuditActorType, AuditEventType, BillingNoticeKind, CheckoutAttemptStatus, type PaidTier, Prisma, UserRole, UserStatus } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  ACCESS_STATES,
  accessState,
  accessStateSql,
  accessStateWhere,
  answeredQuestions,
  billingListedWhere,
  billingPolicy,
  billingAccessPolicy,
  creationCaps,
  recipientLimit,
  salesAllowlist,
  featureAccess,
  allowedMediaKinds,
  entitledPaidTier,
  PLAN_DEFINITIONS,
  PLAN_IN_EFFECT,
  type PlanDefinition,
  planTier,
  subscriptionEnd,
  subscriptionRank,
  trialEnd,
  type AccessState,
  type BillingPolicy,
} from './billing-access.js';
import type { BillingAdminQueryDto } from './billing.dto.js';
import { renewalStatus, renewalStatusSelect } from './after-death-case.js';
import { StripeGateway } from './stripe-gateway.js';
import { PriceCatalog, priceProblem, type SubscriptionPrice } from './stripe-prices.js';
import { MAX_TRUSTED_CONTACTS } from '../trusted-contacts/trusted-contacts.service.js';

export const PLANS = ['monthly', 'annual'] as const;
export type Plan = (typeof PLANS)[number];

export const NOT_AVAILABLE = 'Plans and free trials aren’t available yet.';
const isUniqueViolation = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
const stripeId = (v: unknown) => (typeof v === 'string' ? v : v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string' ? (v as { id: string }).id : null);
/** S2-002: approved renewal grace: seven consecutive days of full access from the end of paid coverage. */
export const RENEWAL_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * S2-002: a subscription whose access depends on what was actually paid, not on current_period_end (Stripe advances it
 * when it bills a renewal, paid or not): a renewal being retried or left unpaid, or a subscription Stripe cancelled
 * because retries ran out. A requested cancellation and a first purchase never paid (incomplete) are not.
 */
export const coverageFromInvoices = (sub: Pick<Stripe.Subscription, 'status' | 'cancellation_details'> & Partial<Pick<Stripe.Subscription, 'pause_collection'>>) =>
  // Task 24: with collection paused, periods advance without being paid.
  !!sub.pause_collection ||
  sub.status === 'past_due' || sub.status === 'unpaid' || (sub.status === 'canceled' && sub.cancellation_details?.reason === 'payment_failed');

/**
 * S2-002: the end of the service period that paid invoices cover: the newest paid invoice with a non-proration
 * subscription line (a full renewal or first period). Prorations, credits and one-off items never count as a paid
 * period. Invoices newest first, as Stripe lists them. null = nothing paid.
 */
export function paidCoverageEnd(invoices: readonly Pick<Stripe.Invoice, 'status' | 'lines'>[]): Date | null {
  for (const invoice of invoices) {
    if (invoice.status !== 'paid') continue;
    const ends = (invoice.lines?.data ?? [])
      .filter((l) => l.parent?.type === 'subscription_item_details' && l.parent.subscription_item_details?.proration === false)
      .map((l) => l.period?.end)
      .filter((n): n is number => typeof n === 'number');
    if (ends.length) return new Date(Math.max(...ends) * 1000);
  }
  return null;
}
type BillingAccount = Prisma.BillingAccountGetPayload<object>;
type CheckoutAttempt = Prisma.CheckoutAttemptGetPayload<object>;

const ALREADY_SUBSCRIBED = 'You already have a subscription. Manage it from your plan page.';
// The refusal-time sync failed: the plan page may not show the subscription (or Manage billing) yet. No control promised.
export const SUBSCRIPTION_CONFIRMING =
  'You already have a subscription. It can take a few minutes to appear on your plan page; if it doesn’t, contact support.';
export const PAYMENT_CONFIRMING = 'Your payment is being confirmed. Your plan page will update shortly.';
const CHECKOUT_UNAVAILABLE = 'Checkout isn’t available right now. Please try again.';
export const PORTAL_UNAVAILABLE = 'Billing management isn’t available right now. Your subscription hasn’t changed. Please try again later or contact support.';
export const CHECKOUT_BUSY = 'Checkout is already being prepared. Please try again in a moment.';
const ACTIVE_ATTEMPT = [CheckoutAttemptStatus.PENDING, CheckoutAttemptStatus.OPEN];
// Stripe accepts 30 minutes to 24 hours. Short keeps the payable window of an abandoned tab small.
const CHECKOUT_TTL_MS = 60 * 60 * 1000;
// A PENDING attempt this young may still be inside its own create call (Stripe timeout 20 s, one retry).
const IN_FLIGHT_MS = 60 * 1000;
// An open session with less time than this left is expired and replaced rather than handed out.
const MIN_REMAINING_MS = 10 * 60 * 1000;
// Past expires_at Stripe refuses payment (sandbox: /confirm 400 seconds after it) and marks the session expired; this
// margin covers its expiry sweep and clock skew before an OPEN attempt is read back to record its real outcome.
const SETTLE_AFTER_EXPIRY_MS = 5 * 60 * 1000;
/** Stripe statuses that can still charge or become active. canceled and incomplete_expired are final. */
export const isLiveSubscription = (status: string) => status !== 'canceled' && status !== 'incomplete_expired';

const billingSelect = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  createdAt: true,
  trial: { select: { startedAt: true, endsAt: true } },
  billingAccount: {
    select: {
      plan: true,
      tier: true,
      priceUnresolved: true,
      subscriptionStatus: true,
      cancelAtPeriodEnd: true,
      currentPeriodEnd: true,
      graceEndsAt: true,
      stripeSubscriptionId: true,
      livemode: true,
      additionalSubscriptionIds: true,
      syncedAt: true,
      reconcileFailingSince: true,
    },
  },
  afterDeathCancellation: { select: { requestedAt: true, failingSince: true, endsAt: true, collectionPausedAt: true, ...renewalStatusSelect } },
} satisfies Prisma.UserSelect;
type BillingRow = Prisma.UserGetPayload<{ select: typeof billingSelect }>;

const DAY = 24 * 60 * 60 * 1000;
// Sync attempts for one event when another sync commits first; then Stripe's own retry takes over.
const SYNC_ATTEMPTS = 3;
class SyncConflict extends Error {}
// Reconciliation: every account is re-read from Stripe at least this often, a bounded batch per tick (Stripe reads per
// tick: about 2 per account). A claim is a lease, so a crashed process's accounts come back when it lapses.
// shortcut: fixed values (10 accounts a minute covers 14,400 accounts in 6 hours); make them config if that is outgrown.
const RECONCILE_EVERY_MS = 6 * 60 * 60 * 1000;
const RECONCILE_BATCH = 10;
const RECONCILE_LEASE_MS = 10 * 60 * 1000;

@Injectable()
export class BillingService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(BillingService.name);
  readonly policy: BillingPolicy;
  readonly accessPolicy: BillingPolicy;
  private readonly prices: PriceCatalog;
  private readonly salesTo: ReadonlySet<string> | null;
  private readonly appUrl: string;
  readonly reconcileMs: number;
  private timer?: NodeJS.Timeout;
  private ticking?: Promise<unknown>;
  // Webhook syncs for one Stripe customer, one at a time in this process (the tail of each customer's chain).
  private readonly customerSyncs = new Map<string, Promise<unknown>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeGateway,
    config: ConfigService,
  ) {
    const { enabled, enforceFrom } = billingPolicy((key) => config.get<string>(key));
    // Open owner decision (docs/billing.md §7): real charges wait until it is taken. Test mode is unaffected.
    if (enabled && stripe.livemode && config.get<string>('BILLING_AFTER_DEATH_POLICY_APPROVED') !== 'true') {
      throw new Error('Live billing needs the subscription-after-death decision first: see docs/billing.md §7 (BILLING_AFTER_DEATH_POLICY_APPROVED).');
    }
    this.policy = { enabled, enforceFrom };
    this.salesTo = enabled ? salesAllowlist((key) => config.get<string>(key), stripe.livemode) : null;
    this.accessPolicy = billingAccessPolicy((key) => config.get<string>(key));
    // Updated Plans Step 6: explicit tier/interval price settings, validated here (a duplicate id fails start-up).
    this.prices = PriceCatalog.fromConfig((key) => config.get<string>(key));
    // Fixed return URLs on the app's own origin; never from the request.
    this.appUrl = (config.get<string>('FRONTEND_URL') ?? '').split(',')[0]!.trim().replace(/\/$/, '');
    // 0 turns the periodic run off (automated tests share one database).
    const seconds = Number(config.get('BILLING_CHECKOUT_RECONCILE_INTERVAL_SECONDS') ?? 60);
    if (!Number.isInteger(seconds) || seconds < 0) {
      throw new Error('BILLING_CHECKOUT_RECONCILE_INTERVAL_SECONDS must be a whole number (0 = off).');
    }
    this.reconcileMs = seconds * 1000;
  }

  // Same pattern as the media cleanup: a tick only re-reads PostgreSQL and Stripe, so a missed one loses nothing.
  onApplicationBootstrap(): void {
    if (!this.reconcileMs || !this.policy.enabled || !this.stripe.configured) return;
    // One tick at a time in this process: a slow Stripe never stacks ticks.
    this.timer = setInterval(() => {
      this.ticking ??= this.reconcileOpenCheckouts()
        .then(() => this.reconcileAccounts())
        .catch(() => undefined)
        .finally(() => (this.ticking = undefined));
    }, this.reconcileMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /**
   * An open session whose expiry failed stays payable at Stripe until its 60-minute expiry, and a refusal only retries
   * it when that Customer asks again. Here every OPEN attempt is re-checked against Stripe: a customer who already holds
   * a live subscription has it synced and the session expired (same path as a refusal). Stripe unreachable: retried
   * next tick. Several API instances may run this at once: expiry and the versioned sync are both idempotent.
   * shortcut: 100 attempts and one Stripe read each per tick; batch or page if open checkouts ever reach that.
   */
  async reconcileOpenCheckouts() {
    const open = await this.prisma.checkoutAttempt.findMany({
      // Past expiresAt (the session's own expires_at) Stripe refuses payment: nothing to close, so no Stripe read.
      where: { status: CheckoutAttemptStatus.OPEN, stripeSessionId: { not: null }, expiresAt: { gt: new Date() } },
      select: { userId: true, user: { select: { billingAccount: true } } },
      orderBy: { createdAt: 'asc' },
      take: 100,
    });
    for (const { userId, user } of open) {
      const account = user.billingAccount;
      if (!account || account.livemode !== this.stripe.livemode) continue;
      await this.refuseIfStripeHolds(userId, account).catch((err: unknown) => {
        if (!(err instanceof ConflictException)) this.logger.warn(`billing_checkout_reconcile_unavailable user ${userId}`);
      });
    }
    await this.settleExpiredAttempts();
  }

  /**
   * Durable reconciliation. A webhook Stripe stopped retrying (or never sent) leaves stale state that can grant too much
   * (a missed cancellation or downgrade) or too little (a missed renewal failure loses the grace; a missed recovery or
   * Checkout leaves a payer without their plan). Each account is re-read through the webhook's own versioned sync, so
   * coverage and grace come from the same paid-invoice rules and a concurrent webhook (any process) wins or retries.
   * Claimed in batches, least recently reconciled first (none is skipped for good); SKIP LOCKED keeps processes apart.
   * A failed read changes nothing stored: no coverage granted or removed. It backs off (1, 2, 4 … 60 minutes) and is
   * shown to admins (syncFailingSince) until a read succeeds.
   */
  async reconcileAccounts(now = new Date()) {
    const at = (ms: number) => Prisma.sql`${new Date(now.getTime() + ms).toISOString()}::timestamp`;
    const claimed = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE "BillingAccount" SET "reconcileClaimedUntil" = ${at(RECONCILE_LEASE_MS)}
      WHERE id IN (
        SELECT id FROM "BillingAccount"
        WHERE livemode = ${this.stripe.livemode}
          AND ("reconcileClaimedUntil" IS NULL OR "reconcileClaimedUntil" <= ${at(0)})
          AND ("reconciledAt" IS NULL OR "reconciledAt" <= ${at(-RECONCILE_EVERY_MS)})
        ORDER BY "reconciledAt" ASC NULLS FIRST, id
        LIMIT ${RECONCILE_BATCH}
        FOR UPDATE SKIP LOCKED)
      RETURNING id`;
    for (const { id } of claimed) await this.reconcileAccount(id, now);
    return claimed.length;
  }

  private async reconcileAccount(id: string, now: Date) {
    let userId = '?';
    try {
      const account = await this.prisma.billingAccount.findUniqueOrThrow({ where: { id } });
      userId = account.userId;
      // No subscription stored yet: a missed Checkout may have created one.
      const subscriptionId =
        account.stripeSubscriptionId ??
        (await this.stripe.listSubscriptions(account.stripeCustomerId)).find((s) => s.livemode === account.livemode)?.id;
      if (subscriptionId) {
        await this.sync(null, account, subscriptionId, 'reconciliation').catch((err: unknown) => {
          if (!(err instanceof SyncConflict)) throw err; // a concurrent sync committed a newer Stripe read
        });
      }
      await this.prisma.billingAccount.update({
        where: { id },
        data: { reconciledAt: now, reconcileClaimedUntil: null, reconcileFailingSince: null, reconcileFailures: 0 },
      });
    } catch {
      const failed = await this.prisma.$queryRaw<{ failures: number }[]>`
        UPDATE "BillingAccount" SET
          "reconcileFailures" = "reconcileFailures" + 1,
          "reconcileFailingSince" = COALESCE("reconcileFailingSince", ${now.toISOString()}::timestamp),
          "reconcileClaimedUntil" = ${now.toISOString()}::timestamp + LEAST(interval '1 minute' * power(2, "reconcileFailures"), interval '60 minutes')
        WHERE id = ${id}::uuid RETURNING "reconcileFailures" AS failures`.catch(() => []); // database down: the lease lapses
      this.logger.error(`billing_reconcile_failed user ${userId} failures ${failed[0]?.failures ?? '?'}`);
    }
  }

  /**
   * An attempt still OPEN well past its expires_at missed its webhook: nothing is payable any more, but its outcome is
   * unknown here (a payment accepted just before expiry completes the session). Read it back and record what Stripe
   * says; a completed one also has its subscription synced, so a lost webhook never leaves a payer without their plan.
   * Still open, or Stripe unreachable: left OPEN (counted on the admin page) and read again next tick.
   */
  private async settleExpiredAttempts(now = new Date()) {
    const stale = await this.prisma.checkoutAttempt.findMany({
      where: {
        status: CheckoutAttemptStatus.OPEN,
        stripeSessionId: { not: null },
        expiresAt: { lte: new Date(now.getTime() - SETTLE_AFTER_EXPIRY_MS) },
        user: { billingAccount: { livemode: this.stripe.livemode } },
      },
      orderBy: { createdAt: 'asc' },
      take: 100,
    });
    for (const attempt of stale) {
      try {
        const session = await this.stripe.retrieveCheckout(attempt.stripeSessionId!);
        if (session.status === 'expired') await this.finish(attempt, CheckoutAttemptStatus.EXPIRED);
        else if (session.status === 'complete') {
          await this.finish(attempt, CheckoutAttemptStatus.COMPLETED);
          const subscription = stripeId(session.subscription);
          if (subscription) await this.syncHeld(attempt.userId, subscription);
        } else this.logger.warn(`billing_checkout_past_expiry_still_open user ${attempt.userId} attempt ${attempt.id}`);
      } catch {
        this.logger.warn(`billing_checkout_settle_unavailable user ${attempt.userId} attempt ${attempt.id}`);
      }
    }
  }

  private state(row: BillingRow, now: Date) {
    return accessState({ userCreatedAt: row.createdAt, trial: row.trial, account: row.billingAccount }, this.accessPolicy, now);
  }

  private async row(userId: string) {
    return this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: billingSelect });
  }

  /** The gate's question; a database error propagates (fail closed, never privileged). */
  async hasAccess(userId: string, now = new Date()) {
    return (await this.writeAccess(userId, now)).hasAccess;
  }

  /** hasAccess plus the state it came from. Only disabled access enforcement skips the database read. */
  async writeAccess(userId: string, now = new Date()): Promise<{ hasAccess: boolean; state: AccessState }> {
    if (!this.accessPolicy.enabled) return { hasAccess: true, state: 'no_billing_record' };
    const { hasAccess, state } = this.state(await this.row(userId), now);
    return { hasAccess, state };
  }

  /** The Customer's own plan page. No Stripe ids, no payment details. */
  async status(userId: string, now = new Date()) {
    const row = await this.row(userId);
    const a = this.state(row, now);
    const acct = row.billingAccount;
    const enabled = this.salesOpen(row.email);
    const checkoutOptions = enabled ? this.offered() : [];
    return {
      enabled,
      ...a,
      trialEligible: enabled && a.trialEligible,
      // Trial Step 3: the caps the create routes enforce (null = no trial cap); the app counts with the live lists.
      trialCaps: creationCaps(a),
      // Trial Step 5: question slots in use (My Story + My Wishes with written words), the count the saves enforce.
      questionsAnswered: await answeredQuestions(this.prisma, userId),
      // Trial Step 7: live Memory Vault memories, the count the create enforces against trialCaps.memories.
      memoriesSaved: await this.prisma.memoryVaultItem.count({ where: { ownerUserId: userId, deletedAt: null } }),
      // Updated Plans Step 7 (additive): live counts and the limits the create routes enforce, resolved here so the app
      // never derives them. recipients.limit null = no count limit (unmapped paid, exempt, billing off: not "unlimited").
      people: await this.people(userId, a, acct?.tier ?? null),
      // Trial Step 4: paid-only features the API enforces (media: false only in an enforced active trial).
      // Updated Plans Step 4 (additive): the kinds of new content media allowed now (by the entitled mapped tier).
      features: { ...featureAccess(a), mediaKinds: allowedMediaKinds({ ...a, paidTier: entitledPaidTier(a, acct?.tier) }) },
      // Updated Plans Step 2 (additive): tier, interval and exemption, the tier's approved definition, and which parts
      // of it the server applies today (`inEffect`); the rest is declared only (`notYetEnforced`).
      productTier: this.productTier(a, acct),
      // Step 7 (additive): the approved plan matrix itself, so the plan page's comparison never copies the numbers.
      planDefinitions: PLAN_DEFINITIONS,
      trial: row.trial && { startedAt: row.trial.startedAt.toISOString(), endsAt: row.trial.endsAt.toISOString() },
      subscription: acct?.subscriptionStatus
        ? {
            plan: acct.plan,
            cancelAtPeriodEnd: acct.cancelAtPeriodEnd,
            currentPeriodEnd: acct.currentPeriodEnd?.toISOString() ?? null,
            // S2-002 (additive): end of the renewal grace after a failed payment; null = none.
            graceEndsAt: acct.graceEndsAt?.toISOString() ?? null,
            status: acct.subscriptionStatus,
            // Step 6 (additive): how the subscription's price resolved. "unmapped" = an existing or legacy subscription
            // with no tier (its access is preserved); "unresolved" = a price no configured plan matches.
            mapping: acct.priceUnresolved ? 'unresolved' : acct.tier ? 'mapped' : 'unmapped',
            // S2-001 (additive): more than one live subscription was found; the plan page asks them to contact support.
            multipleSubscriptions: acct.additionalSubscriptionIds.length > 0,
          }
        : null,
      // Step 6: tier + interval pairs that can be bought now (billing on, Stripe configured, that price set). From
      // configuration only: no Stripe call on a read. `plans` (kept for existing consumers) = their intervals.
      checkoutOptions,
      plans: PLANS.filter((p) => checkoutOptions.some((o) => o.interval === p)),
      canManageSubscription: this.canOpenPortal(acct),
    };
  }

  private async people(userId: string, a: ReturnType<BillingService['state']>, tier: PaidTier | null) {
    const [recipients, contacts] = await Promise.all([
      this.prisma.recipient.count({ where: { ownerUserId: userId, deletedAt: null } }),
      this.prisma.trustedContact.count({ where: { ownerUserId: userId, deletedAt: null } }),
    ]);
    const r = recipientLimit({ ...a, paidTier: entitledPaidTier(a, tier) });
    const trialContacts = creationCaps(a).trustedContacts;
    return {
      recipients: { used: recipients, limit: r?.max ?? null, limitSource: r?.source ?? null },
      // Every account has the two-contact maximum (no plan raises it); an enforced active trial has one.
      trustedContacts: {
        used: contacts,
        limit: trialContacts ?? MAX_TRUSTED_CONTACTS,
        limitSource: trialContacts !== null ? ('trial' as const) : ('maximum' as const),
      },
    };
  }

  private productTier(a: ReturnType<BillingService['state']>, acct: { plan: string | null; tier: PaidTier | null } | null) {
    const t = planTier(a, this.accessPolicy, acct);
    const definition = t.tier ? PLAN_DEFINITIONS[t.tier] : null;
    const inEffect = t.tier ? PLAN_IN_EFFECT[t.tier] : [];
    return {
      ...t,
      definition,
      inEffect,
      notYetEnforced: definition ? (Object.keys(definition) as (keyof PlanDefinition)[]).filter((k) => !inEffect.includes(k)) : [],
    };
  }

  /** "Start free trial": one per account; a retry or a second click returns the same trial. */
  async startTrial(userId: string, actor: AuditActor, now = new Date()) {
    if (!this.policy.enabled) throw new NotFoundException(NOT_AVAILABLE);
    const row = await this.row(userId);
    if (!this.salesOpen(row.email)) throw new NotFoundException(NOT_AVAILABLE);
    if (row.trial) return this.status(userId, now);
    if (!this.state(row, now).trialEligible) throw new ConflictException('A free trial isn’t available for this account.');
    try {
      await this.prisma.$transaction(async (tx) => {
        const trial = await tx.customerTrial.create({
          data: { userId, startedAt: now, endsAt: trialEnd(now) },
          select: { id: true },
        });
        await writeAuditLog(tx, {
          eventType: AuditEventType.TRIAL_STARTED,
          actor,
          subjectType: 'User',
          subjectId: userId,
          metadata: { trialId: trial.id },
        });
      });
    } catch (err) {
      // A concurrent click created it first: return that one.
      if (!isUniqueViolation(err)) throw err;
    }
    return this.status(userId, now);
  }

  /** Billing is on, and for this account (BILLING_SALES_ALLOWLIST). To anyone else it looks switched off. */
  private salesOpen(email: string) {
    return this.policy.enabled && (!this.salesTo || this.salesTo.has(email.toLowerCase()));
  }

  private offered() {
    return this.policy.enabled && this.stripe.configured ? this.prices.options : [];
  }

  /**
   * Server-allowlisted tier + interval → its configured price (never a client price id); Stripe Checkout hosts the
   * payment. The price is checked with Stripe first (active, recurring, that interval, this mode).
   *
   * Readiness S2-001: one tracked purchase attempt per account (CheckoutAttempt). No transaction is held across a
   * Stripe call; the guarantees come from the partial unique index (one PENDING or OPEN attempt per account, across
   * every API process), compare-and-set status updates, and an idempotency key per attempt:
   * - a retry or a second tab for the same plan gets the same session back;
   * - another plan first resolves the open attempt: expired at Stripe, or refused if it completed;
   * - an attempt whose Stripe answer was lost (timeout, restart) is replayed with its stored parameters and key, so
   *   the session Stripe created is found instead of a second one being made;
   * - before any new session, Stripe's own subscription list is read: a live subscription refuses the purchase even
   *   when its webhook has not arrived yet.
   */
  async checkout(userId: string, tier: PaidTier, interval: Plan, afterDeathPolicyVersion: string, now = new Date()) {
    if (!this.policy.enabled || !this.stripe.configured) throw new ServiceUnavailableException(NOT_AVAILABLE);
    const price = this.prices.priceFor(tier, interval);
    if (!price) throw new BadRequestException('This plan isn’t available.');
    const row = await this.row(userId);
    if (!this.salesOpen(row.email)) throw new ServiceUnavailableException(NOT_AVAILABLE);
    const a = this.state(row, now);
    // Step 8: payment_pending too. A first payment still being confirmed is a subscription; a second Checkout could be
    // paid as well (double charge). The Customer finishes or fixes it through Manage billing, or it expires.
    // S2-002: renewal grace after Stripe cancelled the subscription (retries exhausted) holds nothing that can be paid:
    // a new purchase is allowed (Stripe's own subscription list is still checked below).
    const graceAfterCancel = a.state === 'payment_issue' && row.billingAccount?.subscriptionStatus === 'canceled';
    if (!graceAfterCancel && ['paid_active', 'cancellation_scheduled', 'payment_issue', 'payment_pending', 'plan_unresolved'].includes(a.state)) {
      await this.closeOpenAttempt(userId);
      throw new ConflictException(ALREADY_SUBSCRIBED);
    }
    const problem = priceProblem(await this.stripe.retrievePrice(price), tier, interval, this.stripe.livemode);
    if (problem) {
      // A configuration fault: the reason is for operators; the Customer is told the plan is unavailable.
      this.logger.error(`billing_price_rejected tier ${tier} interval ${interval} reason ${problem}`);
      throw new ServiceUnavailableException('This plan isn’t available right now.');
    }
    const account = await this.ensureCustomer(userId);
    // Stripe is the authority on what the customer already holds; webhooks may be late or still retrying. Read before
    // any URL leaves here, a reused one included: an open session must never be handed out beside a subscription.
    await this.refuseIfStripeHolds(userId, account);
    for (let round = 0; round < 3; round++) {
      const active = await this.prisma.checkoutAttempt.findFirst({ where: { userId, status: { in: ACTIVE_ATTEMPT } } });
      if (active) {
        // The price too: a session opened before a price change is closed, never handed out at the old price.
        const samePlan = active.tier === tier && active.interval === interval && active.priceId === price;
        const open = await this.resolveAttempt(active, account.stripeCustomerId, samePlan, now);
        if (open) {
          if (samePlan && open.url) {
            // A session opened under an older notice (or none) now carries this acceptance.
            await this.prisma.checkoutAttempt.updateMany({
              where: { id: active.id, OR: [{ afterDeathPolicyVersion: null }, { afterDeathPolicyVersion: { not: afterDeathPolicyVersion } }] },
              data: { afterDeathPolicyVersion, afterDeathPolicyAcceptedAt: now },
            });
            this.logger.log(`billing_checkout_reused user ${userId} attempt ${active.id}`);
            return { url: open.url };
          }
          await this.expireAttempt(active, open.id);
        }
        continue; // re-read: the active slot is free now, or another request took it
      }
      // Again just before a new session: a subscription may have appeared while the slot was being resolved.
      await this.refuseIfStripeHolds(userId, account);
      let attempt;
      try {
        attempt = await this.prisma.$transaction(async (tx) => {
          // A request already past the session guard when the death was verified: under the lock verification takes, an
          // attempt is either there for the after-death cancellation to close, or never made.
          const [owner] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM "User" WHERE id = ${userId}::uuid FOR SHARE`;
          if (owner?.status === UserStatus.PASSED) throw new ConflictException(NOT_AVAILABLE);
          return tx.checkoutAttempt.create({
            data: {
              userId, tier, interval, priceId: price, expiresAt: new Date(now.getTime() + CHECKOUT_TTL_MS),
              afterDeathPolicyVersion, afterDeathPolicyAcceptedAt: now,
            },
          });
        });
      } catch (err) {
        if (isUniqueViolation(err)) continue; // a concurrent request (any process) took the slot: resolve theirs
        throw err;
      }
      const session = await this.createSession(attempt, account.stripeCustomerId);
      if (!session?.url) throw new ServiceUnavailableException(NOT_AVAILABLE);
      this.logger.log(`billing_checkout_created user ${userId} tier ${tier} interval ${interval} attempt ${attempt.id}`);
      return { url: session.url };
    }
    throw new ConflictException(CHECKOUT_BUSY);
  }

  /**
   * Create (or, with the same key, recover) the attempt's session and record it. A Stripe failure leaves the attempt
   * PENDING: its outcome is unknown until a replay. `abandonIfInvalid`: a replay Stripe rejects as invalid saved no
   * result, so the first request never created a session either (Stripe stores results only for requests that ran).
   */
  private async createSession(attempt: CheckoutAttempt, customer: string, abandonIfInvalid = false) {
    let session: Stripe.Checkout.Session;
    try {
      session = await this.stripe.createCheckout({
        customer,
        price: attempt.priceId,
        userId: attempt.userId,
        attemptId: attempt.id,
        expiresAt: attempt.expiresAt,
        successUrl: `${this.appUrl}/settings/plan?checkout=success`,
        cancelUrl: `${this.appUrl}/settings/plan?checkout=cancelled`,
        idempotencyKey: `checkout-attempt-${attempt.id}`,
      });
    } catch (err) {
      const e = err as { code?: string; type?: string };
      // The same attempt is being created by another request right now.
      if (e.code === 'idempotency_key_in_use') throw new ConflictException(CHECKOUT_BUSY);
      if (abandonIfInvalid && e.type === 'StripeInvalidRequestError') {
        await this.finish(attempt, CheckoutAttemptStatus.ABANDONED);
        return null;
      }
      this.logger.warn(`billing_checkout_create_failed attempt ${attempt.id} type ${e.type ?? 'unknown'}`);
      throw new ServiceUnavailableException(CHECKOUT_UNAVAILABLE);
    }
    const { count } = await this.prisma.checkoutAttempt.updateMany({
      where: { id: attempt.id, status: CheckoutAttemptStatus.PENDING },
      data: { status: CheckoutAttemptStatus.OPEN, stripeSessionId: session.id },
    });
    if (!count) {
      // Recorded already (a concurrent replay of the same key), or the attempt was closed meanwhile: a session for a
      // closed attempt must not stay payable untracked.
      const cur = await this.prisma.checkoutAttempt.findUnique({ where: { id: attempt.id } });
      if (cur?.stripeSessionId === session.id && cur.status === CheckoutAttemptStatus.OPEN) return session;
      await this.stripe.expireCheckout(session.id).catch(() => this.logger.error(`billing_checkout_orphan_session attempt ${attempt.id}`));
      throw new ConflictException(CHECKOUT_BUSY);
    }
    return session;
  }

  /**
   * An active attempt's real state. Returns the session when it is still payable; otherwise records the outcome and
   * returns null (the slot is free), or throws when a purchase may already be paid or the outcome is unknown.
   */
  private async resolveAttempt(attempt: CheckoutAttempt, customer: string, samePlan: boolean, now: Date): Promise<Stripe.Checkout.Session | null> {
    let session: Stripe.Checkout.Session | null = null;
    if (attempt.status === CheckoutAttemptStatus.PENDING) {
      if (attempt.expiresAt.getTime() <= now.getTime()) {
        // Any session it made has expired at Stripe by now; one that completed shows up as a subscription, which the
        // caller's Stripe subscription check refuses.
        await this.finish(attempt, CheckoutAttemptStatus.ABANDONED);
        return null;
      }
      const young = now.getTime() - attempt.createdAt.getTime() < IN_FLIGHT_MS;
      // Possibly still inside its own create call: only the same purchase may replay it (Stripe answers the same
      // session, or "in use" while the first request runs). Never declared abandoned while it could still land.
      if (young && !samePlan) throw new ConflictException(CHECKOUT_BUSY);
      session = await this.createSession(attempt, customer, !young);
      if (!session) return null;
    } else {
      try {
        session = await this.stripe.retrieveCheckout(attempt.stripeSessionId!);
      } catch {
        throw new ServiceUnavailableException(CHECKOUT_UNAVAILABLE);
      }
    }
    if (session.status === 'complete') {
      await this.finish(attempt, CheckoutAttemptStatus.COMPLETED);
      throw new ConflictException(PAYMENT_CONFIRMING);
    }
    if (session.status === 'expired') {
      await this.finish(attempt, CheckoutAttemptStatus.EXPIRED);
      return null;
    }
    // Open: usable only with enough time left to pay; otherwise expire it rather than hand out a dying page.
    if ((session.expires_at ?? 0) * 1000 - now.getTime() < MIN_REMAINING_MS) {
      await this.expireAttempt(attempt, session.id);
      return null;
    }
    return session;
  }

  /** Refuses (409) when Stripe lists a live subscription for this customer; an unreadable list refuses too (503). */
  private async refuseIfStripeHolds(userId: string, account: { stripeCustomerId: string; livemode: boolean }) {
    const held = await this.stripe.listSubscriptions(account.stripeCustomerId).catch(() => {
      throw new ServiceUnavailableException(CHECKOUT_UNAVAILABLE); // unknown: never sell blind
    });
    const live = held.find((s) => s.livemode === account.livemode && isLiveSubscription(s.status));
    if (live) {
      this.logger.warn(`billing_checkout_refused_live_subscription user ${userId}`);
      const synced = await this.syncHeld(userId, live.id);
      await this.closeOpenAttempt(userId);
      throw new ConflictException(synced ? ALREADY_SUBSCRIBED : SUBSCRIPTION_CONFIRMING);
    }
  }

  /**
   * The refusal says "manage it from your plan page", which needs the subscription stored locally (Manage billing and
   * the portal read stripeSubscriptionId). Its webhook may be late, so apply it now through the webhook's own versioned
   * sync. Best effort: the refusal stands either way, and the webhook still applies it if this fails.
   */
  private async syncHeld(userId: string, subscriptionId: string): Promise<boolean> {
    try {
      const account = await this.prisma.billingAccount.findUniqueOrThrow({ where: { userId } });
      await this.sync(null, account, subscriptionId);
      return true;
    } catch (err) {
      if (err instanceof SyncConflict) return true; // another sync (e.g. the webhook) committed newer Stripe data
      this.logger.error(`billing_checkout_refusal_sync_failed user ${userId}`);
      return false;
    }
  }

  /**
   * A subscription already exists (e.g. paid while its webhook is late, or made outside this app's Checkout): a session
   * opened before it must not stay payable beside it. The refusal stands whatever Stripe answers. A session Stripe
   * reports complete is recorded as such; one that could not be closed stays OPEN (retried by the next request, and
   * expired by Stripe at its 60-minute TTL) and is logged as an error, never counted as closed.
   * shortcut: PENDING attempts are left to their 60-minute TTL; close them too if one is ever seen paid.
   */
  async closeOpenAttempt(userId: string) {
    const open = await this.prisma.checkoutAttempt.findFirst({ where: { userId, status: CheckoutAttemptStatus.OPEN } });
    if (!open?.stripeSessionId) return;
    await this.expireAttempt(open, open.stripeSessionId).catch((err: unknown) => {
      if (err instanceof ConflictException) return; // completed at Stripe: recorded, nothing payable left
      this.logger.error(`billing_checkout_open_session_not_closed user ${userId} attempt ${open.id}`);
    });
  }

  /** Expire an open session at Stripe. Stripe refuses unless it is open: then its real status decides. */
  private async expireAttempt(attempt: CheckoutAttempt, sessionId: string) {
    let status: string | null;
    try {
      status = (await this.stripe.expireCheckout(sessionId)).status;
    } catch {
      status = await this.stripe.retrieveCheckout(sessionId).then(
        (s) => s.status,
        () => null,
      );
    }
    if (status === 'expired') {
      await this.finish(attempt, CheckoutAttemptStatus.EXPIRED);
      this.logger.log(`billing_checkout_expired user ${attempt.userId} attempt ${attempt.id}`);
      return;
    }
    if (status === 'complete') {
      await this.finish(attempt, CheckoutAttemptStatus.COMPLETED);
      throw new ConflictException(PAYMENT_CONFIRMING);
    }
    // Still open or unknown: never start a second purchase beside it.
    throw new ServiceUnavailableException(CHECKOUT_UNAVAILABLE);
  }

  private async finish(attempt: CheckoutAttempt, status: CheckoutAttemptStatus) {
    await this.prisma.checkoutAttempt.updateMany({ where: { id: attempt.id, status: { in: ACTIVE_ATTEMPT } }, data: { status } });
  }

  /** The portal's one rule, for the button and the route. Never the sales switch: a subscriber can always manage or cancel. */
  private canOpenPortal(account: { stripeSubscriptionId: string | null; livemode: boolean } | null) {
    return this.stripe.configured && !!account?.stripeSubscriptionId && account.livemode === this.stripe.livemode;
  }

  async portal(userId: string) {
    if (!this.stripe.configured) throw new ServiceUnavailableException(PORTAL_UNAVAILABLE);
    const account = await this.prisma.billingAccount.findUnique({ where: { userId } });
    if (!account?.stripeSubscriptionId) throw new NotFoundException('There is no subscription to manage.');
    if (!this.canOpenPortal(account)) {
      this.logger.error(`billing_portal_wrong_mode user ${userId}`);
      throw new ServiceUnavailableException(PORTAL_UNAVAILABLE);
    }
    try {
      const { url } = await this.stripe.createPortal(account.stripeCustomerId, `${this.appUrl}/settings/plan`);
      return { url };
    } catch (err) {
      // Type, status and code only (a permission or configuration error has no code): Stripe's message can carry the customer id.
      const { type, statusCode, code } = err as { type?: string; statusCode?: number; code?: string };
      this.logger.error(`billing_portal_failed user ${userId} type ${type ?? 'unknown'} status ${statusCode ?? 'none'} code ${code ?? 'none'}`);
      throw new ServiceUnavailableException(PORTAL_UNAVAILABLE);
    }
  }

  // The trusted mapping: our own Stripe customer per account, created here, never from a browser.
  private async ensureCustomer(userId: string) {
    const existing = await this.prisma.billingAccount.findUnique({ where: { userId } });
    if (existing) {
      if (existing.livemode !== this.stripe.livemode) throw new ConflictException('Billing is configured for another environment.');
      return existing;
    }
    const customer = await this.stripe.createCustomer(userId);
    try {
      return await this.prisma.billingAccount.create({
        data: { userId, stripeCustomerId: customer.id, livemode: customer.livemode },
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      return this.prisma.billingAccount.findUniqueOrThrow({ where: { userId } });
    }
  }

  /**
   * A verified webhook. The customer's subscriptions are re-read from Stripe and
   * the best one (subscriptionRank) becomes the account's, so duplicate, late or
   * out-of-order events, and events for a replaced subscription, all converge on
   * Stripe's current state. Then the event id, the new state and its audit row
   * commit together. Anything that fails before that commit is answered non-2xx
   * so Stripe retries.
   */
  async webhook(rawBody: Buffer | undefined, signature: string | undefined) {
    if (!this.stripe.configured) throw new ServiceUnavailableException('Billing webhooks are not configured.');
    let event: Stripe.Event;
    try {
      if (!rawBody || !signature) throw new Error('missing');
      event = this.stripe.constructEvent(rawBody, signature);
    } catch {
      throw new BadRequestException('Invalid signature.');
    }
    if (event.livemode !== this.stripe.livemode) {
      this.logger.warn(`billing_webhook_wrong_mode event ${event.id}`);
      throw new BadRequestException('Event is for another environment.');
    }
    if (await this.prisma.stripeEvent.findUnique({ where: { id: event.id } })) return { received: true, duplicate: true };

    const obj = event.data.object as unknown as Record<string, unknown>;
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.expired') {
      // S2-001: the attempt's outcome (idempotent; a missed event is resolved from Stripe at the next Checkout).
      await this.prisma.checkoutAttempt.updateMany({
        where: { stripeSessionId: stripeId(obj.id) ?? '', status: { in: ACTIVE_ATTEMPT } },
        data: { status: event.type === 'checkout.session.completed' ? CheckoutAttemptStatus.COMPLETED : CheckoutAttemptStatus.EXPIRED },
      });
    }
    const customerId = stripeId(obj.customer);
    const subscriptionId =
      event.type.startsWith('customer.subscription.')
        ? stripeId(obj.id)
        : event.type === 'checkout.session.completed'
          ? stripeId(obj.subscription)
          : event.type.startsWith('invoice.')
            ? stripeId(obj.subscription) ?? stripeId((obj.parent as { subscription_details?: { subscription?: unknown } } | null)?.subscription_details?.subscription)
            : null;
    if (!subscriptionId || !customerId) {
      await this.markProcessed(event);
      return { received: true, ignored: true };
    }
    // Stripe sends a renewal or payment as a burst of events for one customer. Queued here, they no longer invalidate
    // each other's syncedAt read and answer 503 (seen in the real sandbox run); other processes still meet the
    // optimistic check below.
    return this.oneAtATime(customerId, async () => {
      for (let attempt = 0; attempt < SYNC_ATTEMPTS; attempt++) {
        try {
          // Read before the fetch: syncedAt is the version this sync's Stripe read must still be newer than.
          const account = await this.prisma.billingAccount.findUnique({ where: { stripeCustomerId: customerId } });
          if (!account) {
            // A customer this app never created: nothing to change.
            await this.markProcessed(event);
            return { received: true, ignored: true };
          }
          return await this.sync(event, account, subscriptionId);
        } catch (err) {
          if (isUniqueViolation(err)) return { received: true, duplicate: true }; // a concurrent delivery won
          if (!(err instanceof SyncConflict)) throw err;
        }
      }
      this.logger.warn(`billing_webhook_sync_contended event ${event.id}`);
      throw new ServiceUnavailableException('Billing sync is busy; retry.');
    });
  }

  /** Runs fn after every earlier call for the same key has settled (either way); keys run in parallel. */
  private oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const result = (this.customerSyncs.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = result.catch(() => undefined);
    this.customerSyncs.set(key, tail);
    void tail.then(() => this.customerSyncs.get(key) === tail && this.customerSyncs.delete(key));
    return result;
  }

  /** `event` null: a sync started by a Checkout refusal or by reconciliation (no Stripe event to record as processed). */
  private async sync(
    event: Stripe.Event | null,
    account: BillingAccount,
    subscriptionId: string,
    origin: 'checkout_refusal' | 'reconciliation' = 'checkout_refusal',
  ) {
    const ref = event?.id ?? origin;
    const listed = await this.stripe.listSubscriptions(account.stripeCustomerId);
    const named = listed.find((s) => s.id === subscriptionId) ?? (await this.stripe.retrieveSubscription(subscriptionId));
    if (stripeId(named.customer) !== account.stripeCustomerId || named.livemode !== account.livemode) {
      this.logger.warn(`billing_webhook_mismatch event ${ref}`);
      throw new BadRequestException('Subscription does not belong to this customer.');
    }
    const now = new Date();
    const all = listed.includes(named) ? listed : [...listed, named];
    const candidates = await Promise.all(
      all
        .filter((s) => s.livemode === account.livemode)
        .map(async (s) => {
          const snap = this.snapshot(s);
          if (!coverageFromInvoices(s)) return snap;
          // S2-002: paid coverage from paid invoices only, never beyond the subscription's own period. Grace starts
          // where coverage ends, so retries, repeated failures or late events recompute the same window. Stripe
          // unreadable: the sync fails (nothing stored changes) and the webhook is retried.
          let paid: Date | null;
          try {
            paid = paidCoverageEnd(await this.stripe.paidInvoices(s.id));
          } catch (err) {
            this.logger.error(`billing_coverage_unverified user ${account.userId} subscription ${s.id}`);
            throw err;
          }
          const end = paid && snap.currentPeriodEnd && paid > snap.currentPeriodEnd ? snap.currentPeriodEnd : paid;
          return { ...snap, currentPeriodEnd: end, graceEndsAt: end ? new Date(end.getTime() + RENEWAL_GRACE_MS) : null };
        }),
    );
    const best = candidates.reduce((a, b) => {
      const rank = subscriptionRank(b, now) - subscriptionRank(a, now);
      const newer = (b.currentPeriodEnd?.getTime() ?? 0) - (a.currentPeriodEnd?.getTime() ?? 0) || b.created - a.created;
      return rank > 0 || (rank === 0 && newer > 0) ? b : a;
    });
    const current = best.id === subscriptionId;
    // S2-001: every other live subscription stays visible (it may be charging). Detected, never cancelled here.
    const additional = candidates.filter((c) => c.id !== best.id && isLiveSubscription(c.status)).map((c) => c.id).sort();
    if (additional.length) {
      this.logger.error(`billing_multiple_live_subscriptions user ${account.userId} current ${best.id} additional ${additional.join(',')}`);
    }
    const mapped = this.mapping(best.price, best.id, account);
    if (best.price.kind === 'unknown' || best.price.kind === 'ambiguous') {
      // A safe diagnostic: references and the reason only (price ids are configuration, not secrets or content).
      this.logger.warn(
        `billing_price_${mapped.unresolved ? 'unresolved' : 'unmapped_kept'} event ${ref} user ${account.userId} reason ${best.price.reason} prices ${best.price.priceIds.join(',') || 'none'}`,
      );
    }
    const unchanged =
      best.id === account.stripeSubscriptionId &&
      mapped.plan === account.plan &&
      mapped.tier === account.tier &&
      mapped.unresolved === account.priceUnresolved &&
      best.stripePriceId === account.stripePriceId &&
      best.status === account.subscriptionStatus &&
      best.cancelAtPeriodEnd === account.cancelAtPeriodEnd &&
      best.currentPeriodEnd?.getTime() === account.currentPeriodEnd?.getTime() &&
      best.graceEndsAt?.getTime() === account.graceEndsAt?.getTime() &&
      additional.join(',') === [...account.additionalSubscriptionIds].sort().join(',');
    if (!event && origin === 'reconciliation' && unchanged) return { received: true, unchanged: true }; // nothing missed
    if (!event && origin === 'reconciliation') {
      // A correction means a webhook never arrived: worth an operator's look.
      this.logger.warn(`billing_reconcile_corrected user ${account.userId} status ${account.subscriptionStatus} -> ${best.status}`);
    }
    // After-death policy: what a confirmed request must look at again. A subscription that would still renew (a Checkout that
    // completed late, or a cancellation undone in Stripe), an unpaid renewal Stripe is still collecting, or a renewal just paid.
    const uncollected = all.some((s) => (s.status === 'past_due' || s.status === 'unpaid') && !s.pause_collection);
    const invoice = event?.type === 'invoice.paid' || event?.type === 'invoice.payment_succeeded' ? event.data.object : null;
    const reopens = uncollected || invoice?.billing_reason === 'subscription_cycle' || candidates.some((c) => isLiveSubscription(c.status) && !c.cancelAtPeriodEnd);
    // Only accounts with a verified death have this row.
    const reopen = (db: Prisma.TransactionClient) =>
      db.afterDeathCancellation.updateMany({ where: { userId: account.userId }, data: { confirmedAt: null, nextAttemptAt: now } });
    if (!current && unchanged) {
      if (reopens) await reopen(this.prisma);
      // An event about a subscription the account has moved on from: nothing applied, so no sync audit row.
      if (event) await this.markProcessed(event);
      this.logger.log(`billing_webhook_superseded event ${ref} user ${account.userId}`);
      return { received: true, superseded: true };
    }
    await this.prisma.$transaction(async (tx) => {
      if (event) await tx.stripeEvent.create({ data: { id: event.id, type: event.type, livemode: event.livemode } });
      // Applies only if no other sync committed since this one's read: a commit in between may hold newer Stripe
      // data than this fetch, whichever finished first, so the loser reads again. Strictly increasing, so a version.
      const { count } = await tx.billingAccount.updateMany({
        where: { id: account.id, syncedAt: account.syncedAt },
        data: {
          stripeSubscriptionId: best.id,
          plan: mapped.plan,
          tier: mapped.tier,
          priceUnresolved: mapped.unresolved,
          stripePriceId: best.stripePriceId,
          subscriptionStatus: best.status,
          cancelAtPeriodEnd: best.cancelAtPeriodEnd,
          currentPeriodEnd: best.currentPeriodEnd,
          graceEndsAt: best.graceEndsAt,
          additionalSubscriptionIds: additional,
          syncedAt: new Date(Math.max(now.getTime(), (account.syncedAt?.getTime() ?? 0) + 1)),
        },
      });
      if (!count) throw new SyncConflict(); // rolls back the event id too, so this event is still processed
      if (reopens) await reopen(tx);
      // Step 3 billing emails: cancelled for non-payment is recorded when it happens, in this transaction (the account
      // stores no cancellation time, so a later planner could not tell a new cancellation from an old one).
      if (best.status === 'canceled' && best.graceEndsAt && best.currentPeriodEnd && account.subscriptionStatus !== 'canceled') {
        await tx.billingNotice.createMany({
          data: [{ billingAccountId: account.id, kind: BillingNoticeKind.CANCELLED_NONPAYMENT, periodEnd: best.currentPeriodEnd, dueAt: now }],
          skipDuplicates: true,
        });
      }
      await writeAuditLog(tx, {
        eventType: AuditEventType.SUBSCRIPTION_SYNCED,
        actor: { type: AuditActorType.SYSTEM, userId: null },
        subjectType: 'User',
        subjectId: account.userId,
        metadata: {
          stripeEvent: event?.type ?? origin,
          previousStatus: account.subscriptionStatus,
          newStatus: best.status,
          plan: mapped.plan,
          // Step 6: the tier from the configured price mapping, and how the price resolved.
          tier: mapped.tier,
          priceMapping: best.price.kind,
          priceUnresolved: mapped.unresolved,
          cancelAtPeriodEnd: best.cancelAtPeriodEnd,
          // false: the event named another subscription; this is the customer's current one, re-read.
          eventSubscriptionCurrent: current,
          subscriptionReplaced: account.stripeSubscriptionId !== null && account.stripeSubscriptionId !== best.id,
          // S2-001: references only. Non-empty = more than one live subscription (admin alert).
          subscriptionReference: best.id,
          additionalSubscriptionReferences: additional.join(',') || null,
        },
      });
    });
    this.logger.log(`billing_subscription_synced user ${account.userId} status ${best.status}`);
    return { received: true };
  }

  /**
   * Step 6: what a subscription's resolved price means for the stored row.
   * - Mapped: its tier and interval.
   * - Legacy price: its interval, no tier (the existing unmapped behaviour).
   * - Unknown or ambiguous, on the unmapped subscription the account already holds: unchanged treatment (existing
   *   unmapped subscriptions keep access; no tier is invented).
   * - Unknown or ambiguous otherwise (a new subscription, or one that was mapped): unresolved. No paid access and no
   *   tier in force; the stored tier is kept as it was, never overwritten with a default.
   */
  private mapping(price: SubscriptionPrice, subscriptionId: string, account: BillingAccount) {
    if (price.kind === 'mapped') return { plan: price.interval, tier: price.tier, unresolved: false };
    if (price.kind === 'legacy') return { plan: price.interval, tier: null, unresolved: false };
    const heldUnmapped = subscriptionId === account.stripeSubscriptionId && account.tier === null && !account.priceUnresolved;
    return { plan: 'unknown', tier: account.tier, unresolved: !heldUnmapped };
  }

  private snapshot(sub: Stripe.Subscription) {
    const items = sub.items?.data ?? [];
    const { periodEnd, endsAt, ending } = subscriptionEnd(sub);
    return {
      id: sub.id,
      created: sub.created ?? 0,
      price: this.prices.resolve(items),
      stripePriceId: items.length === 1 ? (items[0]!.price?.id ?? null) : null,
      status: sub.status as string,
      cancelAtPeriodEnd: ending,
      currentPeriodEnd: periodEnd ? new Date((endsAt ?? periodEnd) * 1000) : null,
      graceEndsAt: null as Date | null,
    };
  }

  private async markProcessed(event: Stripe.Event) {
    await this.prisma.stripeEvent.create({ data: { id: event.id, type: event.type, livemode: event.livemode } }).catch((err: unknown) => {
      if (!isUniqueViolation(err)) throw err;
    });
  }

  // ─── Admin (SUPER_ADMIN only, see the controller) ──────────────────────────

  private adminItem(r: BillingRow, now: Date) {
    const a = this.state(r, now);
    return {
      accountId: r.id,
      email: r.email,
      firstName: r.firstName,
      lastName: r.lastName,
      accountCreatedAt: r.createdAt.toISOString(),
      state: a.state,
      hasAccess: a.hasAccess,
      trialStartedAt: r.trial?.startedAt.toISOString() ?? null,
      trialEndsAt: r.trial?.endsAt.toISOString() ?? null,
      plan: r.billingAccount?.plan ?? null,
      // Step 6 (additive): the stored tier and whether the price is unresolved (shown, never guessed).
      tier: r.billingAccount?.tier ?? null,
      priceUnresolved: r.billingAccount?.priceUnresolved ?? false,
      subscriptionStatus: r.billingAccount?.subscriptionStatus ?? null,
      subscriptionReference: r.billingAccount?.stripeSubscriptionId ?? null,
      // S2-001 alert: other live subscriptions on the same customer (possible double charge; resolve in Stripe).
      additionalSubscriptionReferences: r.billingAccount?.additionalSubscriptionIds ?? [],
      cancelAtPeriodEnd: r.billingAccount?.cancelAtPeriodEnd ?? false,
      currentPeriodEnd: r.billingAccount?.currentPeriodEnd?.toISOString() ?? null,
      graceEndsAt: r.billingAccount?.graceEndsAt?.toISOString() ?? null,
      lastSyncedAt: r.billingAccount?.syncedAt?.toISOString() ?? null,
      // Reconciliation reads have failed since then (Stripe unreadable or a mismatch): stored state may be stale.
      syncFailingSince: r.billingAccount?.reconcileFailingSince?.toISOString() ?? null,
      // After-death policy: null = no verified death. confirmedAt null = Stripe has not confirmed the end yet.
      afterDeathCancellation: r.afterDeathCancellation && {
        requestedAt: r.afterDeathCancellation.requestedAt.toISOString(),
        confirmedAt: r.afterDeathCancellation.confirmedAt?.toISOString() ?? null,
        failingSince: r.afterDeathCancellation.failingSince?.toISOString() ?? null,
        endsAt: r.afterDeathCancellation.endsAt?.toISOString() ?? null,
        collectionPausedAt: r.afterDeathCancellation.collectionPausedAt?.toISOString() ?? null,
        renewal: renewalStatus(r.afterDeathCancellation, r.billingAccount?.currentPeriodEnd ?? null),
      },
    };
  }

  async adminList(q: BillingAdminQueryDto, now = new Date()) {
    if (q.from && q.to) {
      const span = new Date(q.to).getTime() - new Date(q.from).getTime();
      if (span < 0) throw new BadRequestException('from must be before to');
      if (span > 366 * DAY) throw new BadRequestException('The time range can be at most 366 days.');
    }
    // Every filter but the access state: the summary counts this population; the page also applies `state`.
    const scope: Prisma.UserWhereInput = {
      AND: [
        billingListedWhere,
        q.plan ? { billingAccount: { is: { plan: q.plan } } } : {},
        q.accountId ? { id: q.accountId } : {},
        q.subscriptionReference
          ? { billingAccount: { is: { OR: [{ stripeSubscriptionId: q.subscriptionReference }, { additionalSubscriptionIds: { has: q.subscriptionReference } }] } } }
          : {},
        q.alert === 'multiple_subscriptions' ? { billingAccount: { is: { NOT: { additionalSubscriptionIds: { isEmpty: true } } } } } : {},
        q.alert === 'sync_failing' ? { billingAccount: { is: { reconcileFailingSince: { not: null } } } } : {},
        q.from || q.to ? { createdAt: { ...(q.from && { gte: new Date(q.from) }), ...(q.to && { lte: new Date(q.to) }) } } : {},
      ],
    };
    const where: Prisma.UserWhereInput = q.state ? { AND: [scope, accessStateWhere(q.state, now)] } : scope;
    // The same scope in SQL, every state counted in one scan (one row per account: trial and billing account are
    // unique per user). The page and its total keep the Prisma predicates above.
    const ts = (d: string) => Prisma.sql`${new Date(d).toISOString()}::timestamp`;
    const filters = [
      q.plan && Prisma.sql`b.plan = ${q.plan}`,
      q.accountId && Prisma.sql`u.id = ${q.accountId}::uuid`,
      q.subscriptionReference && Prisma.sql`(b."stripeSubscriptionId" = ${q.subscriptionReference} OR ${q.subscriptionReference} = ANY(b."additionalSubscriptionIds"))`,
      q.alert === 'multiple_subscriptions' && Prisma.sql`cardinality(b."additionalSubscriptionIds") > 0`,
      q.alert === 'sync_failing' && Prisma.sql`b."reconcileFailingSince" IS NOT NULL`,
      q.from && Prisma.sql`u."createdAt" >= ${ts(q.from)}`,
      q.to && Prisma.sql`u."createdAt" <= ${ts(q.to)}`,
    ].filter((f): f is Prisma.Sql => !!f);
    const summarySql = Prisma.sql`
      SELECT state, count(*)::int AS n, count(*) FILTER (WHERE synced)::int AS verified
      FROM (
        SELECT ${accessStateSql(this.accessPolicy, now)} AS state, b."syncedAt" IS NOT NULL AS synced
        FROM "User" u
        LEFT JOIN "CustomerTrial" t ON t."userId" = u.id
        LEFT JOIN "BillingAccount" b ON b."userId" = u.id
        WHERE u.role = 'CUSTOMER' AND (t.id IS NOT NULL OR b.id IS NOT NULL)
          ${filters.length ? Prisma.sql`AND ${Prisma.join(filters, ' AND ')}` : Prisma.empty}
      ) s
      GROUP BY state`;
    const [rows, total, grouped, multipleSubscriptions, openCheckoutsBesideSubscription, checkoutsAwaitingOutcome] = await this.prisma.$transaction(
      [
        this.prisma.user.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (q.page - 1) * q.limit, take: q.limit, select: billingSelect }),
        this.prisma.user.count({ where }),
        this.prisma.$queryRaw<{ state: AccessState; n: number; verified: number }[]>(summarySql),
        // S2-001: accounts holding more than one live subscription, across all billing accounts (the alert count).
        this.prisma.billingAccount.count({ where: { NOT: { additionalSubscriptionIds: { isEmpty: true } } } }),
        // Checkout sessions still open (possibly payable) beside a subscription the account already holds: an expiry
        // that has not succeeded yet. Retried every reconcile tick; non-zero means a second charge is possible.
        this.prisma.checkoutAttempt.count({
          where: {
            status: CheckoutAttemptStatus.OPEN,
            expiresAt: { gt: now }, // past it, Stripe no longer takes payment: not an exposure
            user: { billingAccount: { is: { subscriptionStatus: { not: null, notIn: ['canceled', 'incomplete_expired'] } } } },
          },
        }),
        // Past expiry with no recorded outcome (its webhook never arrived): not payable, but unresolved until read back.
        this.prisma.checkoutAttempt.count({ where: { status: CheckoutAttemptStatus.OPEN, expiresAt: { lte: now } } }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    const states = Object.fromEntries(ACCESS_STATES.map((st) => [st, 0])) as Record<AccessState, number>;
    let records = 0;
    let verified = 0;
    for (const g of grouped) {
      states[g.state] = g.n;
      records += g.n;
      verified += g.verified;
    }
    return {
      evaluatedAt: now.toISOString(),
      enabled: this.policy.enabled,
      accessEnforced: this.accessPolicy.enabled,
      enforceFrom: this.accessPolicy.enforceFrom?.toISOString() ?? null,
      // Accounts in scope (each once, in exactly one state: the states add up to `accounts`); `verified` = accounts
      // with a stored Stripe verification time (syncedAt).
      summary: { accounts: records, verified, states, multipleSubscriptions, openCheckoutsBesideSubscription, checkoutsAwaitingOutcome },
      items: rows.map((r) => this.adminItem(r, now)),
      pagination: paginate(q.page, q.limit, total),
    };
  }

  /** Admin → Users: the same state, for a page of accounts (one query). */
  async summaries(userIds: string[], now = new Date()) {
    if (!userIds.length) return new Map<string, ReturnType<BillingService['adminItem']>>();
    const rows = await this.prisma.user.findMany({ where: { id: { in: userIds }, role: UserRole.CUSTOMER }, select: billingSelect });
    return new Map(rows.map((r) => [r.id, this.adminItem(r, now)]));
  }

  assertSuperAdmin(role: UserRole) {
    if (role !== UserRole.SUPER_ADMIN) throw new ForbiddenException('Billing details are visible to super admins only.');
  }
}
