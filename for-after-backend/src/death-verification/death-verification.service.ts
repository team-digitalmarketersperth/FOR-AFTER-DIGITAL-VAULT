import { isUUID } from 'class-validator';
import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  AuditEventType,
  DeathVerificationCaseStatus as Status,
  Prisma,
  type DeathVerificationCaseStatus,
  type TrustedContact,
  UserStatus,
} from '../generated/prisma/client.js';
import {
  type AuditActor,
  paginate,
  writeAuditLog,
} from '../audit/audit-log.service.js';
import { emailKey } from '../auth/dto/register.dto.js';
import { stripPhone } from '../recipients/dto/create-recipient.dto.js';
import { declinedRole } from '../trusted-contacts/trusted-contact-invitations.service.js';
import { relationshipAuthority } from '../trusted-contact-auth/trusted-contact-auth.service.js';
import { ACCOUNT_NOT_FOUND } from '../trusted-contact-portal/trusted-contact-portal.service.js';
import { MAX_TRUSTED_CONTACTS } from '../trusted-contacts/trusted-contacts.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DeathVerificationQueue } from './death-verification-queue.service.js';
import { audit, OPEN_STATUSES } from './death-verification-workflow.service.js';
import { safetyNoticeStatus } from '../admin/admin-deliveries.service.js';
import type { CreateDeathReportDto } from './dto/create-death-report.dto.js';
import type {
  RejectDeathCaseDto,
  VerifyDeathCaseDto,
} from './dto/death-verification-decision.dto.js';

export const REPORT_RECEIVED =
  'The report has been received and is pending verification.';
export const ALREADY_REPORTED =
  'A report has already been submitted for this account.';
export const NOT_ACCEPTING_REPORTS =
  'This account is not accepting new reports.';
export const CASE_NOT_FOUND = 'Death verification case not found.';
export const NO_OPEN_CASE = 'There is no death report for this account.';
export const CASE_CLOSED = 'This death verification case is already closed.';

/**
 * Terminal without a death: a later report opens a new case (Phase 10).
 * VERIFIED is never reopened.
 */
export const REOPENABLE_STATUSES: Status[] = [
  Status.CANCELLED,
  Status.REJECTED,
];

/** A Customer's current case: the newest. At most one is open or VERIFIED. */
export const LATEST = [
  { openedAt: 'desc' },
  { id: 'desc' },
] satisfies Prisma.DeathVerificationCaseOrderByWithRelationInput[];

/** The already-authorized relationship row a report is filed through. */
export type Reporter = Pick<
  TrustedContact,
  'id' | 'ownerUserId' | 'firstName' | 'lastName' | 'email' | 'mobile'
>;

export type DeathReportReceipt = {
  caseId: string;
  reportId: string;
  status: DeathVerificationCaseStatus;
  reportedAt: Date;
  message: string;
};

/** About the Customer's current (newest) case. */
export type DeathVerificationStatus = {
  status: DeathVerificationCaseStatus | null;
  reportedByYou: boolean;
  openedAt: Date | null;
  // Whether this contact may file a report now (submitReport stays authoritative).
  canReport: boolean;
  // Phase 19A: open case + their own report (the upload route stays authoritative).
  canUploadEvidence: boolean;
};

export type CustomerDeathVerificationStatus = {
  status: DeathVerificationCaseStatus | null;
  safeguardEndsAt: Date | null;
  canConfirmAlive: boolean;
};

export const CONFIRMATION_REQUIRED =
  'Another independent Trusted Contact confirmation is required before this case can be verified.';
export const NO_CONFIRMATION_REQUIREMENT =
  'This case has no recorded confirmation requirement and cannot be verified.';

/**
 * Who a contact or reporter is for confirmations: their email (emailKey), or
 * their E.164 mobile when they have no email (mobile-only contacts sign in by
 * SMS). Two rows with one email, or one mobile and no email, are one person.
 * ponytail: rows linked only by a shared mobile where one also has an email
 * count as two people; merge rows sharing either value if that ever matters.
 */
export const personKey = (
  email: string | null | undefined,
  mobile: string | null | undefined,
) => (email ? emailKey(email) : stripPhone(mobile ?? '') || null);

type ReporterSnapshot = {
  reporterEmailNormalized: string | null;
  reporterMobileNormalized: string | null;
};

/**
 * Phase 19B: the one confirmation rule. A confirmation is a death report; the
 * reports count by DISTINCT reporter (personKey of the snapshot), so two
 * contact rows for one person never make two people. Evidence never counts.
 * Meeting the requirement verifies nothing by itself.
 */
export const confirmationState = (
  requiredConfirmations: number | null,
  reports: ReporterSnapshot[],
) => {
  const receivedConfirmations = new Set(
    reports
      .map((r) => personKey(r.reporterEmailNormalized, r.reporterMobileNormalized))
      .filter(Boolean),
  ).size;
  return {
    requiredConfirmations,
    receivedConfirmations,
    confirmationRequirementMet:
      requiredConfirmations !== null &&
      receivedConfirmations >= requiredConfirmations,
  };
};

/**
 * Step 1 (approved policy 10), admin-only: can an open case still reach its
 * snapshotted requirement? received = distinct reporters already counted (the
 * verify() rule; historical reports stay counted). remaining = distinct people
 * among the Customer's contacts who could still report: not removed, reachable
 * by email or mobile, not declined (declinedRole) and not already a reporter.
 * Unreachable when received + remaining < required. Only surfaced: never used
 * to verify, reject or lower the requirement.
 */
/** Readiness F: AFTER_REPORT / BEFORE_REPORT from recorded times; UNKNOWN for a backfilled (estimated) decline. */
export const declineTiming = (
  contact: { declinedAt: Date | null; declinedAtEstimated: boolean } | null,
  reportedAt: Date,
): 'AFTER_REPORT' | 'BEFORE_REPORT' | 'UNKNOWN' | null => {
  if (!contact?.declinedAt) return null;
  if (contact.declinedAtEstimated) return 'UNKNOWN';
  return contact.declinedAt > reportedAt ? 'AFTER_REPORT' : 'BEFORE_REPORT';
};

export const confirmationOutlook = (
  requiredConfirmations: number | null,
  reports: ReporterSnapshot[],
  contacts: { email: string | null; mobile: string | null; declinedAt: Date | null }[],
) => {
  const reporters = new Set(
    reports
      .map((r) => personKey(r.reporterEmailNormalized, r.reporterMobileNormalized))
      .filter(Boolean),
  );
  const remaining = new Set(
    contacts
      .filter((c) => !declinedRole(c))
      .map((c) => personKey(c.email, c.mobile))
      .filter((k): k is string => !!k && !reporters.has(k)),
  ).size;
  return {
    remainingEligibleReporters: remaining,
    confirmationRequirementReachable:
      requiredConfirmations === null
        ? null
        : reporters.size + remaining >= requiredConfirmations,
  };
};

/**
 * Phase 19B: confirmations a NEW case needs, snapshotted at opening and never
 * recalculated. Counts distinct people (personKey) among the Customer's
 * contacts who can actually confirm (not removed, reachable by email or
 * mobile, not declinedRole: the same rule as sign-in and reporting), plus the
 * reporter, who is eligible by then (submitReport re-checks it).
 * 1 or 2 (product maximum: two contacts).
 */
const requiredConfirmationsFor = async (
  tx: Prisma.TransactionClient,
  reporter: Reporter,
) => {
  const contacts = await tx.trustedContact.findMany({
    where: {
      ownerUserId: reporter.ownerUserId,
      deletedAt: null,
      OR: [{ email: { not: null } }, { mobile: { not: null } }],
    },
    select: relationshipAuthority,
  });
  const people = new Set(
    [
      personKey(reporter.email, reporter.mobile),
      ...contacts
        .filter((c) => !declinedRole(c))
        .map((c) => personKey(c.email, c.mobile)),
    ].filter(Boolean),
  );
  // Unreachable (the reporter signed in by email or mobile); fail closed, never 0.
  if (!people.size) throw new Error('death_case_confirmations_unsized');
  return Math.min(people.size, MAX_TRUSTED_CONTACTS);
};

const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

// Explains a lost conditional update: unknown → 404, wrong state → 409.
const WRONG_STATE: Partial<Record<Status, string>> = {
  PENDING_VERIFICATION:
    'The safety notice has not been sent yet; the case cannot be decided.',
  SAFEGUARD_ACTIVE:
    'The safeguard period has not ended; the case cannot be decided yet.',
  VERIFIED: 'This case is already verified.',
  REJECTED: 'This case was rejected.',
  CANCELLED: 'This case was cancelled by the account holder.',
};


/** Ready cases whose distinct reporters do not meet their requirement (confirmationState, per case). */
const awaitingConfirmations = (
  cases: { id: string; requiredConfirmations: number | null }[],
  reporters: (ReporterSnapshot & { deathVerificationCaseId: string })[],
) => {
  const byCase = new Map<string, ReporterSnapshot[]>();
  for (const r of reporters) byCase.set(r.deathVerificationCaseId, [...(byCase.get(r.deathVerificationCaseId) ?? []), r]);
  return cases.filter((c) => !confirmationState(c.requiredConfirmations, byCase.get(c.id) ?? []).confirmationRequirementMet)
    .length;
};

const displayName = (u: {
  firstName: string | null;
  lastName: string | null;
}) => [u.firstName, u.lastName].filter(Boolean).join(' ') || null;

/**
 * Death verification cases: Trusted Contact reports (Step 14), the Customer's
 * "I am alive" response, and the explicit admin decision (Step 15). Every
 * state change is a conditional update in a transaction, so exactly one of
 * confirm-alive / verify / reject can win; the loser gets 409. Only VERIFIED
 * activates death-triggered Messages; a report never does. A Customer has a
 * history of cases (Phase 10); everything Customer- and Trusted-Contact-facing
 * reads the newest one.
 */
@Injectable()
export class DeathVerificationService {
  private readonly logger = new Logger(DeathVerificationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: DeathVerificationQueue,
  ) {}

  // ─── Trusted Contact (Step 14) ──────────────────────────────────────────

  async submitReport(
    reporter: Reporter,
    dto: CreateDeathReportDto,
  ): Promise<DeathReportReceipt> {
    let receipt: DeathReportReceipt;
    let reopenedFrom: string | undefined;
    try {
      receipt = await this.prisma.$transaction(async (tx) => {
        // Serialises every report for this Customer, so two reporters can
        // never both open a case. The partial unique index
        // "DeathVerificationCase_one_live_per_owner" is the backstop.
        // Lock order for every writer of both rows: User, then case (verify too).
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${reporter.ownerUserId}::uuid FOR UPDATE`;
        // PROD-001: the relationship was authorized before this transaction;
        // re-check it under the lock (decline, removal and address changes
        // can have committed since). Same 404 as the portal: no enumeration.
        const live = await tx.trustedContact.findFirst({
          where: {
            id: reporter.id,
            ownerUserId: reporter.ownerUserId,
            email: reporter.email,
            mobile: reporter.mobile,
            deletedAt: null,
            owner: { deletedAt: null },
          },
          select: relationshipAuthority,
        });
        if (!live || declinedRole(live)) {
          throw new NotFoundException(ACCOUNT_NOT_FOUND);
        }
        // The current case, row-locked: confirm-alive, reject and the
        // safeguard workflow lock only the case, so this waits for any
        // in-flight one and returns its committed status, never a stale one.
        const [current] = await tx.$queryRaw<
          { id: string; status: DeathVerificationCaseStatus }[]
        >`SELECT id, status FROM "DeathVerificationCase"
          WHERE "ownerUserId" = ${reporter.ownerUserId}::uuid
          ORDER BY "openedAt" DESC, id DESC LIMIT 1 FOR UPDATE`;
        let found: { id: string; status: DeathVerificationCaseStatus };
        if (current && OPEN_STATUSES.includes(current.status)) {
          // Further reports are supporting information while a case is open.
          found = current;
        } else if (current && !REOPENABLE_STATUSES.includes(current.status)) {
          // VERIFIED: a verified death is never reopened.
          throw new ConflictException(NOT_ACCEPTING_REPORTS);
        } else {
          // No case yet, or the last one closed without a death (CANCELLED /
          // REJECTED): a NEW case. The closed one stays untouched as history.
          // Under the User lock above: creates, invitation sends and answers
          // cannot change contacts while sizing (edits/removals: PROD-003).
          found = await tx.deathVerificationCase.create({
            data: {
              ownerUserId: reporter.ownerUserId,
              reopenedFromCaseId: current?.id ?? null,
              requiredConfirmations: await requiredConfirmationsFor(
                tx,
                reporter,
              ),
            },
            select: { id: true, status: true },
          });
          if (current) {
            await audit(tx, found.id, 'CASE_REOPENED', {
              type: 'TRUSTED_CONTACT',
              trustedContactId: reporter.id,
            });
            reopenedFrom = current.id;
          }
        }
        // The (case, trusted contact) unique index rejects a second report.
        const report = await tx.deathReport.create({
          data: {
            deathVerificationCaseId: found.id,
            reportedByTrustedContactId: reporter.id,
            reporterFirstNameSnapshot: reporter.firstName,
            reporterLastNameSnapshot: reporter.lastName,
            reporterEmailNormalized: reporter.email,
            reporterMobileNormalized: stripPhone(reporter.mobile ?? '') || null,
            reportedDateOfDeath: dto.reportedDateOfDeath
              ? new Date(dto.reportedDateOfDeath)
              : null,
            note: dto.note ?? null,
          },
          select: { id: true, createdAt: true },
        });
        await audit(tx, found.id, 'REPORT_RECEIVED', {
          type: 'TRUSTED_CONTACT',
          trustedContactId: reporter.id,
        });
        return {
          caseId: found.id,
          reportId: report.id,
          status: found.status,
          reportedAt: report.createdAt,
          message: REPORT_RECEIVED,
        };
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        this.logger.warn(
          `death_report_duplicate trusted_contact ${reporter.id}`,
        );
        throw new ConflictException(ALREADY_REPORTED);
      }
      throw err;
    }
    // Ids only: never the note, names or contact details.
    if (reopenedFrom) {
      this.logger.log(
        `death_case_reopened case ${receipt.caseId} from ${reopenedFrom} trusted_contact ${reporter.id}`,
      );
    }
    this.logger.log(
      `death_report_submitted case ${receipt.caseId} report ${receipt.reportId} trusted_contact ${reporter.id}`,
    );
    // Safety notice + safeguard start. Never throws; the reconciler retries.
    if (receipt.status === Status.PENDING_VERIFICATION) {
      await this.queue.afterReport(receipt.caseId);
    }
    return receipt;
  }

  /** High-level status only: no other reporters, reports, counts or notes. */
  async getStatus(reporter: Reporter): Promise<DeathVerificationStatus> {
    const found = await this.prisma.deathVerificationCase.findFirst({
      where: { ownerUserId: reporter.ownerUserId },
      orderBy: LATEST,
      select: {
        status: true,
        openedAt: true,
        reports: {
          where: { reportedByTrustedContactId: reporter.id },
          select: { id: true },
          take: 1,
        },
      },
    });
    this.logger.log(
      `death_verification_status_viewed trusted_contact ${reporter.id}`,
    );
    const reportedByYou = (found?.reports.length ?? 0) > 0;
    return {
      status: found?.status ?? null,
      reportedByYou,
      openedAt: found?.openedAt ?? null,
      canReport:
        !found ||
        REOPENABLE_STATUSES.includes(found.status) ||
        (OPEN_STATUSES.includes(found.status) && !reportedByYou),
      canUploadEvidence:
        !!found && OPEN_STATUSES.includes(found.status) && reportedByYou,
    };
  }

  // ─── Customer (Step 15) ─────────────────────────────────────────────────

  /** The account holder's own case: status and deadline only. */
  async getCustomerStatus(
    ownerUserId: string,
  ): Promise<CustomerDeathVerificationStatus> {
    const found = await this.prisma.deathVerificationCase.findFirst({
      where: { ownerUserId },
      orderBy: LATEST,
      select: { status: true, safeguardEndsAt: true },
    });
    return {
      status: found?.status ?? null,
      safeguardEndsAt: found?.safeguardEndsAt ?? null,
      canConfirmAlive: !!found && OPEN_STATUSES.includes(found.status),
    };
  }

  /**
   * Open case → CANCELLED, atomically. Reports and history are kept. Loses
   * cleanly to a concurrent admin decision (409). Never reverses VERIFIED.
   */
  async confirmAlive(
    ownerUserId: string,
  ): Promise<CustomerDeathVerificationStatus> {
    const now = new Date();
    const caseId = await this.prisma.$transaction(async (tx) => {
      // At most one case is open (partial unique index).
      const [cancelled] = await tx.deathVerificationCase.updateManyAndReturn({
        where: { ownerUserId, status: { in: OPEN_STATUSES } },
        data: { status: Status.CANCELLED, cancelledAt: now, resolvedAt: now },
        select: { id: true },
      });
      if (!cancelled) return null;
      const { id } = cancelled;
      await audit(tx, id, 'CUSTOMER_CONFIRMED_ALIVE', {
        type: 'CUSTOMER',
        userId: ownerUserId,
      });
      return id;
    });
    if (!caseId) {
      const found = await this.prisma.deathVerificationCase.findFirst({
        where: { ownerUserId },
        select: { id: true },
      });
      if (!found) throw new NotFoundException(NO_OPEN_CASE);
      throw new ConflictException(CASE_CLOSED);
    }
    this.logger.log(`death_customer_confirmed_alive case ${caseId}`);
    return this.getCustomerStatus(ownerUserId);
  }

  // ─── Admin (Step 15; paging + generic audit in Step 16) ───────────────────

  /**
   * The review queue. `counts` covers every case the search matches, whatever
   * the status filter (so the tabs stay useful); the page also follows the
   * status. Counts, the ready-case confirmation check and the page are read in
   * one REPEATABLE READ snapshot, with the server's own time. Read-only.
   */
  async listForAdmin(q: {
    status?: DeathVerificationCaseStatus;
    search?: string;
    page: number;
    limit: number;
  }) {
    const scope: Prisma.DeathVerificationCaseWhereInput = q.search
      ? {
          OR: [
            ...(isUUID(q.search, 'loose') ? [{ id: q.search }] : []),
            ...(['email', 'firstName', 'lastName'] as const).map((field) => ({
              owner: { [field]: { contains: q.search, mode: 'insensitive' as const } },
            })),
          ],
        }
      : {};
    const where = q.status ? { AND: [scope, { status: q.status }] } : scope;
    const reporterSnapshot = {
      select: { reporterEmailNormalized: true, reporterMobileNormalized: true },
    } as const;
    const evaluatedAt = new Date();
    const readyInScope = { AND: [scope, { status: Status.READY_FOR_REVIEW }] };
    const [rows, total, byStatus, ready, reporters] = await this.prisma.$transaction(
      [
        this.prisma.deathVerificationCase.findMany({
          where,
          orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
          skip: (q.page - 1) * q.limit,
          take: q.limit,
          select: {
            id: true,
            status: true,
            openedAt: true,
            safetyNoticeSentAt: true,
            safetyNoticeAttemptCount: true,
            safeguardStartedAt: true,
            safeguardEndsAt: true,
            requiredConfirmations: true,
            reports: reporterSnapshot,
            owner: {
              select: { id: true, email: true, firstName: true, lastName: true },
            },
          },
        }),
        this.prisma.deathVerificationCase.count({ where }),
        this.prisma.deathVerificationCase.groupBy({
          by: ['status'],
          where: scope,
          orderBy: { status: 'asc' },
          _count: { _all: true },
        }),
        // Which ready cases still lack confirmations, by the one rule (confirmationState): every ready case
        // (id + requirement only) and its distinct reporter snapshots, de-duplicated in the database.
        this.prisma.deathVerificationCase.findMany({
          where: readyInScope,
          select: { id: true, requiredConfirmations: true },
        }),
        this.prisma.deathReport.groupBy({
          by: ['deathVerificationCaseId', 'reporterEmailNormalized', 'reporterMobileNormalized'],
          where: { deathVerificationCase: readyInScope },
          orderBy: { deathVerificationCaseId: 'asc' },
        }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    const counts = Object.fromEntries(
      Object.values(Status).map((s) => [s, 0]),
    ) as Record<DeathVerificationCaseStatus, number>;
    for (const g of byStatus) {
      counts[g.status] = (g._count as { _all: number })._all;
    }
    const items = rows.map(
      ({ id, owner, reports, requiredConfirmations, safetyNoticeSentAt, safetyNoticeAttemptCount, ...rest }) => {
        const c = confirmationState(requiredConfirmations, reports);
        return {
          caseId: id,
          ...rest,
          safetyNotice: safetyNoticeStatus({ status: rest.status, safetyNoticeSentAt, safetyNoticeAttemptCount }),
          reportCount: reports.length,
          receivedConfirmations: c.receivedConfirmations,
          requiredConfirmations: c.requiredConfirmations,
          confirmationRequirementMet: c.confirmationRequirementMet,
          accountHolder: {
            userId: owner.id,
            email: owner.email,
            displayName: displayName(owner),
          },
        };
      },
    );
    return {
      evaluatedAt: evaluatedAt.toISOString(),
      counts,
      readyAwaitingConfirmations: awaitingConfirmations(ready, reporters),
      items,
      pagination: paginate(q.page, q.limit, total),
    };
  }

  /** GET detail: the same view, and the read itself is audited. */
  async viewForAdmin(caseId: string, actor: AuditActor) {
    const found = await this.getForAdmin(caseId);
    await writeAuditLog(this.prisma, {
      eventType: AuditEventType.ADMIN_VIEWED_DEATH_CASE,
      actor,
      subjectType: 'DeathVerificationCase',
      subjectId: caseId,
    });
    this.logger.log(`death_case_viewed case ${caseId} admin ${actor.userId}`);
    return found;
  }

  /**
   * Everything an admin needs to review: case timeline, account holder
   * identity, every report (snapshots + note), audit trail and activation
   * status. Never Message/Memory Vault/My Story/My Wishes content.
   */
  async getForAdmin(caseId: string) {
    const found = await this.prisma.deathVerificationCase.findUnique({
      where: { id: caseId },
      select: {
        id: true,
        status: true,
        reopenedFromCaseId: true,
        openedAt: true,
        resolvedAt: true,
        safetyNoticeSentAt: true,
        safetyNoticeLastAttemptAt: true,
        safetyNoticeAttemptCount: true,
        safeguardStartedAt: true,
        safeguardEndsAt: true,
        verifiedAt: true,
        verifiedDeathAt: true,
        verifiedByUserId: true,
        rejectedAt: true,
        rejectedByUserId: true,
        cancelledAt: true,
        adminDecisionNote: true,
        deathTriggersActivatedAt: true,
        requiredConfirmations: true,
        owner: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            status: true,
          },
        },
        reports: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            reportedByTrustedContactId: true,
            reporterFirstNameSnapshot: true,
            reporterLastNameSnapshot: true,
            reporterEmailNormalized: true,
            reporterMobileNormalized: true,
            reportedDateOfDeath: true,
            note: true,
            createdAt: true,
            // Policy 10: a reporter who has since declined is flagged, never erased.
            reportedByTrustedContact: { select: { declinedAt: true, declinedAtEstimated: true } },
          },
        },
        auditEvents: {
          orderBy: { createdAt: 'asc' },
          select: {
            eventType: true,
            actorType: true,
            actorUserId: true,
            actorTrustedContactId: true,
            createdAt: true,
          },
        },
        activations: {
          orderBy: { dueAt: 'asc' },
          select: {
            messageId: true,
            triggerType: true,
            dueAt: true,
            message: { select: { status: true } },
          },
        },
        // Phase 19A: metadata only (cleaned name, type, size, state). Files
        // are opened one at a time through the audited access-url route.
        evidence: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            deathReportId: true,
            originalFileName: true,
            mimeType: true,
            sizeBytes: true,
            status: true,
            uploadedAt: true,
            createdAt: true,
          },
        },
      },
    });
    if (!found) throw new NotFoundException(CASE_NOT_FOUND);
    const { id, owner, reports, activations, requiredConfirmations, ...rest } =
      found;
    const open = OPEN_STATUSES.includes(found.status);
    const contacts = open
      ? await this.prisma.trustedContact.findMany({
          where: {
            ownerUserId: owner.id,
            deletedAt: null,
            OR: [{ email: { not: null } }, { mobile: { not: null } }],
          },
          select: relationshipAuthority,
        })
      : [];
    return {
      caseId: id,
      ...rest,
      // Phase 19B: admin-only summary (never sent to contacts or Customers).
      ...confirmationState(requiredConfirmations, reports),
      // Step 1: only meaningful while the case is open (null once decided).
      ...(open
        ? confirmationOutlook(requiredConfirmations, reports, contacts)
        : { remainingEligibleReporters: null, confirmationRequirementReachable: null }),
      accountHolder: {
        userId: owner.id,
        email: owner.email,
        displayName: displayName(owner),
        accountStatus: owner.status,
      },
      reportCount: reports.length,
      reports: reports.map(({ reportedDateOfDeath, reportedByTrustedContact, ...r }) => ({
        ...r,
        reportedDateOfDeath:
          reportedDateOfDeath?.toISOString().slice(0, 10) ?? null,
        // The report stays counted (policy 8); the admin sees that this
        // reporter's relationship is declined now. A report is only accepted
        // while it is not, so (rows from before the decline migration aside)
        // the decline came after the report: no clock comparison needed.
        reporterNowDeclined: declinedRole(reportedByTrustedContact),
        // Readiness F: whether the decline came before or after this report, only where its time is recorded.
        reporterDeclineTiming: declineTiming(reportedByTrustedContact, r.createdAt),
      })),
      activations: activations.map(({ message, ...a }) => ({
        ...a,
        messageStatus: message.status,
      })),
    };
  }

  /**
   * READY_FOR_REVIEW → VERIFIED, only after the safety notice was sent, the
   * safeguard ended and (Phase 19B) the case's distinct confirmations are in;
   * no override. In the same transaction the account holder
   * becomes PASSED (existing lifecycle field), which blocks their login and
   * every existing Customer session. Scheduled messages go on while the
   * subscription lasts (docs/billing.md §7).
   */
  async verify(caseId: string, actor: AuditActor, dto: VerifyDeathCaseDto) {
    const adminUserId = actor.userId;
    const now = new Date();
    const verifiedDeathAt = new Date(dto.verifiedDeathAt);
    // PROD-002: the owner is needed before locking, so it is read first; it
    // never changes, and status and reports are re-read under the locks.
    const owner = await this.prisma.deathVerificationCase.findUnique({
      where: { id: caseId },
      select: { ownerUserId: true },
    });
    if (!owner) throw new NotFoundException(CASE_NOT_FOUND);
    const { ownerUserId } = owner;
    const won = await this.prisma.$transaction(async (tx) => {
      // Same order as submitReport (User, then case): verify used to lock the
      // case first and the User at the PASSED update, which deadlocked with a
      // concurrent report (40P01). Holding the User lock also keeps reports
      // out until this decision commits, so the count below is final.
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ownerUserId}::uuid FOR UPDATE`;
      const [locked] = await tx.$queryRaw<
        { status: Status; requiredConfirmations: number | null }[]
      >`SELECT status, "requiredConfirmations" FROM "DeathVerificationCase"
        WHERE id = ${caseId}::uuid FOR UPDATE`;
      if (locked?.status === Status.READY_FOR_REVIEW) {
        const reports = await tx.deathReport.findMany({
          where: { deathVerificationCaseId: caseId },
          select: {
            reporterEmailNormalized: true,
            reporterMobileNormalized: true,
          },
        });
        const state = confirmationState(locked.requiredConfirmations, reports);
        if (!state.confirmationRequirementMet) {
          throw new ConflictException(
            locked.requiredConfirmations === null
              ? NO_CONFIRMATION_REQUIREMENT
              : CONFIRMATION_REQUIRED,
          );
        }
      }
      const { count } = await tx.deathVerificationCase.updateMany({
        where: {
          id: caseId,
          status: Status.READY_FOR_REVIEW,
          safetyNoticeSentAt: { not: null },
          safeguardEndsAt: { lte: now },
        },
        data: {
          status: Status.VERIFIED,
          verifiedAt: now,
          verifiedDeathAt,
          verifiedByUserId: adminUserId,
          adminDecisionNote: dto.decisionNote ?? null,
          resolvedAt: now,
        },
      });
      if (!count) return false;
      await tx.user.update({
        where: { id: ownerUserId },
        data: { status: UserStatus.PASSED, passedAt: verifiedDeathAt },
      });
      // The request to stop the subscription from renewing commits with the decision and never waits for Stripe
      // (AfterDeathCancellationService). Written for every account: a Checkout may still be completing.
      await tx.afterDeathCancellation.create({ data: { userId: ownerUserId, assignedToUserId: adminUserId } });
      await audit(tx, caseId, 'ADMIN_VERIFIED', {
        type: 'ADMIN',
        userId: adminUserId,
      });
      await writeAuditLog(tx, {
        eventType: AuditEventType.DEATH_VERIFICATION_VERIFIED,
        actor,
        subjectType: 'DeathVerificationCase',
        subjectId: caseId,
        metadata: { accountHolderUserId: ownerUserId, newStatus: 'VERIFIED' },
      });
      return true;
    });
    if (!won) throw await this.decisionRefused(caseId);
    this.logger.log(`death_admin_verified case ${caseId} admin ${adminUserId}`);
    return this.getForAdmin(caseId);
  }

  /** READY_FOR_REVIEW → REJECTED. Nothing is released or activated. */
  async reject(caseId: string, actor: AuditActor, dto: RejectDeathCaseDto) {
    const adminUserId = actor.userId;
    const now = new Date();
    const won = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.deathVerificationCase.updateMany({
        where: { id: caseId, status: Status.READY_FOR_REVIEW },
        data: {
          status: Status.REJECTED,
          rejectedAt: now,
          rejectedByUserId: adminUserId,
          adminDecisionNote: dto.decisionNote ?? null,
          resolvedAt: now,
        },
      });
      if (count) {
        await audit(tx, caseId, 'ADMIN_REJECTED', {
          type: 'ADMIN',
          userId: adminUserId,
        });
        await writeAuditLog(tx, {
          eventType: AuditEventType.DEATH_VERIFICATION_REJECTED,
          actor,
          subjectType: 'DeathVerificationCase',
          subjectId: caseId,
          metadata: { newStatus: 'REJECTED' },
        });
      }
      return count > 0;
    });
    if (!won) throw await this.decisionRefused(caseId);
    this.logger.log(`death_admin_rejected case ${caseId} admin ${adminUserId}`);
    return this.getForAdmin(caseId);
  }

  private async decisionRefused(caseId: string) {
    const found = await this.prisma.deathVerificationCase.findUnique({
      where: { id: caseId },
      select: { status: true },
    });
    if (!found) return new NotFoundException(CASE_NOT_FOUND);
    return new ConflictException(
      WRONG_STATE[found.status] ??
        // READY_FOR_REVIEW but the stored safeguard has not ended (defensive).
        'The safeguard period has not ended; the case cannot be decided yet.',
    );
  }
}
