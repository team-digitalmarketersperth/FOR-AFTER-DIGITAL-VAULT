import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type Stripe from 'stripe';
import { writeAuditLog } from '../audit/audit-log.service.js';
import { EmailProvider } from '../email/email-provider.js';
import { AuditActorType, AuditEventType, CheckoutAttemptStatus, type AfterDeathCancellation } from '../generated/prisma/client.js';
import { errorCode, PrismaService } from '../prisma/prisma.service.js';
import { subscriptionEnd } from './billing-access.js';
import { BillingService, isLiveSubscription } from './billing.service.js';
import { StripeGateway } from './stripe-gateway.js';

const MINUTE = 60_000;
const BATCH = 10;
// A crashed attempt is taken up again after this; far longer than one attempt's Stripe calls.
const LEASE_MS = 10 * MINUTE;
// Nothing failed, but the outcome is not known yet (a Checkout or a first payment still open): look again.
const WAIT_MS = 5 * MINUTE;
// A payment accepted just before a Checkout session expired can still create its subscription.
const CHECKOUT_SETTLE_MS = 10 * MINUTE;
// Retries after 2, 4, 8, 16 … 60 minutes: the first alert comes after about half an hour of failures.
const ALERT_AFTER_FAILURES = 5;
const ALERT_EVERY_MS = 24 * 60 * MINUTE;

/**
 * After-death policy (docs/billing.md §7): carries out the cancellation request a verified death wrote. Runs whenever
 * Stripe is configured, also with BILLING_ENABLED off: subscriptions that exist keep renewing either way. Every attempt
 * starts from Stripe's current state, so repeating, overlapping or retrying one is harmless.
 */
@Injectable()
export class AfterDeathCancellationService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AfterDeathCancellationService.name);
  private readonly alertTo: string | null;
  private timer?: NodeJS.Timeout;
  private running?: Promise<unknown>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeGateway,
    private readonly billing: BillingService,
    private readonly email: EmailProvider,
    config: ConfigService,
  ) {
    this.alertTo = config.get<string>('OPS_ALERT_EMAIL')?.trim() || null;
  }

  onApplicationBootstrap(): void {
    if (!this.billing.reconcileMs || !this.stripe.configured) return;
    this.timer = setInterval(() => {
      this.running ??= this.run()
        .catch((err: unknown) => this.logger.error(`after_death_cancellation_run_failed (code: ${errorCode(err)})`))
        .finally(() => (this.running = undefined));
    }, this.billing.reconcileMs);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.running;
  }

  /** One batch of due requests. SKIP LOCKED and the lease keep API instances apart. */
  async run(now = new Date()): Promise<number> {
    const at = (ms: number) => new Date(now.getTime() + ms).toISOString();
    const claimed = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE "AfterDeathCancellation" SET "nextAttemptAt" = ${at(LEASE_MS)}::timestamp
      WHERE id IN (
        SELECT id FROM "AfterDeathCancellation"
        WHERE "confirmedAt" IS NULL AND "nextAttemptAt" <= ${at(0)}::timestamp
        ORDER BY "nextAttemptAt", id
        LIMIT ${BATCH}
        FOR UPDATE SKIP LOCKED)
      RETURNING id`;
    for (const { id } of claimed) {
      const row = await this.prisma.afterDeathCancellation.findUnique({ where: { id } });
      if (row) await this.attempt(row, now);
    }
    return claimed.length;
  }

  private async attempt(row: AfterDeathCancellation, now: Date): Promise<void> {
    // Only while this attempt still holds the row: a webhook that reopened it meanwhile must win.
    const held = { id: row.id, nextAttemptAt: row.nextAttemptAt };
    try {
      const outcome = await this.settle(row.userId, now);
      if (outcome === 'waiting') {
        await this.prisma.afterDeathCancellation.updateMany({
          where: held,
          data: { nextAttemptAt: new Date(now.getTime() + WAIT_MS), failures: 0, failingSince: null, alertedAt: null },
        });
        return;
      }
      const endsAt = outcome.length ? new Date(Math.max(...outcome.map((s) => (s.endsAt ?? 0) * 1000))) : null;
      const confirmed = await this.prisma.$transaction(async (tx) => {
        const { count } = await tx.afterDeathCancellation.updateMany({
          where: held,
          data: { confirmedAt: now, endsAt, failures: 0, failingSince: null, alertedAt: null },
        });
        if (!count) return false;
        await writeAuditLog(tx, {
          eventType: AuditEventType.AFTER_DEATH_CANCELLATION_CONFIRMED,
          actor: { type: AuditActorType.SYSTEM, userId: null },
          subjectType: 'User',
          subjectId: row.userId,
          metadata: { subscriptionReferences: outcome.map((s) => s.id).join(',') || null, endsAt: endsAt?.toISOString() ?? null },
        });
        return true;
      });
      if (confirmed) this.logger.log(`after_death_cancellation_confirmed user ${row.userId} subscriptions ${outcome.length} ends ${endsAt?.toISOString() ?? 'none'}`);
    } catch (err) {
      await this.failed(row, held, now, err);
    }
  }

  /**
   * Leaves the Customer with nothing that will renew, then reads Stripe again: only what Stripe shows counts. Returns
   * the subscriptions still running to their end, or 'waiting' while a purchase may still complete.
   */
  private async settle(userId: string, now: Date) {
    await this.billing.closeOpenAttempt(userId); // an open payment page must not be paid any more
    const open = await this.prisma.checkoutAttempt.count({
      where: {
        userId,
        status: { in: [CheckoutAttemptStatus.PENDING, CheckoutAttemptStatus.OPEN] },
        expiresAt: { gt: new Date(now.getTime() - CHECKOUT_SETTLE_MS) },
      },
    });
    const account = await this.prisma.billingAccount.findUnique({ where: { userId } });
    if (!account) return open ? ('waiting' as const) : [];
    if (account.livemode !== this.stripe.livemode) throw new Error('billing account belongs to another Stripe environment');
    const live = async () => (await this.stripe.listSubscriptions(account.stripeCustomerId)).filter((s) => isLiveSubscription(s.status));
    // An incomplete subscription's first payment is still open: Stripe expires it within a day, or it becomes active.
    const renewing = (s: Stripe.Subscription) => s.status !== 'incomplete' && !subscriptionEnd(s).ending;
    let error: unknown;
    for (const s of (await live()).filter(renewing)) {
      // One that Stripe refuses never keeps the others renewing.
      await this.stripe.cancelAtPeriodEnd(s.id).catch((err: unknown) => (error ??= err));
    }
    const after = await live();
    if (after.some(renewing)) throw error ?? new Error('Stripe still shows a renewing subscription');
    if (open || after.some((s) => s.status === 'incomplete')) return 'waiting' as const;
    return after.map((s) => ({ id: s.id, endsAt: subscriptionEnd(s).endsAt ?? subscriptionEnd(s).periodEnd }));
  }

  private async failed(row: AfterDeathCancellation, held: { id: string; nextAttemptAt: Date }, now: Date, err: unknown): Promise<void> {
    const failures = row.failures + 1;
    const code = (err as { code?: string; type?: string } | null)?.code ?? (err as { type?: string } | null)?.type ?? errorCode(err);
    this.logger.error(`after_death_cancellation_failed user ${row.userId} failures ${failures} (code: ${code})`);
    const alertDue = failures >= ALERT_AFTER_FAILURES && (!row.alertedAt || now.getTime() - row.alertedAt.getTime() >= ALERT_EVERY_MS);
    const alerted = alertDue && (await this.alert(row, failures, code));
    await this.prisma.afterDeathCancellation
      .updateMany({
        where: held,
        data: {
          failures,
          failingSince: row.failingSince ?? now,
          nextAttemptAt: new Date(now.getTime() + Math.min(2 ** failures, 60) * MINUTE),
          ...(alerted && { alertedAt: now }),
        },
      })
      .catch(() => undefined); // database down: the lease lapses and it is tried again
  }

  /** At most one email a day per account while it keeps failing. References only. */
  private async alert(row: AfterDeathCancellation, failures: number, code: string): Promise<boolean> {
    if (!this.alertTo) {
      this.logger.warn(`after_death_cancellation_alert_not_configured user ${row.userId}: set OPS_ALERT_EMAIL`);
      return false;
    }
    const text = `For After operations alert\n\nA verified death's subscription cancellation keeps failing, so the subscription may renew.\n\nAccount: ${row.userId}\nRequested: ${row.requestedAt.toISOString()}\nFailed attempts: ${failures}\nLast error: ${code}\n\nIt is retried at least hourly. Check the account in Admin > Billing and in Stripe; if Stripe refuses it, set the subscription to cancel at the end of its period there.\n`;
    try {
      await this.email.send({
        kind: 'ops-alert',
        to: this.alertTo,
        subject: 'After-death subscription cancellation is failing',
        text,
        html: `<pre>${text.replace(/[<>&]/g, '')}</pre>`,
      });
      return true;
    } catch {
      this.logger.error(`after_death_cancellation_alert_failed user ${row.userId}`);
      return false;
    }
  }
}
