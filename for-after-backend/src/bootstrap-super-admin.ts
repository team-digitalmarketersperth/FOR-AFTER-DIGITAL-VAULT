import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import argon2 from 'argon2';
import { randomBytes } from 'node:crypto';
import { AppModule } from './app.module.js';
import { writeAuditLog } from './audit/audit-log.service.js';
import { AuthTokensService } from './auth/auth-tokens.service.js';
import { AuditActorType, AuditEventType, AuthTokenPurpose, UserRole, UserStatus } from './generated/prisma/client.js';
import { PrismaService } from './prisma/prisma.service.js';

/**
 * First administrator of a NEW deployment, with no HTTP route (one-shot
 * operator command, e.g. a pre-deploy step). Does nothing unless
 * BOOTSTRAP_SUPER_ADMIN_EMAIL is set; remove it once done.
 *
 * Run 1 (no admin exists): creates an ADMIN with an unusable password and sends
 * the standard admin invitation. The person sets a password and enrols TOTP
 * through the normal admin pages. Run 2: promotes that one ADMIN to
 * SUPER_ADMIN only if it is active, has set its password and enrolled TOTP, and
 * no other admin exists. Any SUPER_ADMIN present: nothing happens, so this can
 * never elevate anyone on a deployment that already has one.
 */
export type AdminRow = {
  id: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  deletedAt: Date | null;
  passwordChangedAt: Date | null;
  mfaEnabled: boolean;
  invitationLive: boolean;
};

export type BootstrapAction = 'invite' | 'reinvite' | 'promote' | 'waiting' | 'done' | `refuse: ${string}`;

export function bootstrapAction(email: string, admins: AdminRow[]): BootstrapAction {
  const target = email.trim().toLowerCase();
  if (admins.some((a) => a.role === UserRole.SUPER_ADMIN)) return 'done';
  if (!admins.length) return 'invite';
  if (admins.length > 1) return 'refuse: more than one admin exists';
  const [a] = admins;
  if (a.email.toLowerCase() !== target) return 'refuse: the existing admin has another email';
  if (a.status !== UserStatus.ACTIVE || a.deletedAt) return 'refuse: the admin is not active';
  // An expired invitation (an undelivered email's too, once its link expires) would otherwise wait forever: no admin
  // exists to resend it. A live link is never replaced, and issue() caps sends per hour.
  if (!a.passwordChangedAt && !a.invitationLive) return 'reinvite';
  if (!a.passwordChangedAt || !a.mfaEnabled) return 'waiting';
  return 'promote';
}

async function run() {
  const email = process.env.BOOTSTRAP_SUPER_ADMIN_EMAIL?.trim().toLowerCase();
  const log = new Logger('BootstrapSuperAdmin');
  if (!email) return;
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn', 'log'] });
  try {
    const prisma = app.get(PrismaService);
    const live = { purpose: AuthTokenPurpose.ADMIN_INVITATION, consumedAt: null, expiresAt: { gt: new Date() } };
    const rows = await prisma.user.findMany({
      where: { role: { in: [UserRole.ADMIN, UserRole.SUPER_ADMIN] } },
      select: { id: true, email: true, firstName: true, role: true, status: true, deletedAt: true, passwordChangedAt: true, adminMfaCredential: { select: { enabledAt: true } }, authTokens: { where: live, select: { id: true }, take: 1 } },
    });
    const action = bootstrapAction(
      email,
      rows.map(({ adminMfaCredential, authTokens, firstName: _f, ...r }) => ({ ...r, mfaEnabled: !!adminMfaCredential?.enabledAt, invitationLive: authTokens.length > 0 })),
    );
    if (action === 'invite') {
      const unusable = await argon2.hash(randomBytes(32), { type: argon2.argon2id });
      const user = await prisma.$transaction(async (tx) => {
        const u = await tx.user.create({
          data: { email, firstName: 'Administrator', role: UserRole.ADMIN, passwordHash: unusable },
          select: { id: true, email: true, firstName: true },
        });
        await writeAuditLog(tx, {
          eventType: AuditEventType.ADMIN_CREATED,
          actor: { type: AuditActorType.SYSTEM, userId: u.id },
          subjectType: 'User',
          subjectId: u.id,
          metadata: { role: UserRole.ADMIN, via: 'bootstrap-super-admin' },
        });
        return u;
      });
      const sent = await app.get(AuthTokensService).sendAdminInvitation(user, {
        eventType: AuditEventType.ADMIN_INVITATION_SENT,
        actor: { type: AuditActorType.SYSTEM, userId: user.id },
        subjectType: 'User',
        subjectId: user.id,
      });
      log.log(`bootstrap: admin ${user.id} created, invitation ${sent}`);
    } else if (action === 'reinvite') {
      const { id, email: to, firstName } = rows[0];
      const sent = await app.get(AuthTokensService).sendAdminInvitation({ id, email: to, firstName }, {
        eventType: AuditEventType.ADMIN_INVITATION_SENT,
        actor: { type: AuditActorType.SYSTEM, userId: id },
        subjectType: 'User',
        subjectId: id,
      });
      log.log(`bootstrap: invitation for admin ${id} re-sent: ${sent}`);
    } else if (action === 'promote') {
      const id = rows[0].id;
      const now = new Date();
      await prisma.$transaction(async (tx) => {
        // Ends existing sessions (passwordChangedAt is the revocation time), so the next sign-in carries the new role.
        const { count } = await tx.user.updateMany({ where: { id, role: UserRole.ADMIN }, data: { role: UserRole.SUPER_ADMIN, passwordChangedAt: now } });
        if (count !== 1) throw new Error('bootstrap: the admin changed during promotion');
        await writeAuditLog(tx, {
          eventType: AuditEventType.SUPER_ADMIN_BOOTSTRAPPED,
          actor: { type: AuditActorType.SYSTEM, userId: id },
          subjectType: 'User',
          subjectId: id,
          metadata: { previousRole: UserRole.ADMIN, newRole: UserRole.SUPER_ADMIN, via: 'bootstrap-super-admin' },
        });
      });
      log.log(`bootstrap: admin ${id} promoted to SUPER_ADMIN; sign in again`);
    } else {
      log.log(`bootstrap: ${action}`);
    }
  } finally {
    await app.close();
  }
}

if (process.argv[1]?.endsWith('bootstrap-super-admin.js')) await run();
