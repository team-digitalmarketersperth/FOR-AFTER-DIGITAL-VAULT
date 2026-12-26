import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { BillingNoticeKind, BillingNoticeStatus, type Prisma } from '../generated/prisma/client.js';
import { withTimeout } from '../message-release/message-release-queue.service.js';
import { errorCode, PrismaService } from '../prisma/prisma.service.js';
import { emailQueueSettings } from '../release-notifications/release-notification-queue.service.js';
import {
  LATE_LIMIT_MS,
  needsRecoveryNotice,
  type NoticeAccount,
  type NoticeRow,
  type NoticeSettings,
  parsePriceIncrease,
  planForGrace,
  planPriceIncrease,
  planRenewal,
  planRetention,
  RENEWAL_REMINDERS,
  RETENTION_MS,
} from './billing-notice-rules.js';

export type BillingNoticeJobData = { noticeId: string };
export const billingNoticeJobId = (id: string) => `billing-notice-${id}`;

// Keyset batch for every scan: bounded reads, no account skipped within a pass.
export const BILLING_NOTICE_BATCH = 200;
// Recovery is looked for this long after a failure notice was sent (Stripe retries end well within it).
const RECOVERY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Task 24: the renewal waits for a staff decision (AfterDeathCancellationService closes the request otherwise). */
const ON_HOLD = { confirmedAt: null, renewalCancelledAt: null, NOT: { heldSubscriptionIds: { isEmpty: true } } } satisfies Prisma.AfterDeathCancellationWhereInput;
export const onHoldSelect = { confirmedAt: true, renewalCancelledAt: true, heldSubscriptionIds: true } satisfies Prisma.AfterDeathCancellationSelect;
export const onHold = (r: Prisma.AfterDeathCancellationGetPayload<{ select: typeof onHoldSelect }> | null) =>
  !!r && !r.confirmedAt && !r.renewalCancelledAt && r.heldSubscriptionIds.length > 0;

/**
 * Step 3 billing emails, producer side. PostgreSQL (BillingNotice) is the source of truth and the outbox: rows are
 * planned from each account's stored billing state (BillingService.sync keeps it equal to Stripe's, webhooks and the
 * reconciler alike), so missed, duplicate or out-of-order Stripe events converge on the same rows. Jobs carry the row
 * id only, with a job id derived from it: enqueueing twice never makes a second job.
 */
@Injectable()
export class BillingNoticeQueue implements OnModuleDestroy {
  private readonly logger = new Logger(BillingNoticeQueue.name);
  readonly settings: ReturnType<typeof emailQueueSettings>;
  readonly queue: Queue<BillingNoticeJobData>;
  readonly noticeSettings: NoticeSettings;

  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    this.settings = { ...emailQueueSettings(config), queueName: config.get<string>('BILLING_NOTICE_QUEUE_NAME') || 'billing-notices' };
    this.noticeSettings = {
      priceIncrease: parsePriceIncrease(config.get<string>('BILLING_PRICE_INCREASE')),
      retention: config.get<string>('RETENTION_NOTICES_ENABLED') === 'true',
    };
    this.queue = new Queue<BillingNoticeJobData>(this.settings.queueName, { connection: this.settings.connection });
    this.queue.on('error', (err) => this.logger.error(`billing_notice_queue_error (code: ${errorCode(err)})`));
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }

  private add(noticeId: string) {
    return withTimeout(
      this.queue.add(
        'billing-notice',
        { noticeId },
        {
          jobId: billingNoticeJobId(noticeId),
          attempts: this.settings.attempts,
          backoff: { type: 'exponential', delay: this.settings.backoffMs },
          removeOnComplete: { age: 24 * 3600, count: 1000 },
          removeOnFail: { age: 7 * 24 * 3600, count: 1000 },
        },
      ),
    );
  }

  /** Admin dead-letter retry: a fresh job for the same row (the worker re-checks everything). */
  async requeue(noticeId: string): Promise<void> {
    await withTimeout(this.queue.remove(billingNoticeJobId(noticeId)));
    await this.add(noticeId);
  }

  /** One pass: plan rows for accounts in grace, recovered renewals and coming renewals, then queue what is due. Never throws. */
  async reconcile(now = new Date()): Promise<{ planned: number; queued: number }> {
    let planned = 0;
    let queued = 0;
    try {
      planned += await this.planGrace(now);
      planned += await this.planRecoveries(now);
      planned += await this.planRenewals(now);
      planned += await this.planPriceIncreases(now);
      planned += await this.planRetentions(now);
      queued = await this.enqueueDue(now);
    } catch (err) {
      this.logger.error(`billing_notice_reconcile_error (code: ${errorCode(err)})`);
    }
    return { planned, queued };
  }

  /** Accounts in (or just past) renewal grace. Unique (account, kind, renewal): planning again creates nothing. */
  async planGrace(now: Date): Promise<number> {
    let created = 0;
    let after: string | undefined;
    for (;;) {
      const accounts = await this.prisma.billingAccount.findMany({
        where: {
          graceEndsAt: { gt: new Date(now.getTime() - LATE_LIMIT_MS) },
          currentPeriodEnd: { not: null },
          ...(after ? { id: { gt: after } } : {}),
        },
        orderBy: { id: 'asc' },
        take: BILLING_NOTICE_BATCH,
        select: { id: true, subscriptionStatus: true, cancelAtPeriodEnd: true, currentPeriodEnd: true, graceEndsAt: true },
      });
      const data = accounts.flatMap((a) => planForGrace(a, now).map((r) => ({ ...r, billingAccountId: a.id })));
      if (data.length) created += (await this.prisma.billingNotice.createMany({ data, skipDuplicates: true })).count;
      if (accounts.length < BILLING_NOTICE_BATCH) return created;
      after = accounts[accounts.length - 1].id;
    }
  }

  /** A sent failure notice whose renewal has since been paid: one recovery notice for it. */
  async planRecoveries(now: Date): Promise<number> {
    let created = 0;
    let after: string | undefined;
    for (;;) {
      const failures = await this.prisma.billingNotice.findMany({
        where: {
          kind: BillingNoticeKind.PAYMENT_FAILED,
          status: BillingNoticeStatus.SENT,
          sentAt: { gt: new Date(now.getTime() - RECOVERY_WINDOW_MS) },
          billingAccount: { graceEndsAt: null },
          ...(after ? { id: { gt: after } } : {}),
        },
        orderBy: { id: 'asc' },
        take: BILLING_NOTICE_BATCH,
        select: {
          id: true,
          billingAccountId: true,
          periodEnd: true,
          billingAccount: { select: { subscriptionStatus: true, cancelAtPeriodEnd: true, currentPeriodEnd: true, graceEndsAt: true } },
        },
      });
      const data = failures
        .filter((f) => needsRecoveryNotice(f.billingAccount, f.periodEnd))
        .map((f) => ({ billingAccountId: f.billingAccountId, kind: BillingNoticeKind.PAYMENT_RECOVERED, periodEnd: f.periodEnd, dueAt: now }));
      if (data.length) created += (await this.prisma.billingNotice.createMany({ data, skipDuplicates: true })).count;
      if (failures.length < BILLING_NOTICE_BATCH) return created;
      after = failures[failures.length - 1].id;
    }
  }

  /** Task 24: subscriptions that renew within the longest reminder time. */
  planRenewals(now: Date): Promise<number> {
    return this.planAccounts(
      {
        subscriptionStatus: 'active',
        OR: [{ cancelAtPeriodEnd: false }, { user: { afterDeathCancellation: ON_HOLD } }],
        currentPeriodEnd: { gt: now, lte: new Date(now.getTime() + RENEWAL_REMINDERS[0].before) },
      },
      (a) => planRenewal(a, now),
    );
  }

  /** Task 24: everyone still renewing at the old price, once, at least 30 days before the new one. */
  async planPriceIncreases(now: Date): Promise<number> {
    const p = this.noticeSettings.priceIncrease;
    if (!p) return 0;
    return this.planAccounts(
      {
        stripePriceId: p.priceId,
        subscriptionStatus: 'active',
        cancelAtPeriodEnd: false,
        billingNotices: { none: { kind: BillingNoticeKind.PRICE_INCREASE, periodEnd: p.from } },
      },
      (a) => planPriceIncrease(a, p, now),
    );
  }

  /** Task 24: paid plans that ended within the read-only time. */
  async planRetentions(now: Date): Promise<number> {
    if (!this.noticeSettings.retention) return 0;
    return this.planAccounts({ currentPeriodEnd: { gt: new Date(now.getTime() - RETENTION_MS), lte: now } }, (a) => planRetention(a, now));
  }

  private async planAccounts(
    where: Prisma.BillingAccountWhereInput,
    plan: (a: NoticeAccount) => Omit<NoticeRow, 'createdAt'>[],
  ): Promise<number> {
    let created = 0;
    let after: string | undefined;
    for (;;) {
      const accounts = await this.prisma.billingAccount.findMany({
        where: {
          ...where,
          ...(after ? { id: { gt: after } } : {}),
        },
        orderBy: { id: 'asc' },
        take: BILLING_NOTICE_BATCH,
        select: { id: true, subscriptionStatus: true, cancelAtPeriodEnd: true, currentPeriodEnd: true, graceEndsAt: true, stripePriceId: true, user: { select: { afterDeathCancellation: { select: onHoldSelect } } } },
      });
      const data = accounts.flatMap((a) => plan({ ...a, onHold: onHold(a.user.afterDeathCancellation) }).map((r) => ({ ...r, billingAccountId: a.id })));
      if (data.length) created += (await this.prisma.billingNotice.createMany({ data, skipDuplicates: true })).count;
      if (accounts.length < BILLING_NOTICE_BATCH) return created;
      after = accounts[accounts.length - 1].id;
    }
  }

  /** Due PENDING rows. A row already queued keeps its job (same job id); a finished job's row is SENT or SUPPRESSED. */
  async enqueueDue(now: Date): Promise<number> {
    let queued = 0;
    let after: string | undefined;
    for (;;) {
      const rows = await this.prisma.billingNotice.findMany({
        where: { status: BillingNoticeStatus.PENDING, dueAt: { lte: now }, ...(after ? { id: { gt: after } } : {}) },
        orderBy: { id: 'asc' },
        take: BILLING_NOTICE_BATCH,
        select: { id: true },
      });
      for (const { id } of rows) {
        try {
          await this.add(id);
          queued++;
        } catch (err) {
          this.logger.warn(`billing_notice_queue_add_failed notice ${id} (code: ${errorCode(err)}); the next pass retries`);
        }
      }
      if (rows.length < BILLING_NOTICE_BATCH) return queued;
      after = rows[rows.length - 1].id;
    }
  }
}
