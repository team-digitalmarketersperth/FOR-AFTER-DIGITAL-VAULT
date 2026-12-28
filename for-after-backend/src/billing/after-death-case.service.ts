import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { type AuditActor, writeAuditLog } from '../audit/audit-log.service.js';
import {
  AfterDeathDecision,
  AfterDeathEntryKind,
  AuditEventType,
  DeathVerificationCaseStatus,
  MessageStatus,
  Prisma,
  UserRole,
} from '../generated/prisma/client.js';
import { RELEASE_BLOCKED_STOP_APPROVED } from '../message-release/message-release.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AfterDeathCancellationService } from './after-death-cancellation.service.js';
import { CANCELLATION_REVIEW_VERSION, renewalStatus } from './after-death-case.js';
import { subscriptionEnd } from './billing-access.js';
import type { AfterDeathEntryDto } from './billing.dto.js';
import { StripeGateway } from './stripe-gateway.js';

const REQUESTS: AfterDeathEntryKind[] = [
  AfterDeathEntryKind.RENEWAL,
  AfterDeathEntryKind.CANCEL_RENEWAL,
  AfterDeathEntryKind.STOP_DELIVERY,
  AfterDeathEntryKind.ACCOUNT_CLOSURE,
];
// The hold is lifted in Stripe within about a minute and retried when Stripe is down; later than this it may be too late.
const APPROVE_BEFORE_MS = 60 * 60 * 1000;
// shortcut: the next 200 messages and newest 200 entries of a case; page them if a case ever has more.
const LIST = 200;

/**
 * Task 24: the staff side of a verified death. Every step is an append-only entry with the reviewer. Only an approved
 * request changes anything, and only the one thing it names: this one renewal, all later renewals, or one message.
 * Closing the account is recorded, never carried out: the app has no production deletion.
 */
@Injectable()
export class AfterDeathCaseService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeGateway,
    private readonly cancellations: AfterDeathCancellationService,
  ) {}

  private async row(caseId: string) {
    const found = await this.prisma.deathVerificationCase.findUnique({ where: { id: caseId }, select: { status: true, ownerUserId: true } });
    const row =
      found?.status === DeathVerificationCaseStatus.VERIFIED &&
      (await this.prisma.afterDeathCancellation.findUnique({
        where: { userId: found.ownerUserId },
        include: { user: { select: { billingAccount: { select: { currentPeriodEnd: true, stripeSubscriptionId: true } } } } },
      }));
    if (!row) throw new NotFoundException('No verified death case with this id.');
    return row;
  }

  async get(caseId: string, role: UserRole) {
    const row = await this.row(caseId);
    const [entries, messages, releasesLeft] = await Promise.all([
      this.prisma.afterDeathCaseEntry.findMany({ where: { cancellationId: row.id }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: LIST }),
      this.prisma.message.findMany({
        where: { ownerUserId: row.userId, status: MessageStatus.SCHEDULED, deletedAt: null, schedule: { isNot: null } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: LIST,
        // Never the title or the words: the author did not share them with staff.
        select: {
          id: true,
          schedule: { select: { triggerType: true, scheduledFor: true, releaseBlockedReason: true } },
          recipientReleases: { where: { releasedAt: null, failedAt: null }, orderBy: { dueAt: 'asc' }, take: 1, select: { dueAt: true } },
        },
      }),
      this.cancellations.releasesLeft(row.userId, new Date()),
    ]);
    const staff = await this.prisma.user.findMany({
      where: { id: { in: [...entries.map((e) => e.reviewerUserId), ...(row.assignedToUserId ? [row.assignedToUserId] : [])] } },
      select: { id: true, firstName: true, lastName: true, email: true },
    });
    const name = (id: string) => {
      const u = staff.find((s) => s.id === id);
      return u ? [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email : 'Former staff member';
    };
    const periodEnd = row.user.billingAccount?.currentPeriodEnd ?? null;
    return {
      assignedTo: row.assignedToUserId && { id: row.assignedToUserId, name: name(row.assignedToUserId) },
      renewal: {
        status: renewalStatus(row, periodEnd),
        // The paid period's end: without an approval the plan stops here.
        date: periodEnd,
        // Billing amounts are SUPER_ADMIN only (docs/billing.md §6).
        amountCents: role === UserRole.SUPER_ADMIN ? row.renewalAmountCents : null,
        currency: role === UserRole.SUPER_ADMIN ? row.renewalCurrency : null,
        canApprove: role === UserRole.SUPER_ADMIN,
        collectionPaused: !!row.collectionPausedAt,
        failing: !!row.failingSince,
        releasesLeft,
      },
      messages: messages.map((m) => ({
        id: m.id,
        triggerType: m.schedule!.triggerType,
        dueAt: m.schedule!.scheduledFor ?? m.recipientReleases[0]?.dueAt ?? null,
        heldReason: m.schedule!.releaseBlockedReason,
      })),
      entries: entries.map(({ cancellationId: _, reviewerUserId, ...e }) => ({ ...e, reviewer: name(reviewerUserId) })),
    };
  }

  async add(caseId: string, actor: AuditActor, role: UserRole, dto: AfterDeathEntryDto, now = new Date()) {
    const row = await this.row(caseId);
    const isRequest = REQUESTS.includes(dto.kind);
    if (isRequest !== !!dto.decision) throw new BadRequestException(isRequest ? 'A request needs a decision.' : 'Only a request has a decision.');
    if ((dto.kind === AfterDeathEntryKind.STOP_DELIVERY) !== !!dto.messageId) throw new BadRequestException('Name the one message for a request to stop a delivery.');
    const approved = dto.decision === AfterDeathDecision.APPROVED;
    if (approved && !(dto.authority && dto.identityVerified && dto.authorityVerified && dto.scopeVerified)) {
      throw new BadRequestException('Confirm the identity, the legal authority and that it covers this request.');
    }
    let effectiveAt: Date | null = null;
    if (approved && dto.kind === AfterDeathEntryKind.RENEWAL) effectiveAt = await this.checkRenewal(row, role, dto, now);
    if (approved && dto.kind === AfterDeathEntryKind.CANCEL_RENEWAL) effectiveAt = row.user.billingAccount?.currentPeriodEnd ?? now;
    if (approved && dto.kind === AfterDeathEntryKind.STOP_DELIVERY) effectiveAt = now;

    await this.prisma.$transaction(async (tx) => {
      // One decision at a time, so an approval and a cancellation recorded together can't both pass.
      await tx.$queryRaw`SELECT id FROM "AfterDeathCancellation" WHERE id = ${row.id}::uuid FOR UPDATE`;
      let approvalWithdrawn = false;
      if (approved && dto.kind === AfterDeathEntryKind.RENEWAL) {
        const asked = await tx.afterDeathCaseEntry.findFirst({
          where: { cancellationId: row.id, kind: AfterDeathEntryKind.CANCEL_RENEWAL },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { decision: true },
        });
        if (asked?.decision === AfterDeathDecision.MORE_INFORMATION_NEEDED) {
          throw new ConflictException('A request to cancel future renewals is still open. Decide it first.');
        }
        const { count } = await tx.afterDeathCancellation.updateMany({
          where: { id: row.id, renewalCancelledAt: null },
          data: { renewalApprovedFor: effectiveAt, confirmedAt: null, nextAttemptAt: now },
        });
        if (!count) throw new ConflictException(CANCELLED);
      }
      // The latest decision counts: a renewal approved but still to come goes back on hold when its approval is declined or
      // in question, or while a request to cancel is checked. One already made is kept.
      if (
        (dto.kind === AfterDeathEntryKind.RENEWAL && !approved) ||
        (dto.kind === AfterDeathEntryKind.CANCEL_RENEWAL && dto.decision === AfterDeathDecision.MORE_INFORMATION_NEEDED)
      ) {
        const { count } = await tx.afterDeathCancellation.updateMany({
          where: { id: row.id, renewalApprovedFor: { gt: now } },
          data: { renewalApprovedFor: null, confirmedAt: null, nextAttemptAt: now },
        });
        approvalWithdrawn = count > 0;
      }
      if (approved && dto.kind === AfterDeathEntryKind.CANCEL_RENEWAL) {
        await tx.afterDeathCancellation.update({
          where: { id: row.id },
          data: { renewalCancelledAt: row.renewalCancelledAt ?? now, renewalApprovedFor: null, confirmedAt: null, nextAttemptAt: now },
        });
      }
      if (approved && dto.kind === AfterDeathEntryKind.STOP_DELIVERY) {
        await this.stopDelivery(tx, row.userId, dto.messageId!, now);
        // It may have been the last one an approved renewal was for.
        await tx.afterDeathCancellation.updateMany({ where: { id: row.id, confirmedAt: null }, data: { nextAttemptAt: now } });
      }
      if (dto.kind === AfterDeathEntryKind.ASSIGNMENT) {
        await tx.afterDeathCancellation.update({ where: { id: row.id }, data: { assignedToUserId: actor.userId } });
      }
      const entry = await tx.afterDeathCaseEntry.create({
        data: {
          cancellationId: row.id,
          kind: dto.kind,
          decision: dto.decision ?? null,
          authority: approved ? dto.authority! : null,
          messageId: dto.messageId ?? null,
          effectiveAt,
          note: dto.note,
          reviewerUserId: actor.userId!,
          createdAt: now,
        },
      });
      await writeAuditLog(tx, {
        eventType: AuditEventType.AFTER_DEATH_CASE_UPDATED,
        actor,
        subjectType: 'User',
        subjectId: row.userId,
        metadata: {
          entryId: entry.id,
          kind: dto.kind,
          decision: dto.decision ?? null,
          messageId: dto.messageId ?? null,
          effectiveAt: effectiveAt?.toISOString() ?? null,
          approvalWithdrawn,
          // Which renewal (with effectiveAt, its date) and which statement the reviewer confirmed for it.
          ...(approved && dto.kind === AfterDeathEntryKind.RENEWAL && {
            subscriptionReference: row.user.billingAccount!.stripeSubscriptionId,
            cancellationReviewVersion: CANCELLATION_REVIEW_VERSION,
          }),
        },
      });
    });
    return this.get(caseId, role);
  }

  /** Against Stripe as it is now. Returns the renewal date the approval is for. */
  private async checkRenewal(row: Awaited<ReturnType<AfterDeathCaseService['row']>>, role: UserRole, dto: AfterDeathEntryDto, now: Date): Promise<Date> {
    if (role !== UserRole.SUPER_ADMIN) throw new ForbiddenException('Only a super admin can approve a renewal.');
    if (!dto.billingInformationShared) throw new BadRequestException('Share the renewal date and amount with the authorised person first.');
    if (dto.cancellationReviewVersion !== CANCELLATION_REVIEW_VERSION) {
      throw new BadRequestException('Confirm that you reviewed cancellation requests, including any made in Stripe. Reload the page if you don’t see this confirmation.');
    }
    if (row.renewalCancelledAt) throw new ConflictException(CANCELLED);
    const id = row.user.billingAccount?.stripeSubscriptionId;
    if (!id || !row.heldSubscriptionIds.includes(id)) {
      throw new ConflictException('There is no renewal on hold. A plan the customer had already cancelled is not renewed.');
    }
    if (!(await this.cancellations.releasesLeft(row.userId, now))) throw new ConflictException('No dated message is left to send, so the plan is not renewed.');
    const sub = await this.stripe.retrieveSubscription(id);
    if (sub.status !== 'active' || sub.pause_collection) throw new ConflictException('An unpaid invoice is under review. Settle it in Stripe first.');
    // Our hold is always cancel_at_period_end, so an end on another date is someone else's cancellation.
    if (subscriptionEnd(sub).ending && !sub.cancel_at_period_end) throw new ConflictException('The plan was cancelled in Stripe for another date, so it is not renewed.');
    const end = new Date((subscriptionEnd(sub).periodEnd ?? 0) * 1000);
    if (!dto.renewalDate || new Date(dto.renewalDate).getTime() !== end.getTime()) throw new ConflictException('The renewal date has changed. Reload the case and check it again.');
    if (end.getTime() - now.getTime() < APPROVE_BEFORE_MS) throw new ConflictException('It is too late to approve this renewal.');
    return end;
  }

  /** Waits for a release under way: the same row lock. One already released can't be stopped. */
  private async stopDelivery(tx: Prisma.TransactionClient, ownerUserId: string, messageId: string, now: Date): Promise<void> {
    const [message] = await tx.$queryRaw<{ status: MessageStatus }[]>`
      SELECT status FROM "Message"
      WHERE id = ${messageId}::uuid AND "ownerUserId" = ${ownerUserId}::uuid AND "deletedAt" IS NULL
      FOR UPDATE`;
    if (!message) throw new NotFoundException('This customer has no such message.');
    if (message.status !== MessageStatus.SCHEDULED) throw new ConflictException('This message is no longer waiting to be sent.');
    await tx.messageSchedule.update({ where: { messageId }, data: { releaseBlockedAt: now, releaseBlockedReason: RELEASE_BLOCKED_STOP_APPROVED } });
  }
}

const CANCELLED = 'A person with verified authority cancelled future renewals of this plan.';
