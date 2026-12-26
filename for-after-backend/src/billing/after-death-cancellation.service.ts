import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type Stripe from 'stripe';
import { writeAuditLog } from '../audit/audit-log.service.js';
import { EmailProvider } from '../email/email-provider.js';
import {
  AuditActorType,
  AuditEventType,
  CheckoutAttemptStatus,
  MessageStatus,
  ReleaseTriggerType,
  type AfterDeathCancellation,
} from '../generated/prisma/client.js';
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
// Scheduled messages are still to go out, so staff can still approve the renewal on hold. A release or a decision asks
// for the next look itself; this is for what else changes: a held message, a renewal that went through or failed.
// shortcut: BATCH per run, so about 600 such accounts per instance are looked at on time; raise BATCH beyond that.
const RELEASES_WAIT_MS = 60 * MINUTE;
// Whatever keeps a message from going out (also what no failure is recorded for), this long overdue it no longer counts.
const RELEASE_OVERDUE_MS = 3 * 24 * 60 * MINUTE;
// A payment accepted just before a Checkout session expired can still create its subscription.
const CHECKOUT_SETTLE_MS = 10 * MINUTE;
// Retries after 2, 4, 8, 16 … 60 minutes: the first alert comes after about half an hour of failures.
const ALERT_AFTER_FAILURES = 5;
const ALERT_EVERY_MS = 24 * 60 * MINUTE;

const renewsAt = (s: Stripe.Subscription) => (subscriptionEnd(s).periodEnd ?? 0) * 1000;

/** What the next renewal costs by the plan's own price; nothing when a discount or a price without an amount makes it uncertain. */
const listedPrice = (s: Stripe.Subscription) => {
  const cents = s.items.data.map((i) => (i.price.unit_amount ?? NaN) * (i.quantity ?? 1)).reduce((a, b) => a + b, 0);
  const known = Number.isInteger(cents) && !s.discounts?.length;
  return { renewalAmountCents: known ? cents : null, renewalCurrency: known ? s.items.data[0].price.currency : null };
};

/**
 * After-death policy (docs/billing.md §7): after a verified death the subscription is set to end with its paid period, so
 * Stripe makes no renewal invoice and no charge. Staff may approve one renewal at a time (AfterDeathCaseService), and only
 * while a finite scheduled message is still to be released. Unpaid invoices are paused for review. Runs whenever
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
      const outcome = await this.settle(row, now);
      if (!Array.isArray(outcome)) {
        await this.prisma.afterDeathCancellation.updateMany({
          where: held,
          data: { nextAttemptAt: new Date(now.getTime() + (outcome === 'held' ? RELEASES_WAIT_MS : WAIT_MS)), failures: 0, failingSince: null, alertedAt: null },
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
   * Leaves the Customer with nothing that will renew unless staff approved it, then reads Stripe again: only what Stripe
   * shows counts. Returns the subscriptions still running to their end, 'held' while staff can still approve a renewal, or
   * 'waiting' while a purchase may still complete. One already set to end by the Customer is left alone.
   */
  private async settle(row: AfterDeathCancellation, now: Date) {
    const { userId } = row;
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
    const subs = await live();
    // A refused pause (a missing key permission) is retried and alerted, but never keeps the subscription renewing.
    let pauseError: unknown;
    await this.pauseCollection(row, subs, now).catch((err: unknown) => (pauseError = err));
    const ended = subs.filter((s) => row.heldSubscriptionIds.includes(s.id) && s.cancel_at_period_end);
    // Unpaid past its grace: nothing can be sent, so a renewal has nothing to keep going.
    const lapsed = !!account.graceEndsAt && account.graceEndsAt <= now;
    const wanted = !row.renewalCancelledAt && !lapsed && (await this.releasesLeft(userId, now));
    // Exactly the renewal staff approved, of the one subscription they saw. The next period end is a new decision.
    const approved = (s: Stripe.Subscription) =>
      wanted && s.id === account.stripeSubscriptionId && !s.pause_collection && !!row.renewalApprovedFor && renewsAt(s) === row.renewalApprovedFor.getTime();
    const toHold = subs.filter((s) => renewing(s) && !approved(s));
    const fresh = toHold.filter((s) => !row.heldSubscriptionIds.includes(s.id));
    const current = subs.find((s) => s.id === account.stripeSubscriptionId);
    // Written before Stripe is asked, so a crash in between never makes our own hold look like the Customer's cancellation.
    row.heldSubscriptionIds.push(...fresh.map((s) => s.id));
    await this.prisma.afterDeathCancellation.update({
      where: { id: row.id },
      data: { heldSubscriptionIds: row.heldSubscriptionIds, ...(current && listedPrice(current)) },
    });
    let error: unknown;
    for (const s of toHold) {
      // One that Stripe refuses never keeps the others renewing.
      await this.stripe.cancelAtPeriodEnd(s.id).catch((err: unknown) => (error ??= err));
    }
    for (const s of ended.filter(approved)) await this.stripe.resumeRenewal(s.id).catch((err: unknown) => (error ??= err));
    const after = await live();
    if (after.some((s) => renewing(s) && !approved(s))) throw error ?? new Error('Stripe still shows a renewing subscription');
    if (after.some((s) => approved(s) && !renewing(s) && row.heldSubscriptionIds.includes(s.id))) {
      throw error ?? new Error('Stripe has not resumed the approved renewal');
    }
    if (wanted && fresh.length) {
      const date = current && renewsAt(current);
      await this.alert(
        row,
        'Renewal on hold after a verified death',
        `The plan will not renew by itself after this verified death, and dated messages are still to be sent.\n\nAccount: ${userId}\nPaid until: ${date ? new Date(date).toISOString() : 'see Stripe'}\n\nMessages dated after that are not sent unless the renewal is approved in time. In Admin > Death verification, open the case: verify who has legal authority for this customer, share the billing information they may have, and record the decision. This email is not permission to charge the saved card.`,
      );
    }
    if (pauseError) throw pauseError;
    if (open || after.some((s) => s.status === 'incomplete')) return 'waiting' as const;
    if (wanted && after.some((s) => row.heldSubscriptionIds.includes(s.id))) return 'held' as const;
    return after.map((s) => ({ id: s.id, endsAt: subscriptionEnd(s).endsAt ?? subscriptionEnd(s).periodEnd }));
  }

  /**
   * Messages that will still be released by themselves. Released = committed in PostgreSQL with the Recipients' access;
   * email delivery never counts. Not counted, so they can't keep charging: held or failed ones, ones days
   * overdue, ones with nobody left to receive them, after-death timings (never released), and yearly ones without a last year.
   */
  async releasesLeft(userId: string, now: Date): Promise<boolean> {
    const recipient = { deletedAt: null };
    const due = { gt: new Date(now.getTime() - RELEASE_OVERDUE_MS) };
    return !!(await this.prisma.message.findFirst({
      where: {
        ownerUserId: userId,
        status: MessageStatus.SCHEDULED,
        deletedAt: null,
        schedule: { releaseBlockedAt: null },
        OR: [
          {
            schedule: {
              OR: [
                { triggerType: ReleaseTriggerType.NOW, createdAt: due },
                { triggerType: { in: [ReleaseTriggerType.FIXED_DATE, ReleaseTriggerType.CUSTOM_EVENT] }, scheduledFor: due },
              ],
            },
            recipients: { some: { recipient } },
          },
          { schedule: { lastYear: { not: null } }, recipientReleases: { some: { releasedAt: null, failedAt: null, dueAt: due, recipient } } },
        ],
      },
      select: { id: true },
    }));
  }

  /** Each unpaid invoice once: a reviewer who resumes it in Stripe is never overruled. Nothing is voided or waived. */
  private async pauseCollection(row: AfterDeathCancellation, subs: Stripe.Subscription[], now: Date): Promise<void> {
    for (const s of subs.filter((x) => x.status !== 'incomplete')) {
      const unpaid = s.status === 'past_due' || s.status === 'unpaid' ? await this.stripe.openInvoices(s.id) : [];
      // A renewal that began just before the hold is charged about an hour later, unless it is the one staff approved.
      const approved = !!row.renewalApprovedFor && s.items.data.some((i) => i.current_period_start * 1000 === row.renewalApprovedFor!.getTime());
      if (!approved) unpaid.push(...(await this.stripe.draftRenewals(s.id)));
      const ids = unpaid.map((i) => i.id!).filter((id) => !row.pausedInvoiceIds.includes(id));
      if (!ids.length) continue;
      await this.stripe.pauseCollection(s.id);
      for (const id of ids) await this.stripe.pauseInvoice(id);
      row.pausedInvoiceIds.push(...ids);
      await this.prisma.$transaction(async (tx) => {
        await tx.afterDeathCancellation.update({
          where: { id: row.id },
          data: { pausedInvoiceIds: row.pausedInvoiceIds, collectionPausedAt: row.collectionPausedAt ?? now },
        });
        await writeAuditLog(tx, {
          eventType: AuditEventType.AFTER_DEATH_COLLECTION_PAUSED,
          actor: { type: AuditActorType.SYSTEM, userId: null },
          subjectType: 'User',
          subjectId: row.userId,
          metadata: { subscriptionReference: s.id, invoiceReferences: ids.join(',') },
        });
      });
      this.logger.warn(`after_death_collection_paused user ${row.userId} invoices ${ids.length}`);
      await this.alert(
        row,
        'Unpaid invoice needs review after a verified death',
        `Collection of ${ids.length} unpaid invoice(s) was paused after a verified death.\n\nAccount: ${row.userId}\nSubscription: ${s.id}\n\nNothing was waived. Review it in Stripe and decide whether to resume, correct or write it off. Do not ask relatives, recipients or trusted contacts to pay.`,
      );
    }
  }

  private async failed(row: AfterDeathCancellation, held: { id: string; nextAttemptAt: Date }, now: Date, err: unknown): Promise<void> {
    const failures = row.failures + 1;
    const code = (err as { code?: string; type?: string } | null)?.code ?? (err as { type?: string } | null)?.type ?? errorCode(err);
    this.logger.error(`after_death_cancellation_failed user ${row.userId} failures ${failures} (code: ${code})`);
    const alertDue = failures >= ALERT_AFTER_FAILURES && (!row.alertedAt || now.getTime() - row.alertedAt.getTime() >= ALERT_EVERY_MS);
    const alerted = alertDue && (await this.alert(
      row,
      'After-death subscription cancellation is failing',
      `A verified death's subscription cancellation keeps failing, so the subscription may renew.\n\nAccount: ${row.userId}\nRequested: ${row.requestedAt.toISOString()}\nFailed attempts: ${failures}\nLast error: ${code}\n\nIt is retried at least hourly. Check the account in Admin > Billing and in Stripe; if Stripe refuses it, set the subscription to cancel at the end of its period there.`,
    ));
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

  /** References only. A failing cancellation sends at most one a day. */
  private async alert(row: AfterDeathCancellation, subject: string, body: string): Promise<boolean> {
    if (!this.alertTo) {
      this.logger.warn(`after_death_cancellation_alert_not_configured user ${row.userId}: set OPS_ALERT_EMAIL`);
      return false;
    }
    const text = `For After operations alert\n\n${body}\n`;
    try {
      await this.email.send({
        kind: 'ops-alert',
        to: this.alertTo,
        subject,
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
