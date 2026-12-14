import {
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes } from 'node:crypto';
import { writeAuditLog } from '../audit/audit-log.service.js';
import { maskEmail } from '../auth/dto/register.dto.js';
import { EmailProvider } from '../email/email-provider.js';
import {
  trustedContactInvitation,
  trustedContactInvitationSms,
} from '../email/email-templates.js';
import { EmailConfig } from '../email/email.module.js';
import {
  AuditActorType,
  AuditEventType,
  type Prisma,
  SmsDeliveryStatus,
  TrustedContactInvitationStatus as Stored,
} from '../generated/prisma/client.js';
import { positiveInt } from '../media/media.service.js';
import { errorCode, PrismaService } from '../prisma/prisma.service.js';
import { maskMobile } from '../recipients/dto/create-recipient.dto.js';
import { SmsSender } from '../sms/sms-sender.js';

// Same scheme as AuthTokensService: a 256-bit token needs no slow hash; the
// unique index on the SHA-256 does the lookup.
const sha256 = (token: string) =>
  createHash('sha256').update(token).digest('hex');

// Per Trusted Contact, counted from the invitation rows (like AuthTokens).
const SENDS_PER_HOUR = 3;
// SMS costs money: also per Customer across all their contacts, removed ones
// included, so add-text-remove cycles cannot turn this into an SMS relay.
export const SMS_SENDS_PER_CUSTOMER_PER_DAY = 6;

export type InvitationChannel = 'EMAIL' | 'SMS';

export const INVITATION_NOT_FOUND = 'This invitation link is invalid.';
export const NO_EMAIL =
  'This trusted contact has no email address. Add one, or send the invitation by SMS.';
export const NO_MOBILE =
  'This trusted contact has no mobile number. Add one, or send the invitation by email.';
export const ALREADY_ACCEPTED = 'This invitation has already been accepted.';
export const SEND_CAPPED =
  'Too many invitations sent to this trusted contact. Please try again later.';
export const SEND_FAILED =
  "We couldn't send the invitation just now. Please try again.";

/**
 * What the Customer sees per Trusted Contact: the delivery and answer state of
 * the newest invitation, never authority (see declinedRole). EXPIRED is a
 * PENDING row past expiresAt. SEND_FAILED: the newest send failed (its link was
 * cancelled at once). NOT_SENT: never sent, or the address it was sent to
 * (email or mobile) changed since. Every contact has an email or a mobile
 * (CHECK constraint), so one channel is always available.
 */
export type InvitationState =
  'PENDING' | 'ACCEPTED' | 'DECLINED' | 'EXPIRED' | 'NOT_SENT' | 'SEND_FAILED';

/** What the invitee sees on the invitation page. CANCELLED: no longer valid. */
export type InvitationView = {
  status: 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'EXPIRED' | 'CANCELLED';
  // Null once the invitation is no longer valid.
  accountHolder: { displayName: string } | null;
};

/** The newest invitation, for TrustedContactsService's select. */
export const latestInvitation = {
  orderBy: { createdAt: 'desc' },
  take: 1,
  select: {
    status: true,
    emailNormalized: true,
    mobile: true,
    expiresAt: true,
    acceptedAt: true,
    createdAt: true,
    smsDelivery: true,
  },
} satisfies Prisma.TrustedContact$invitationsArgs;

type InvitationRow = {
  status: Stored;
  emailNormalized: string | null;
  mobile: string | null;
  expiresAt: Date;
  acceptedAt?: Date | null;
  createdAt: Date;
  smsDelivery?: SmsDeliveryStatus | null;
};

/** Twilio MessageStatus → what the Customer is told. Unknown values are ignored (null). */
export const smsDeliveryFrom = (status: string): SmsDeliveryStatus | null => {
  if (['queued', 'accepted', 'scheduled', 'sending', 'sent'].includes(status)) return SmsDeliveryStatus.PENDING;
  if (status === 'delivered') return SmsDeliveryStatus.DELIVERED;
  if (['undelivered', 'failed', 'canceled'].includes(status)) return SmsDeliveryStatus.FAILED;
  return null;
};

type ContactAddresses = { email: string | null; mobile: string | null };
type ContactConsent = ContactAddresses & { declinedAt: Date | null };

/** The link still points at the contact's current address for its channel. */
const sentToCurrent = (
  contact: ContactAddresses,
  row: Pick<InvitationRow, 'emailNormalized' | 'mobile'>,
) =>
  row.mobile
    ? row.mobile === contact.mobile
    : row.emailNormalized === contact.email;

/**
 * PROD-001 with the approved consent rules (Step 1): the person declined this
 * Customer relationship and has not since accepted an invitation issued after
 * that decline (TrustedContact.declinedAt, set and cleared only by respond()).
 * A resend, a failed send or an edited email/mobile changes nothing. Such a
 * relationship authorizes nothing: no sign-in, portal read, report, evidence
 * or confirmation weight. Never-declined relationships keep the V1 rule:
 * never invited, pending, expired and accepted are eligible. Per relationship:
 * declining one Customer revokes nothing for another.
 */
export const declinedRole = (contact: { declinedAt: Date | null }) =>
  contact.declinedAt !== null;

export const invitationState = (
  contact: ContactAddresses,
  latest: InvitationRow | undefined,
  now = new Date(),
): {
  status: InvitationState;
  sentAt: Date | null;
  channel: InvitationChannel | null;
  /**
   * SMS only (null for email): PENDING until Twilio reports delivered or failed. Twilio accepting the text is PENDING,
   * and so is any text sent without a status callback (delivery not confirmed).
   */
  delivery: SmsDeliveryStatus | null;
} => {
  if (!latest || !sentToCurrent(contact, latest)) {
    return { status: 'NOT_SENT', sentAt: null, channel: null, delivery: null };
  }
  const channel = latest.mobile ? 'SMS' : 'EMAIL';
  // The newest link is only ever CANCELLED by its own failed send (a newer send
  // supersedes older ones; a removed contact is not listed).
  if (latest.status === Stored.CANCELLED) {
    return { status: 'SEND_FAILED', sentAt: null, channel, delivery: null };
  }
  const delivery = latest.mobile ? (latest.smsDelivery ?? SmsDeliveryStatus.PENDING) : null;
  const expired = latest.status === Stored.PENDING && latest.expiresAt <= now;
  // A text the carrier couldn't deliver, still unanswered, is a failed send for the Customer (send it again). Only
  // delivery: an accepted or declined answer always stands, and nothing here grants or restores authority.
  if (latest.status === Stored.PENDING && !expired && delivery === SmsDeliveryStatus.FAILED) {
    return { status: 'SEND_FAILED', sentAt: latest.createdAt, channel, delivery };
  }
  return {
    status: expired ? 'EXPIRED' : latest.status,
    sentAt: latest.createdAt,
    channel,
    delivery,
  };
};

/**
 * Trusted Contact readiness (setup health), derived on every read from the
 * newest invitation, never stored. READY = they accepted an invitation sent to
 * their current email or mobile (the token proves the inbox or phone, so there
 * is no separate check). It says nothing about death reports or verification,
 * and changing that address resets it (the old invitation no longer matches).
 * The single definition: the Customer API and the readiness score use it.
 */
export type ReadinessStatus = 'READY' | 'INVITATION_PENDING' | 'INVITATION_EXPIRED' | 'ACTION_NEEDED';
export type TrustedContactReadiness = {
  status: ReadinessStatus;
  /**
   * Why it is not READY. DECLINED: this person refused and has not accepted a
   * newer invitation, whatever the delivery state of a resend (status says
   * that: INVITATION_PENDING = awaiting their answer). SEND_FAILED: the newest
   * send failed. NOT_SENT: nothing reached their current address.
   */
  reason: 'NOT_SENT' | 'SEND_FAILED' | 'DECLINED' | null;
  /** Authority, separate from delivery: false while a decline stands. */
  canAct: boolean;
  invitationSentAt: Date | null;
  invitationAcceptedAt: Date | null;
};

export const trustedContactReadiness = (
  contact: ContactConsent,
  latest: InvitationRow | undefined,
  now = new Date(),
): TrustedContactReadiness => {
  const { status, sentAt } = invitationState(contact, latest, now);
  const declined = declinedRole(contact);
  const base = {
    invitationSentAt: sentAt,
    invitationAcceptedAt: null,
    reason: declined ? ('DECLINED' as const) : null,
    canAct: !declined,
  };
  switch (status) {
    case 'ACCEPTED':
      // An acceptance after the decline cleared it, so a standing decline here
      // means the address changed back to one that accepted before: not ready.
      return declined
        ? { ...base, status: 'ACTION_NEEDED' }
        : { ...base, status: 'READY', invitationAcceptedAt: latest?.acceptedAt ?? null };
    case 'PENDING':
      return { ...base, status: 'INVITATION_PENDING' };
    case 'EXPIRED':
      return { ...base, status: 'INVITATION_EXPIRED' };
    case 'DECLINED':
      return { ...base, status: 'ACTION_NEEDED', reason: 'DECLINED' };
    case 'SEND_FAILED':
      return { ...base, status: 'ACTION_NEEDED', reason: base.reason ?? 'SEND_FAILED' };
    case 'NOT_SENT':
      return { ...base, status: 'ACTION_NEEDED', reason: base.reason ?? 'NOT_SENT' };
  }
};

const displayName = (u: {
  firstName: string | null;
  lastName: string | null;
}) =>
  [u.firstName, u.lastName].filter(Boolean).join(' ') || 'A For After member';

type RequestMeta = { ip?: string; userAgent?: string };

/**
 * Phase 10: invitations to Trusted Contacts, by email or (2026-10-17) SMS: one
 * model, one token scheme, one invitation page; the Customer picks the channel
 * per send. Accepting records consent only: it creates no session and grants
 * nothing (sign-in stays email or SMS OTP, re-checked against the live
 * TrustedContact row on every request). Sent straight through EmailProvider /
 * SmsSender, never queued, so the raw token never sits in Redis job data (same
 * rule as AuthTokensService).
 */
@Injectable()
export class TrustedContactInvitationsService {
  private readonly logger = new Logger(TrustedContactInvitationsService.name);
  // Technical default: 7 days (no product-approved TTL exists).
  readonly ttlSeconds: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly email: EmailProvider,
    private readonly sms: SmsSender,
    private readonly emailConfig: EmailConfig,
    config: ConfigService,
  ) {
    this.ttlSeconds = positiveInt(
      config,
      'TRUSTED_CONTACT_INVITATION_TTL_SECONDS',
      604_800,
    );
  }

  /**
   * Customer: send (or resend) the invitation for an owned, active Trusted
   * Contact by email or SMS (never both, never a fallback: the channel's
   * address must exist, else 409). Any PENDING invitation is cancelled in the
   * same transaction, so only the newest link works. Foreign/removed → 404.
   * Returns false if it could not be sent (the new link is cancelled).
   */
  async send(
    ownerUserId: string,
    trustedContactId: string,
    channel: InvitationChannel = 'EMAIL',
    meta: RequestMeta = {},
  ): Promise<boolean> {
    const now = new Date();
    const issued = await this.prisma.$transaction(async (tx) => {
      // Same lock as create/remove: serialises everything for this Customer.
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ownerUserId}::uuid FOR UPDATE`;
      const contact = await tx.trustedContact.findFirst({
        where: { id: trustedContactId, ownerUserId, deletedAt: null },
        select: {
          firstName: true,
          email: true,
          mobile: true,
          invitations: latestInvitation,
          owner: { select: { firstName: true, lastName: true } },
        },
      });
      if (!contact) throw new NotFoundException('Trusted contact not found.');
      // The stored mobile is already validated E.164 (CreateTrustedContactDto).
      const destination =
        channel === 'SMS'
          ? { emailNormalized: null, mobile: contact.mobile }
          : { emailNormalized: contact.email, mobile: null };
      if (!destination.emailNormalized && !destination.mobile) {
        throw new ConflictException(channel === 'SMS' ? NO_MOBILE : NO_EMAIL);
      }
      if (
        invitationState(contact, contact.invitations[0], now).status ===
        'ACCEPTED'
      ) {
        throw new ConflictException(ALREADY_ACCEPTED);
      }
      const recent = await tx.trustedContactInvitation.count({
        where: {
          trustedContactId,
          createdAt: { gt: new Date(now.getTime() - 3_600_000) },
        },
      });
      const smsToday =
        channel === 'SMS'
          ? await tx.trustedContactInvitation.count({
              where: {
                mobile: { not: null },
                createdAt: { gt: new Date(now.getTime() - 86_400_000) },
                trustedContact: { ownerUserId },
              },
            })
          : 0;
      if (
        recent >= SENDS_PER_HOUR ||
        smsToday >= SMS_SENDS_PER_CUSTOMER_PER_DAY
      ) {
        throw new HttpException(SEND_CAPPED, HttpStatus.TOO_MANY_REQUESTS);
      }
      await tx.trustedContactInvitation.updateMany({
        where: { trustedContactId, status: Stored.PENDING },
        data: { status: Stored.CANCELLED, cancelledAt: now },
      });
      const token = randomBytes(32).toString('base64url');
      const { id } = await tx.trustedContactInvitation.create({
        data: {
          trustedContactId,
          ...destination,
          tokenHash: sha256(token),
          expiresAt: new Date(now.getTime() + this.ttlSeconds * 1000),
        },
        select: { id: true },
      });
      await writeAuditLog(tx, {
        eventType: AuditEventType.TRUSTED_CONTACT_INVITATION_SENT,
        actor: { type: AuditActorType.CUSTOMER, userId: ownerUserId, ...meta },
        subjectType: 'TrustedContact',
        subjectId: trustedContactId,
      });
      return {
        id,
        token,
        ...destination,
        name: displayName(contact.owner),
        contactName: contact.firstName,
      };
    });

    const { appBaseUrl } = this.emailConfig.settings;
    try {
      if (issued.mobile) {
        const sent = await this.sms.send({
          to: issued.mobile,
          body: trustedContactInvitationSms(
            appBaseUrl,
            issued.token,
            this.ttlSeconds,
          ),
          ref: issued.id,
        });
        // Accepted by Twilio: PENDING, never DELIVERED. A callback that already arrived (it can beat this write)
        // is kept: only a row with no delivery state yet is set.
        if (sent?.sid) {
          await this.prisma.trustedContactInvitation
            .updateMany({
              where: { id: issued.id, smsDelivery: null },
              data: { smsSid: sent.sid, smsDelivery: SmsDeliveryStatus.PENDING, smsDeliveryAt: new Date() },
            })
            .catch((err: unknown) =>
              this.logger.warn(`trusted_contact_sms_sid_not_recorded (code: ${errorCode(err)})`),
            );
        }
      } else {
        await this.email.send({
          kind: 'trusted-contact-invitation',
          to: issued.emailNormalized!,
          ...trustedContactInvitation(
            appBaseUrl,
            issued.token,
            issued.name,
            this.ttlSeconds,
            issued.contactName,
          ),
        });
      }
    } catch (err) {
      // An unsent link must not show as "Pending": cancel it; the Customer can retry.
      await this.prisma.trustedContactInvitation.updateMany({
        where: { id: issued.id, status: Stored.PENDING },
        data: { status: Stored.CANCELLED, cancelledAt: new Date() },
      });
      this.logger.error(
        `trusted_contact_invitation_failed trusted_contact ${trustedContactId} channel ${channel} (code: ${errorCode(err)})`,
      );
      return false;
    }
    this.logger.log(
      `trusted_contact_invitation_sent trusted_contact ${trustedContactId} channel ${channel} ${issued.mobile ? maskMobile(issued.mobile) : maskEmail(issued.emailNormalized!)}`,
    );
    return true;
  }

  /**
   * Twilio's status callback, after the controller checked its signature. Ownership: `ref` must be one of our SMS
   * invitations, and its stored message id (when known) must equal this one. Only moves PENDING → DELIVERED/FAILED
   * (or sets the first state): duplicates, late intermediate statuses and a second final status change nothing.
   * Touches delivery fields only. Returns whether anything changed; unknown or mismatched callbacks are ignored.
   */
  async recordSmsStatus(input: { ref: string; messageSid: string; status: string; errorCode?: string }) {
    const delivery = smsDeliveryFrom(input.status);
    if (!delivery || !/^[0-9a-f-]{36}$/i.test(input.ref) || !/^(SM|MM)[0-9a-f]{32}$/i.test(input.messageSid)) {
      return false;
    }
    const final = delivery !== SmsDeliveryStatus.PENDING;
    const { count } = await this.prisma.trustedContactInvitation.updateMany({
      where: {
        id: input.ref,
        mobile: { not: null },
        OR: [{ smsSid: null }, { smsSid: input.messageSid }],
        // PENDING may only fill an empty state; a final state may only replace an empty or PENDING one.
        ...(final
          ? { AND: [{ OR: [{ smsDelivery: null }, { smsDelivery: SmsDeliveryStatus.PENDING }] }] }
          : { smsDelivery: null }),
      },
      data: {
        smsSid: input.messageSid,
        smsDelivery: delivery,
        smsDeliveryAt: new Date(),
        smsErrorCode:
          delivery === SmsDeliveryStatus.FAILED && input.errorCode && /^\d{1,6}$/.test(input.errorCode)
            ? input.errorCode
            : null,
      },
    });
    if (count) {
      this.logger.log(`trusted_contact_sms_delivery invitation ${input.ref} ${delivery}${input.errorCode && final ? ` (code: ${input.errorCode})` : ''}`);
    }
    return count > 0;
  }

  /** Invitee: what the link is for. Unknown token → 404. */
  async view(token: string, now = new Date()): Promise<InvitationView> {
    const row = await this.prisma.trustedContactInvitation.findUnique({
      where: { tokenHash: sha256(token) },
      select: {
        status: true,
        expiresAt: true,
        emailNormalized: true,
        mobile: true,
        trustedContact: {
          select: {
            email: true,
            mobile: true,
            deletedAt: true,
            owner: {
              select: { firstName: true, lastName: true, deletedAt: true },
            },
          },
        },
      },
    });
    if (!row) throw new NotFoundException(INVITATION_NOT_FOUND);
    const contact = row.trustedContact;
    const live =
      row.status !== Stored.CANCELLED &&
      !contact.deletedAt &&
      !contact.owner.deletedAt &&
      sentToCurrent(contact, row);
    if (!live) return { status: 'CANCELLED', accountHolder: null };
    const expired = row.status === Stored.PENDING && row.expiresAt <= now;
    if (expired) return { status: 'EXPIRED', accountHolder: null };
    return {
      status: row.status,
      accountHolder: { displayName: displayName(contact.owner) },
    };
  }

  /**
   * Invitee: PENDING → ACCEPTED or DECLINED, atomically (one conditional
   * update: exactly one answer wins, however many race). Only while unexpired
   * and while the relationship still exists with the address (email or
   * mobile) it was sent to. Identical for both channels.
   * Returns the resulting view; a lost race just shows the current state.
   */
  async respond(
    token: string,
    answer: 'ACCEPTED' | 'DECLINED',
    meta: RequestMeta = {},
  ): Promise<InvitationView> {
    let now = new Date();
    const answered = await this.prisma.$transaction(async (tx) => {
      const row = await tx.trustedContactInvitation.findUnique({
        where: { tokenHash: sha256(token) },
        select: {
          id: true,
          trustedContactId: true,
          emailNormalized: true,
          mobile: true,
        },
      });
      if (!row) throw new NotFoundException(INVITATION_NOT_FOUND);
      // Same Customer lock as send and death reports (User, then children): a
      // decline commits wholly before or after a report's eligibility check
      // and confirmation sizing, never in between.
      await tx.$queryRaw`SELECT u.id FROM "User" u JOIN "TrustedContact" t ON t."ownerUserId" = u.id
        WHERE t.id = ${row.trustedContactId}::uuid FOR UPDATE OF u`;
      // The answer's time is taken under the lock: a decline that waited behind a report commits after it, and its
      // declinedAt must say so (the admin review compares it with the report's createdAt, also stamped under the lock).
      now = new Date();
      const { count } = await tx.trustedContactInvitation.updateMany({
        where: {
          id: row.id,
          status: Stored.PENDING,
          expiresAt: { gt: now },
          trustedContact: {
            deletedAt: null,
            ...(row.mobile
              ? { mobile: row.mobile }
              : { email: row.emailNormalized }),
            owner: { deletedAt: null },
          },
        },
        data:
          answer === 'ACCEPTED'
            ? { status: Stored.ACCEPTED, acceptedAt: now }
            : { status: Stored.DECLINED, declinedAt: now },
      });
      if (!count) return null;
      // The relationship's consent, under the same Customer lock: a decline
      // stands until this person accepts an invitation issued after it. That
      // holds without comparing clocks: send() cancels every PENDING row under
      // this lock, so at most one is ever PENDING, and a decline answers it.
      // Any PENDING row accepted here was therefore created after the last
      // decline (a link to a former address never matches the current one).
      await tx.trustedContact.update({
        where: { id: row.trustedContactId },
        data: { declinedAt: answer === 'DECLINED' ? now : null, declinedAtEstimated: false },
      });
      await writeAuditLog(tx, {
        eventType:
          answer === 'ACCEPTED'
            ? AuditEventType.TRUSTED_CONTACT_INVITATION_ACCEPTED
            : AuditEventType.TRUSTED_CONTACT_INVITATION_DECLINED,
        actor: { type: AuditActorType.TRUSTED_CONTACT, userId: null, ...meta },
        subjectType: 'TrustedContact',
        subjectId: row.trustedContactId,
      });
      return row.trustedContactId;
    });
    if (answered) {
      this.logger.log(
        `trusted_contact_invitation_${answer.toLowerCase()} trusted_contact ${answered}`,
      );
    }
    return this.view(token, now);
  }
}
