import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DeathVerificationCaseStatus,
  MessageStatus,
  Prisma,
  ReleaseTriggerType,
} from '../generated/prisma/client.js';
import { emailKey } from '../auth/dto/register.dto.js';
import { accessInputsSelect, billingAccessPolicy, type BillingPolicy, paidCoverage } from '../billing/billing-access.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { stripPhone } from '../recipients/dto/create-recipient.dto.js';
import { isRecurring, nextOccurrence } from './recipient-occurrences.js';

export type ReleaseOutcome =
  | {
      result: 'released';
      triggerType: ReleaseTriggerType;
      scheduledFor: Date;
      grants: number;
    }
  // Phase 16: one Recipient's yearly occurrence; the Message stays SCHEDULED.
  | {
      result: 'occurrence_released';
      triggerType: ReleaseTriggerType;
      scheduledFor: Date;
      grants: number;
      next: Date | null;
    }
  | { result: 'already_released' }
  // The job no longer matches PostgreSQL (unscheduled, deleted, trigger changed).
  | { result: 'stale'; reason: string }
  // Rescheduled later, or the job fired early: run again at dueAt.
  | { result: 'not_due'; dueAt: Date }
  // Valid schedule, but releasing now would break a rule: stays SCHEDULED.
  | { result: 'blocked'; reason: string };

const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

/**
 * When a scheduled Message may release as a whole, or null if its trigger
 * cannot run that way: FIXED_DATE / CUSTOM_EVENT → scheduledFor (Step 12,
 * Phase 16). NOW → the moment it was scheduled. ON_DEATH / AFTER_DEATH → the
 * activation dueAt, only if the activation matches the trigger and its case
 * is VERIFIED (Step 15); activations are no longer created, so these
 * are never released (docs/billing.md §7). Recurring triggers release per Recipient instead
 * (releaseOccurrence), never here.
 */
export const releaseDueAt = (
  schedule: {
    triggerType: ReleaseTriggerType;
    scheduledFor: Date | null;
    afterDeathDays: number | null;
    createdAt?: Date;
  },
  activation: {
    triggerType: ReleaseTriggerType;
    dueAt: Date;
    deathVerificationCase: { status: DeathVerificationCaseStatus };
  } | null,
): Date | null => {
  switch (schedule.triggerType) {
    case ReleaseTriggerType.FIXED_DATE:
    case ReleaseTriggerType.CUSTOM_EVENT:
      return schedule.scheduledFor;
    case ReleaseTriggerType.NOW:
      return schedule.createdAt ?? null;
    case ReleaseTriggerType.ON_DEATH:
    case ReleaseTriggerType.AFTER_DEATH:
      if (
        !activation ||
        activation.triggerType !== schedule.triggerType ||
        activation.deathVerificationCase.status !==
          DeathVerificationCaseStatus.VERIFIED ||
        (schedule.triggerType === ReleaseTriggerType.AFTER_DEATH &&
          schedule.afterDeathDays == null)
      ) {
        return null;
      }
      return activation.dueAt;
    default:
      return null;
  }
};

/**
 * The name a Recipient sees a released Message is from: "First Last" as the
 * Customer has it now, whitespace collapsed; null when neither is set.
 */
export const senderDisplayName = (owner: {
  firstName: string | null;
  lastName: string | null;
}) =>
  [owner.firstName, owner.lastName]
    .map((part) => part?.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ') || null;

/**
 * One RecipientMessageAccessGrant per live assigned Recipient (or just
 * `recipientId`), snapshotting contact details and the sender's display name
 * (never notes, birthday or relationship, nor any other Customer data).
 * Idempotent: existing (release, recipient) pairs are skipped, so a retry or a
 * later recurring year never rewrites a snapshot. Runs inside the caller's
 * transaction; also used by the backfill script. Returns grants created.
 */
export const createAccessGrants = async (
  tx: Prisma.TransactionClient,
  release: { id: string; messageId: string },
  recipientId?: string,
): Promise<number> => {
  const assigned = await tx.messageRecipient.findMany({
    where: {
      messageId: release.messageId,
      recipient: { deletedAt: null },
      ...(recipientId ? { recipientId } : {}),
    },
    select: {
      recipientId: true,
      recipient: { select: { email: true, mobile: true } },
    },
  });
  const { owner } = await tx.message.findUniqueOrThrow({
    where: { id: release.messageId },
    select: { owner: { select: { firstName: true, lastName: true } } },
  });
  const senderDisplayNameSnapshot = senderDisplayName(owner);
  const { count } = await tx.recipientMessageAccessGrant.createMany({
    data: assigned.map(({ recipientId, recipient }) => ({
      messageReleaseId: release.id,
      messageId: release.messageId,
      recipientId,
      // A mobile-only Recipient signs in by SMS; a contactless one cannot
      // sign in. Mobiles are E.164 (older, typed ones are only de-formatted).
      recipientEmailNormalized: emailKey(recipient.email ?? '') || null,
      recipientMobileNormalized: stripPhone(recipient.mobile ?? '') || null,
      senderDisplayNameSnapshot,
    })),
    skipDuplicates: true,
  });
  return count;
};

/**
 * Executes a due release: SCHEDULED → RELEASED plus one
 * MessageRelease row and its Recipient access grants, atomically. PostgreSQL decides everything; a queue job
 * is only a hint to check. Nothing is delivered or sent here. Database errors
 * are thrown so the job is retried.
 */
export const RELEASE_BLOCKED_NO_RECIPIENTS = 'NO_LIVE_RECIPIENTS';
/** Task 24: it came due after the owner's paid coverage ended. Held until the owner chooses a new time, never sent late. */
export const RELEASE_BLOCKED_PLAN_ENDED = 'PLAN_ENDED';
/** Task 24: every retry failed for RELEASE_FAILED_AFTER_MS. Held for review; an admin's dead-letter retry can still release it. */
export const RELEASE_BLOCKED_FAILED = 'RELEASE_FAILED';
/** Task 24: the death was verified under the earlier rule, which stopped it for good (set by the migration only). Never released by the app. */
export const RELEASE_BLOCKED_DEATH_REVIEW = 'DEATH_REVIEW';
/** Task 24: a person with verified legal authority asked to stop this delivery. Never released by the app. */
export const RELEASE_BLOCKED_STOP_APPROVED = 'STOP_APPROVED';
const STAFF_HOLDS: Record<string, string> = {
  [RELEASE_BLOCKED_DEATH_REVIEW]: 'held for review after a verified death',
  [RELEASE_BLOCKED_STOP_APPROVED]: 'stopped by an approved request',
};
export const RELEASE_FAILED_AFTER_MS = 24 * 60 * 60 * 1000;

/** After a verified death an approved renewal lapses once nothing is left to release: look at it now, before it can renew. */
const checkAfterDeath = (tx: Prisma.TransactionClient, messageId: string, now: Date) =>
  tx.afterDeathCancellation.updateMany({
    where: { confirmedAt: null, user: { messages: { some: { id: messageId } } } },
    data: { nextAttemptAt: now },
  });

@Injectable()
export class MessageReleaseService {
  private readonly accessPolicy: BillingPolicy;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    this.accessPolicy = billingAccessPolicy((key) => config.get<string>(key));
  }

  private coverage(owner: Prisma.UserGetPayload<{ select: typeof accessInputsSelect }>, now: Date) {
    return paidCoverage({ userCreatedAt: owner.createdAt, trial: owner.trial, account: owner.billingAccount }, this.accessPolicy, now);
  }

  /**
   * A job used up its retries. The reconciler keeps trying for a day, then the release is held for review: a permanent
   * failure must not keep a verified customer's subscription renewing. True once held. A database outage records nothing.
   */
  async recordFailure(messageId: string, occurrenceId?: string, now = new Date()): Promise<boolean> {
    const longAgo = { lte: new Date(now.getTime() - RELEASE_FAILED_AFTER_MS) };
    if (occurrenceId) {
      const pending = { id: occurrenceId, releasedAt: null, failedAt: null };
      await this.prisma.messageRecipientRelease.updateMany({ where: { ...pending, failingSince: null }, data: { failingSince: now } });
      return !!(await this.prisma.messageRecipientRelease.updateMany({ where: { ...pending, failingSince: longAgo }, data: { failedAt: now } })).count;
    }
    const pending = { messageId, releaseBlockedAt: null };
    await this.prisma.messageSchedule.updateMany({ where: { ...pending, releaseFailingSince: null }, data: { releaseFailingSince: now } });
    return !!(
      await this.prisma.messageSchedule.updateMany({
        where: { ...pending, releaseFailingSince: longAgo },
        data: { releaseBlockedAt: now, releaseBlockedReason: RELEASE_BLOCKED_FAILED },
      })
    ).count;
  }

  async release(messageId: string, now = new Date()): Promise<ReleaseOutcome> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Row lock without a write. Unschedule and schedule PATCH lock the same
        // row, so they wait for this transaction (and it for them), and the
        // reads below see their committed result.
        const [locked] = await tx.$queryRaw<{ status: MessageStatus }[]>`
          SELECT status FROM "Message"
          WHERE id = ${messageId}::uuid AND "deletedAt" IS NULL
          FOR UPDATE`;
        if (locked?.status === MessageStatus.RELEASED) {
          return { result: 'already_released' };
        }
        if (locked?.status !== MessageStatus.SCHEDULED) {
          return {
            result: 'stale',
            reason: locked ? `status ${locked.status}` : 'message not found',
          };
        }

        const message = await tx.message.findUniqueOrThrow({
          where: { id: messageId },
          select: {
            schedule: {
              select: {
                triggerType: true,
                scheduledFor: true,
                afterDeathDays: true,
                createdAt: true,
                releaseBlockedReason: true,
              },
            },
            owner: { select: accessInputsSelect },
            // Step 15: death triggers run only from an activation whose case
            // is VERIFIED. A report or reported date is never enough.
            deathActivation: {
              select: {
                triggerType: true,
                dueAt: true,
                deathVerificationCase: { select: { status: true } },
              },
            },
            release: { select: { id: true } },
            _count: {
              select: {
                recipients: { where: { recipient: { deletedAt: null } } },
              },
            },
          },
        });
        const schedule = message.schedule;
        if (!schedule) return { result: 'stale', reason: 'no schedule' };
        const dueAt = releaseDueAt(schedule, message.deathActivation);
        if (!dueAt) {
          return {
            result: 'stale',
            reason: `trigger ${schedule.triggerType} not executable`,
          };
        }
        // UTC instants on both sides; no clock tolerance: an early job is re-delayed.
        if (dueAt > now) return { result: 'not_due', dueAt };
        if (message.release) return { result: 'already_released' };
        const staffHold = STAFF_HOLDS[schedule.releaseBlockedReason ?? ''];
        if (staffHold) return { result: 'blocked', reason: staffHold };
        const coverage = this.coverage(message.owner, now);
        if (coverage === 'unsettled') return { result: 'blocked', reason: 'subscription not settled' };
        // Once held for this it stays held, also after a new purchase: only a schedule change clears it.
        if (coverage === 'ended' || schedule.releaseBlockedReason === RELEASE_BLOCKED_PLAN_ENDED) {
          await tx.messageSchedule.updateMany({
            where: { messageId, OR: [{ releaseBlockedAt: null }, { releaseBlockedReason: RELEASE_BLOCKED_FAILED }] },
            data: { releaseBlockedAt: now, releaseBlockedReason: RELEASE_BLOCKED_PLAN_ENDED },
          });
          return { result: 'blocked', reason: 'paid coverage ended' };
        }
        // Scheduling required a live recipient; if all were deleted since,
        // do not release to nobody.
        if (!message._count.recipients) {
          // Readiness S2-005: recorded on this schedule (same lock as every schedule change), so it is not re-queued
          // every reconcile; rescheduling or unscheduling clears it. Only this business block, never an outage.
          await tx.messageSchedule.updateMany({
            where: { messageId, releaseBlockedAt: null },
            data: { releaseBlockedAt: now, releaseBlockedReason: RELEASE_BLOCKED_NO_RECIPIENTS },
          });
          return { result: 'blocked', reason: 'no live recipients' };
        }

        const release = await tx.messageRelease.create({
          data: {
            messageId,
            triggerType: schedule.triggerType,
            // FIXED_DATE: the schedule time; death triggers: the activation dueAt.
            scheduledFor: dueAt,
            releasedAt: now,
          },
          select: { id: true },
        });
        const grants = await createAccessGrants(tx, {
          id: release.id,
          messageId,
        });
        // Step 24: one "a message is waiting" email per grant with an email,
        // committed with the release (an outbox). Not in createAccessGrants:
        // the backfill script must never email past releases.
        const reachable = await tx.recipientMessageAccessGrant.findMany({
          where: {
            messageReleaseId: release.id,
            recipientEmailNormalized: { not: null },
          },
          select: { id: true },
        });
        await tx.releaseNotification.createMany({
          data: reachable.map(({ id }) => ({ grantId: id })),
          skipDuplicates: true,
        });
        await tx.message.update({
          where: { id: messageId },
          data: { status: MessageStatus.RELEASED },
        });
        await checkAfterDeath(tx, messageId, now);
        return {
          result: 'released',
          triggerType: schedule.triggerType,
          scheduledFor: dueAt,
          grants,
        };
      });
    } catch (err) {
      // Backstop: another transaction created the release first.
      if (isUniqueViolation(err)) return { result: 'already_released' };
      throw err;
    }
  }

  /**
   * Phase 16: releases one Recipient's yearly occurrence of a recurring
   * trigger (BIRTHDAY, ANNIVERSARY, ANNUAL_AFTER_DEATH). The first occurrence
   * of the Message creates its MessageRelease; the Recipient's first one
   * creates their grant (permanent, as for any release). Every occurrence
   * gets its own ReleaseNotification and creates next year's occurrence. The
   * Message stays SCHEDULED until everyone's last year (lastYear) is over,
   * then becomes RELEASED. Other Recipients are never touched, so nobody gets access before their own due time.
   */
  async releaseOccurrence(
    occurrenceId: string,
    now = new Date(),
  ): Promise<ReleaseOutcome> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const found = await tx.messageRecipientRelease.findUnique({
          where: { id: occurrenceId },
          select: { messageId: true },
        });
        if (!found) return { result: 'stale', reason: 'occurrence not found' };
        const { messageId } = found;
        // Same lock as release, PATCH and unschedule: serialises every
        // occurrence of this Message and any schedule change.
        const [locked] = await tx.$queryRaw<{ status: MessageStatus }[]>`
          SELECT status FROM "Message"
          WHERE id = ${messageId}::uuid AND "deletedAt" IS NULL
          FOR UPDATE`;
        if (locked?.status !== MessageStatus.SCHEDULED) {
          return {
            result: 'stale',
            reason: locked ? `status ${locked.status}` : 'message not found',
          };
        }
        // Re-read under the lock: unschedule may have removed it, or another
        // worker released it.
        const occ = await tx.messageRecipientRelease.findUnique({
          where: { id: occurrenceId },
          select: {
            recipientId: true,
            occurrenceYear: true,
            dueAt: true,
            releasedAt: true,
          },
        });
        if (!occ) return { result: 'stale', reason: 'occurrence not found' };
        if (occ.releasedAt) return { result: 'already_released' };

        const message = await tx.message.findUniqueOrThrow({
          where: { id: messageId },
          select: {
            schedule: {
              select: {
                triggerType: true,
                timezone: true,
                localTime: true,
                annualMonth: true,
                annualDay: true,
                lastYear: true,
                releaseBlockedReason: true,
              },
            },
            owner: { select: accessInputsSelect },
            deathActivation: {
              select: {
                triggerType: true,
                deathVerificationCase: {
                  select: { status: true, verifiedDeathAt: true },
                },
              },
            },
            release: { select: { id: true } },
          },
        });
        const schedule = message.schedule;
        if (!schedule || !isRecurring(schedule.triggerType)) {
          return { result: 'stale', reason: 'trigger changed' };
        }
        let verifiedDeathAt: Date | null = null;
        if (schedule.triggerType === ReleaseTriggerType.ANNUAL_AFTER_DEATH) {
          // Only an admin-verified death; a report is never enough.
          const a = message.deathActivation;
          if (
            a?.triggerType !== ReleaseTriggerType.ANNUAL_AFTER_DEATH ||
            a.deathVerificationCase.status !==
              DeathVerificationCaseStatus.VERIFIED
          ) {
            return { result: 'stale', reason: 'death not verified' };
          }
          verifiedDeathAt = a.deathVerificationCase.verifiedDeathAt;
        }
        if (occ.dueAt > now) return { result: 'not_due', dueAt: occ.dueAt };
        const staffHold = STAFF_HOLDS[schedule.releaseBlockedReason ?? ''];
        if (staffHold) return { result: 'blocked', reason: staffHold };

        const assigned = await tx.messageRecipient.findFirst({
          where: {
            messageId,
            recipientId: occ.recipientId,
            recipient: { deletedAt: null },
          },
          select: { recipient: { select: { birthday: true } } },
        });
        // Task 24: nothing is left to come. RELEASED once anyone received it; if every year was skipped, held with the reason.
        const finishIfLast = async (released: boolean) => {
          if (schedule.lastYear == null || (await tx.messageRecipientRelease.count({ where: { messageId, releasedAt: null } }))) return;
          await checkAfterDeath(tx, messageId, now);
          if (released) await tx.message.update({ where: { id: messageId }, data: { status: MessageStatus.RELEASED } });
          else
            await tx.messageSchedule.updateMany({
              where: { messageId, releaseBlockedAt: null },
              data: { releaseBlockedAt: now, releaseBlockedReason: RELEASE_BLOCKED_PLAN_ENDED },
            });
        };
        // Deleted Recipient: no access, no email, no further years.
        if (!assigned) {
          await tx.messageRecipientRelease.delete({
            where: { id: occurrenceId },
          });
          if (message.release) await finishIfLast(true);
          return { result: 'stale', reason: 'recipient removed' };
        }

        // ponytail: uses the birthday at release time; a birthday edited while
        // scheduled moves only the years after the pending one.
        const next = nextOccurrence(
          schedule,
          assigned.recipient.birthday,
          verifiedDeathAt,
          now,
          occ.occurrenceYear + 1,
        );
        const planNext = async () => {
          if (!next) return;
          await tx.messageRecipientRelease.createMany({
            data: [
              {
                messageId,
                recipientId: occ.recipientId,
                occurrenceYear: next.year,
                dueAt: next.dueAt,
              },
            ],
            skipDuplicates: true,
          });
        };

        // Task 24: a year that falls after paid coverage is skipped, like any missed year, never sent late.
        const coverage = this.coverage(message.owner, now);
        if (coverage === 'unsettled') return { result: 'blocked', reason: 'subscription not settled' };
        if (coverage === 'ended') {
          await tx.messageRecipientRelease.delete({ where: { id: occurrenceId } });
          await planNext();
          await finishIfLast(!!message.release);
          return { result: 'blocked', reason: 'paid coverage ended, this year skipped' };
        }

        const release =
          message.release ??
          (await tx.messageRelease.create({
            data: {
              messageId,
              triggerType: schedule.triggerType,
              scheduledFor: occ.dueAt,
              releasedAt: now,
            },
            select: { id: true },
          }));
        const grants = await createAccessGrants(
          tx,
          { id: release.id, messageId },
          occ.recipientId,
        );
        const grant = await tx.recipientMessageAccessGrant.findUniqueOrThrow({
          where: {
            messageReleaseId_recipientId: {
              messageReleaseId: release.id,
              recipientId: occ.recipientId,
            },
          },
          select: { id: true, recipientEmailNormalized: true },
        });
        await tx.messageRecipientRelease.update({
          where: { id: occurrenceId },
          data: { releasedAt: now },
        });
        // occurrenceId is unique: one email per occurrence, ever.
        if (grant.recipientEmailNormalized) {
          await tx.releaseNotification.create({
            data: { grantId: grant.id, occurrenceId },
          });
        }
        await planNext();
        await finishIfLast(true);
        return {
          result: 'occurrence_released',
          triggerType: schedule.triggerType,
          scheduledFor: occ.dueAt,
          grants,
          next: next?.dueAt ?? null,
        };
      });
    } catch (err) {
      // Backstop: a unique key (release, notification, next year) was taken
      // by a concurrent transaction; the whole transaction rolled back.
      if (isUniqueViolation(err)) return { result: 'already_released' };
      throw err;
    }
  }
}
