import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DelayedError, type Job, UnrecoverableError, Worker } from 'bullmq';
import { isUUID } from 'class-validator';
import { maskEmail } from '../auth/dto/register.dto.js';
import { DeadLetterService } from '../dead-letters/dead-letter.service.js';
import { EmailProvider, EmailSendError } from '../email/email-provider.js';
import { billingNotice, deceasedBillingNotice } from '../email/email-templates.js';
import { EmailConfig } from '../email/email.module.js';
import { BillingNoticeKind, BillingNoticeStatus } from '../generated/prisma/client.js';
import { withTimeout } from '../message-release/message-release-queue.service.js';
import { errorCode, PrismaService } from '../prisma/prisma.service.js';
import { SEND_LEASE_MS } from '../release-notifications/release-notification.processor.js';
import { eligibility } from './billing-notice-rules.js';
import { type BillingNoticeJobData, BillingNoticeQueue, onHold, onHoldSelect } from './billing-notice-queue.service.js';

export type BillingNoticeOutcome = 'sent' | 'already_sent' | 'suppressed' | 'stale';

/**
 * Worker for the `billing-notices` queue (worker process only). Every job re-reads PostgreSQL and the rules decide
 * again against the account's state now: a recovered, cancelled or obsolete notice is SUPPRESSED, never sent. A send
 * is claimed with a lease first (Graph has no idempotency key), as release notifications are. Exhausted or permanent
 * failures become dead letters with one operator alert.
 */
@Injectable()
export class BillingNoticeProcessor implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(BillingNoticeProcessor.name);
  private worker?: Worker<BillingNoticeJobData>;
  private timer?: NodeJS.Timeout;
  private reconciling?: Promise<unknown>;
  private readonly staff: string | null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: BillingNoticeQueue,
    private readonly email: EmailProvider,
    private readonly config: EmailConfig,
    private readonly deadLetters: DeadLetterService,
    env: ConfigService,
  ) {
    this.staff = env.get<string>('OPS_ALERT_EMAIL')?.trim() || null;
  }

  async onModuleInit(): Promise<void> {
    const { queueName, connection } = this.queue.settings;
    this.worker = new Worker<BillingNoticeJobData>(queueName, (job, token) => this.process(job, new Date(), token), { connection });
    this.worker.on('error', (err) => this.logger.error(`Billing notice worker error (code: ${errorCode(err)})`));
    this.deadLetters.watch(this.worker, 'billing-notice');
    await withTimeout(this.worker.waitUntilReady());
    this.logger.log('billing-notices worker ready');
  }

  onApplicationBootstrap(): void {
    const tick = () =>
      void (this.reconciling = this.queue.reconcile().then(({ planned }) => {
        if (planned) this.logger.log(`billing_notice_planned ${planned}`);
      }));
    tick();
    this.timer = setInterval(tick, this.queue.settings.reconcileIntervalMs);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.worker?.close();
    await this.reconciling;
  }

  private suppress(id: string, reason: string) {
    return this.prisma.billingNotice.updateMany({
      where: { id, status: { in: [BillingNoticeStatus.PENDING, BillingNoticeStatus.FAILED] } },
      data: { status: BillingNoticeStatus.SUPPRESSED, suppressedReason: reason, claimedAt: null },
    });
  }

  async process(job: Job<BillingNoticeJobData>, now = new Date(), token?: string): Promise<BillingNoticeOutcome> {
    const id = job.data?.noticeId;
    if (typeof id !== 'string' || !isUUID(id)) return 'stale';
    const row = await this.prisma.billingNotice.findUnique({
      where: { id },
      select: {
        kind: true,
        periodEnd: true,
        dueAt: true,
        createdAt: true,
        status: true,
        claimedAt: true,
        billingAccountId: true,
        billingAccount: {
          select: {
            subscriptionStatus: true,
            cancelAtPeriodEnd: true,
            plan: true,
            tier: true,
            currentPeriodEnd: true,
            graceEndsAt: true,
            stripePriceId: true,
            user: { select: { id: true, email: true, firstName: true, status: true, deletedAt: true, afterDeathCancellation: { select: onHoldSelect } } },
          },
        },
      },
    });
    if (!row) return 'stale';
    if (row.status === BillingNoticeStatus.SENT) return 'already_sent';
    if (row.status === BillingNoticeStatus.SUPPRESSED) return 'suppressed';
    const user = row.billingAccount.user;
    // Task 24: after a verified death the renewal is on hold for a staff decision, so the notice is not dropped: staff get it, never the
    // customer's address, a relative or a Trusted Contact.
    const deceased = user.status === 'PASSED';
    const to = deceased ? this.staff : user.email;
    if (user.deletedAt || (!deceased && user.status !== 'ACTIVE') || !to) {
      if (!to) this.logger.error(`billing_notice_no_staff_address notice ${id}: set OPS_ALERT_EMAIL`);
      await this.suppress(id, to ? 'account_inactive' : 'no_staff_address');
      return 'suppressed';
    }
    const siblings = await this.prisma.billingNotice.findMany({
      where: {
        billingAccountId: row.billingAccountId,
        periodEnd: row.periodEnd,
        kind: { in: [BillingNoticeKind.PAYMENT_FAILED, BillingNoticeKind.CANCELLED_NONPAYMENT] },
        status: BillingNoticeStatus.SENT,
      },
      select: { kind: true, sentAt: true },
    });
    const sentAt = (k: BillingNoticeKind) => siblings.find((s) => s.kind === k)?.sentAt ?? null;
    const verdict = eligibility(
      row,
      { ...row.billingAccount, onHold: onHold(user.afterDeathCancellation) },
      { failureSentAt: sentAt(BillingNoticeKind.PAYMENT_FAILED), cancellationSentAt: sentAt(BillingNoticeKind.CANCELLED_NONPAYMENT) },
      now,
      this.queue.noticeSettings,
    );
    if (!verdict.send) {
      if (verdict.reason === 'not_due') return 'stale'; // the reconciler queues it again when due
      await this.suppress(id, verdict.reason);
      this.logger.log(`billing_notice_suppressed notice ${id} kind ${row.kind} reason ${verdict.reason}`);
      return 'suppressed';
    }

    // Claim the send (as ReleaseNotificationProcessor): stops two workers, or a stalled job's retry, sending together.
    const leaseFrom = new Date(now.getTime() - SEND_LEASE_MS);
    const claimed = await this.prisma.billingNotice.updateMany({
      where: {
        id,
        status: { in: [BillingNoticeStatus.PENDING, BillingNoticeStatus.FAILED] },
        OR: [{ claimedAt: null }, { claimedAt: { lte: leaseFrom } }],
      },
      data: { claimedAt: now },
    });
    if (!claimed.count) {
      const current = await this.prisma.billingNotice.findUnique({ where: { id }, select: { status: true, claimedAt: true } });
      if (current?.status === BillingNoticeStatus.SENT) return 'already_sent';
      if (!current?.claimedAt || !token) return 'stale';
      this.logger.log(`billing_notice_send_in_progress notice ${id}`);
      await job.moveToDelayed(current.claimedAt.getTime() + SEND_LEASE_MS, token);
      throw new DelayedError();
    }
    if (row.claimedAt) this.logger.warn(`billing_notice_possible_duplicate notice ${id} (lease expired)`);

    try {
      const notice = billingNotice(row.kind, {
        appBaseUrl: this.config.settings.appBaseUrl,
        firstName: user.firstName,
        graceEndsAt: row.billingAccount.graceEndsAt,
        renewal: { at: row.periodEnd, tier: row.billingAccount.tier, interval: row.billingAccount.plan },
        price: this.queue.noticeSettings.priceIncrease,
      });
      const { providerMessageId } = await this.email.send({
        kind: deceased ? 'ops-alert' : 'billing-notice',
        to,
        idempotencyKey: `billing-notice/${id}`,
        ...(deceased ? deceasedBillingNotice(user.id, notice.subject, row.periodEnd) : notice),
      });
      await this.prisma.billingNotice.update({
        where: { id },
        data: {
          status: BillingNoticeStatus.SENT,
          sentAt: new Date(),
          providerMessageId,
          attemptCount: { increment: 1 },
          lastErrorCode: null,
          failedAt: null,
        },
      });
      this.logger.log(`billing_notice_sent notice ${id} kind ${row.kind} to ${maskEmail(to)}`);
      return 'sent';
    } catch (err) {
      const code = err instanceof EmailSendError ? err.code : 'unknown_error';
      const retryable = err instanceof EmailSendError ? err.retryable : true;
      const last = !retryable || job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      // A timeout or a connection lost mid-send may have been accepted: the retry can duplicate (at least once).
      if (code === 'timeout' || (err instanceof EmailSendError && err.mayHaveBeenAccepted)) {
        this.logger.warn(`billing_notice_possible_duplicate notice ${id} (${code})`);
      }
      await this.prisma.billingNotice.update({
        where: { id },
        data: {
          attemptCount: { increment: 1 },
          lastErrorCode: code,
          claimedAt: null,
          ...(last ? { status: BillingNoticeStatus.FAILED, failedAt: new Date() } : {}),
        },
      });
      const failure = retryable ? new Error(`email_send_failed: ${code}`) : new UnrecoverableError(`email_send_failed: ${code}`);
      throw Object.assign(failure, { code });
    }
  }
}
