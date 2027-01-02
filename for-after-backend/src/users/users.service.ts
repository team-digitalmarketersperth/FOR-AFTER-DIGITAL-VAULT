import { ConflictException, Injectable } from '@nestjs/common';
import { type AuditActor, writeAuditLog } from '../audit/audit-log.service.js';
import { AuditActorType, AuditEventType, Prisma } from '../generated/prisma/client.js';
import { recordActivity } from '../activity/customer-activity.js';
import { type ConsentWording, emailHash } from '../communications/communications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

// The only User fields that may leave the API. passwordHash is never selected
// here, so anything built from this cannot leak it.
const safeUserSelect = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  role: true,
  status: true,
  emailVerifiedAt: true,
  twoFactorEnabled: true,
  createdAt: true,
} satisfies Prisma.UserSelect;

export type SafeUser = Prisma.UserGetPayload<{ select: typeof safeUserSelect }>;

export interface CreateUserInput {
  email: string;
  passwordHash: string;
  firstName: string;
  lastName: string;
  /** Set only when the optional marketing box was ticked at sign-up: the wording shown and where it came from, for the audit row. */
  marketingConsentFrom?: { wording: ConsentWording; ip?: string; userAgent?: string };
}

// The only fields a Customer may change on their own account (Step 22).
export type ProfileInput = { firstName?: string; lastName?: string };

@Injectable()
export class UsersService {
  constructor(private readonly prisma: PrismaService) {}

  /** For SessionAuthGuard, which strips the two revocation times before req.user. */
  findById(id: string): Promise<
    | (SafeUser & {
        passwordChangedAt: Date | null;
        emailChangedAt: Date | null;
      })
    | null
  > {
    return this.prisma.user.findUnique({
      where: { id },
      select: {
        ...safeUserSelect,
        passwordChangedAt: true,
        emailChangedAt: true,
      },
    });
  }

  /** For re-authentication only; never returned to a client. */
  async findPasswordHash(id: string): Promise<string | null> {
    const found = await this.prisma.user.findUnique({
      where: { id },
      select: { passwordHash: true },
    });
    return found?.passwordHash ?? null;
  }

  // A save that changes nothing records no "Account details updated".
  updateProfile(id: string, input: ProfileInput): Promise<SafeUser> {
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.user.findUniqueOrThrow({
        where: { id },
        select: { firstName: true, lastName: true, role: true },
      });
      const user = await tx.user.update({
        where: { id },
        data: { firstName: input.firstName, lastName: input.lastName },
        select: safeUserSelect,
      });
      // "Recent changes" is the Customer's own history; an admin renaming themselves (admin/account) is not in it.
      if (before.role === 'CUSTOMER' && (before.firstName !== user.firstName || before.lastName !== user.lastName)) {
        await recordActivity(tx, { userId: id, type: 'PROFILE_UPDATED' });
      }
      return user;
    });
  }

  /**
   * New hash + passwordChangedAt (which ends every older session, see
   * SessionAuthGuard) + PASSWORD_CHANGED audit row, all or nothing.
   */
  async updatePassword(
    id: string,
    passwordHash: string,
    actor: AuditActor,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id },
        data: { passwordHash, passwordChangedAt: new Date() },
        select: { id: true },
      });
      await writeAuditLog(tx, {
        eventType: AuditEventType.PASSWORD_CHANGED,
        actor,
        subjectType: 'User',
        subjectId: id,
      });
    });
  }

  /**
   * An admin's own security facts for Account settings: enrolment date, unused
   * recovery-code count, last password change and the last 5 admin sign-ins
   * (audit log). Never the TOTP secret or code hashes.
   */
  async adminSecurity(id: string) {
    const [credential, recoveryCodesRemaining, account, signIns] = await Promise.all([
      this.prisma.adminMfaCredential.findUnique({ where: { userId: id }, select: { enabledAt: true } }),
      this.prisma.adminMfaRecoveryCode.count({ where: { userId: id, usedAt: null } }),
      this.prisma.user.findUniqueOrThrow({ where: { id }, select: { passwordChangedAt: true } }),
      this.prisma.auditLog.findMany({
        where: { actorUserId: id, eventType: AuditEventType.ADMIN_LOGIN },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: { createdAt: true, ipPrefix: true, userAgent: true },
      }),
    ]);
    return {
      twoFactorEnabledAt: credential?.enabledAt ?? null,
      recoveryCodesRemaining,
      passwordChangedAt: account.passwordChangedAt,
      signIns,
    };
  }

  /** For credential checks only; callers must strip passwordHash before responding. */
  findByEmail(
    email: string,
  ): Promise<(SafeUser & { passwordHash: string }) | null> {
    return this.prisma.user.findUnique({
      where: { email },
      select: { ...safeUserSelect, passwordHash: true },
    });
  }

  // Role and status are deliberately not inputs: DB defaults (CUSTOMER/ACTIVE) apply.
  async createUser(input: CreateUserInput): Promise<SafeUser> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Sign-up is anonymous, so it never lifts an earlier unsubscribe, bounce or complaint for this address: the
        // preference stays off, and the signed-in Customer can turn it on in Account settings.
        const consent = input.marketingConsentFrom;
        const consents =
          consent && !(await tx.emailSuppression.findUnique({ where: { emailHash: emailHash(input.email) }, select: { id: true } }));
        const user = await tx.user.create({
          data: {
            email: input.email,
            passwordHash: input.passwordHash,
            firstName: input.firstName,
            lastName: input.lastName,
            ...(consents && { marketingConsentAt: new Date() }),
          },
          select: safeUserSelect,
        });
        if (consents) {
          await writeAuditLog(tx, {
            eventType: AuditEventType.MARKETING_CONSENT_GRANTED,
            actor: { type: AuditActorType.CUSTOMER, userId: user.id, ip: consent.ip, userAgent: consent.userAgent },
            subjectType: 'User',
            subjectId: user.id,
            metadata: { source: 'registration', wording: consent.wording },
          });
        }
        return user;
      });
    } catch (err) {
      // Unique-email race between the caller's existence check and this insert.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(
          'An account with this email already exists.',
        );
      }
      throw err;
    }
  }
}
