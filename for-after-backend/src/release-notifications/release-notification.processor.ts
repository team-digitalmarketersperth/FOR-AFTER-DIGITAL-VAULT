import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { DelayedError, type Job, UnrecoverableError, Worker } from 'bullmq';
import { isUUID } from 'class-validator';
import { DeadLetterService } from '../dead-letters/dead-letter.service.js';
import { maskEmail } from '../auth/dto/register.dto.js';
import { EmailProvider, EmailSendError } from '../email/email-provider.js';
import { messageReleased } from '../email/email-templates.js';
import { EmailConfig } from '../email/email.module.js';
import { withTimeout } from '../message-release/message-release-queue.service.js';
import { errorCode, PrismaService } from '../prisma/prisma.service.js';
import { GRANTABLE_STATUSES } from '../recipient-auth/recipient-auth.service.js';
import {
  type NotificationJobData,
  ReleaseNotificationQueue,
} from './release-notification-queue.service.js';

export type NotificationOutcome = 'sent' | 'already_sent' | 'stale';

/**
 * Readiness F: how long one worker owns a send. Longer than any provider call (EMAIL_SEND_TIMEOUT_MS, 10 s by
 * default) plus the SENT write, so only a crashed or frozen worker's claim ever expires.
 */
export const SEND_LEASE_MS = 5 * 60_000;

/**
 * Worker for the `email-delivery` queue. Re-reads PostgreSQL every time: sends
 * only for a released message (as eligibleGrant) and a row not already SENT, then records the
 * result. Transient provider errors are retried with backoff; permanent ones
 * (invalid address, unverified sender, …) fail at once and stay visible in
 * the admin failed-jobs view. A failed email never touches the release: the
 * Recipient can still sign in and read the message. Worker process only
 * (Phase 17B), with its reconciler.
 */
@Injectable()
export class ReleaseNotificationProcessor
  implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(ReleaseNotificationProcessor.name);
  private worker?: Worker<NotificationJobData>;
  private timer?: NodeJS.Timeout;
  private reconciling?: Promise<unknown>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: ReleaseNotificationQueue,
    private readonly email: EmailProvider,
    private readonly config: EmailConfig,
    private readonly deadLetters: DeadLetterService,
  ) {}

  async onModuleInit(): Promise<void> {
    const { queueName, connection } = this.queue.settings;
    this.worker = new Worker<NotificationJobData>(
      queueName,
      (job, token) => this.process(job, new Date(), token),
      { connection },
    );
    this.worker.on('error', (err) =>
      this.logger.error(`Email worker error (code: ${errorCode(err)})`),
    );
    // Exhausted or permanent → dead letter + one direct operator alert
    // (never through this queue, so a provider outage cannot loop).
    this.deadLetters.watch(this.worker, 'email-delivery');
    // Fail fast: a worker process that cannot reach queue Redis is useless.
    await withTimeout(this.worker.waitUntilReady());
    this.logger.log('email-delivery worker ready');
  }

  onApplicationBootstrap(): void {
    const tick = () => void (this.reconciling = this.reconcile());
    tick();
    this.timer = setInterval(tick, this.queue.settings.reconcileIntervalMs);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    // Waits for an active job and a running reconcile before Prisma closes.
    await this.worker?.close();
    await this.reconciling;
  }

  async reconcile(): Promise<void> {
    try {
      const queued = await this.queue.enqueueStale();
      if (queued) this.logger.log(`release_notification_reconciled ${queued}`);
    } catch (err) {
      this.logger.error(
        `release_notification_reconcile_error (code: ${errorCode(err)})`,
      );
    }
  }

  async process(job: Job<NotificationJobData>, now = new Date(), token?: string): Promise<NotificationOutcome> {
    const id = job.data?.notificationId;
    if (typeof id !== 'string' || !isUUID(id)) return 'stale';
    const row = await this.prisma.releaseNotification.findUnique({
      where: { id },
      select: {
        status: true,
        claimedAt: true,
        grant: {
          select: {
            recipientEmailNormalized: true,
            recipient: { select: { firstName: true } },
            message: { select: { status: true, deletedAt: true } },
          },
        },
      },
    });
    const to = row?.grant.recipientEmailNormalized;
    // Same rule as Recipient sign-in (eligibleGrant): never announce a message
    // the Recipient could not then open.
    const { status, deletedAt } = row?.grant.message ?? {};
    if (!row || !to || !status || deletedAt) return 'stale';
    if (!GRANTABLE_STATUSES.includes(status)) return 'stale';
    if (row.status === 'SENT') return 'already_sent';

    // Readiness F: claim the send (one conditional UPDATE). Graph has no idempotency key, so this is what stops two
    // workers, or a job BullMQ thought stalled, from sending the same email at once.
    const leaseFrom = new Date(now.getTime() - SEND_LEASE_MS);
    const claimed = await this.prisma.releaseNotification.updateMany({
      // Not SENT: PENDING, or FAILED being retried by an admin (the dead-letter retry reuses the row).
      where: { id, status: { not: 'SENT' }, OR: [{ claimedAt: null }, { claimedAt: { lte: leaseFrom } }] },
      data: { claimedAt: now },
    });
    if (!claimed.count) {
      const current = await this.prisma.releaseNotification.findUnique({ where: { id }, select: { status: true, claimedAt: true } });
      if (current?.status === 'SENT') return 'already_sent';
      if (!current?.claimedAt) return 'stale';
      // Another worker holds the send: come back when its lease ends (it will usually have recorded SENT by then).
      this.logger.log(`release_notification_send_in_progress notification ${id}`);
      if (!token) return 'stale';
      await job.moveToDelayed(current.claimedAt.getTime() + SEND_LEASE_MS, token);
      throw new DelayedError();
    }
    if (row.claimedAt) {
      // The previous holder never recorded an outcome (crash or freeze after the call?): sending again may duplicate.
      this.logger.warn(`release_notification_possible_duplicate notification ${id} (lease expired)`);
    }

    try {
      const { providerMessageId } = await this.email.send({
        kind: 'message-released',
        to,
        // Deduplicates a retry only where the provider honours it (Resend, 24 h).
        // Microsoft Graph has no idempotency key: an accepted send whose
        // response is lost, or a crash before SENT is recorded, can send twice.
        idempotencyKey: `release-notification/${id}`,
        ...messageReleased(
          this.config.settings.appBaseUrl,
          row.grant.recipient.firstName,
        ),
      });
      await this.prisma.releaseNotification.update({
        where: { id },
        data: {
          status: 'SENT',
          sentAt: new Date(),
          providerMessageId,
          attemptCount: { increment: 1 },
          lastErrorCode: null,
          failedAt: null,
        },
      });
      this.logger.log(
        `release_notification_sent notification ${id} to ${maskEmail(to)}`,
      );
      return 'sent';
    } catch (err) {
      const code = err instanceof EmailSendError ? err.code : 'unknown_error';
      const retryable = err instanceof EmailSendError ? err.retryable : true;
      const last =
        !retryable || job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      // A timeout may have been accepted by the provider: the retry can duplicate (at least once, never silently none).
      if (code === 'timeout') this.logger.warn(`release_notification_possible_duplicate notification ${id} (send timed out)`);
      else if (err instanceof EmailSendError && err.mayHaveBeenAccepted)
        this.logger.warn(`release_notification_possible_duplicate notification ${id} (connection lost mid-send)`);
      await this.prisma.releaseNotification.update({
        where: { id },
        data: {
          attemptCount: { increment: 1 },
          lastErrorCode: code,
          claimedAt: null, // the outcome is recorded: the retry may claim at once
          ...(last ? { status: 'FAILED' as const, failedAt: new Date() } : {}),
        },
      });
      // Safe category only: shown (sanitized) in the admin failed-jobs view;
      // `code` becomes the dead letter's errorCode.
      const failure = retryable
        ? new Error(`email_send_failed: ${code}`)
        : new UnrecoverableError(`email_send_failed: ${code}`);
      throw Object.assign(failure, { code });
    }
  }
}
