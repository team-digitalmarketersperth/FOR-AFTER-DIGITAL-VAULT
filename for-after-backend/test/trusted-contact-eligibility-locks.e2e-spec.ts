import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { createHash, randomBytes } from 'node:crypto';
import { AdminService } from '../src/admin/admin.service.js';
import { AuthModule } from '../src/auth/auth.module.js';
import type { DeathVerificationQueue } from '../src/death-verification/death-verification-queue.service.js';
import { DeathVerificationService, type Reporter } from '../src/death-verification/death-verification.service.js';
import { EmailProvider } from '../src/email/email-provider.js';
import { EmailConfig } from '../src/email/email.module.js';
import { AuditActorType } from '../src/generated/prisma/client.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RedisModule } from '../src/redis/redis.module.js';
import { SmsSender } from '../src/sms/sms-sender.js';
import { ACCOUNT_NOT_FOUND, TrustedContactPortalService } from '../src/trusted-contact-portal/trusted-contact-portal.service.js';
import { TrustedContactInvitationsService } from '../src/trusted-contacts/trusted-contact-invitations.service.js';
import { TrustedContactsModule } from '../src/trusted-contacts/trusted-contacts.module.js';
import { TrustedContactsService } from '../src/trusted-contacts/trusted-contacts.service.js';
import { FakeEmailProvider } from './fake-email.js';
import { blockedOrSettled, pausedPrisma, settle } from './tx-barrier.js';

// Production Readiness Step 1 (PROD-003 and the PROD-001 follow-ups): every
// writer that changes Trusted Contact eligibility or a confirmation count must
// be ordered with death-report intake and admin verify by the Customer (User)
// row lock. Real services on PostgreSQL; a barrier pauses one transaction
// after its locks and the competitor is observed blocked by that backend
// (tx-barrier.ts). Fake email/SMS and queue; no HTTP (transaction behaviour
// only; route guards are covered by trusted-contact-decline / portal suites).
describe('Trusted Contact eligibility vs report and verify (e2e)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let contacts: TrustedContactsService;
  const run = Date.now();
  const emails: string[] = [];
  const queue = { afterReport: vi.fn(async () => undefined), afterVerify: vi.fn(async () => undefined) };
  const deaths = (db: PrismaService = prisma) =>
    new DeathVerificationService(db, queue as unknown as DeathVerificationQueue);
  const invitations = (db: PrismaService = prisma) =>
    new TrustedContactInvitationsService(
      db,
      moduleRef.get(EmailProvider),
      moduleRef.get(SmsSender),
      moduleRef.get(EmailConfig),
      moduleRef.get(ConfigService),
    );
  let admin: { type: AuditActorType; userId: string };
  const verifyDto = { verifiedDeathAt: new Date(Date.now() - 86_400_000).toISOString(), confirmVerification: true } as never;
  const status = (r: { ok: boolean; error?: unknown }) => (r.ok ? 'ok' : (r.error as { status?: number }).status);

  const select = { id: true, ownerUserId: true, firstName: true, lastName: true, email: true, mobile: true } as const;
  /** An owner with contacts named `names` (email name.n.run@example.test). */
  const fixture = async (...names: string[]) => {
    const n = emails.length;
    const email = `elig.owner.${n}.${run}@example.test`;
    emails.push(email);
    const owner = await prisma.user.create({ data: { email, passwordHash: 'x', firstName: 'Fictional' } });
    const rows: Reporter[] = [];
    for (const name of names) {
      rows.push(
        await prisma.trustedContact.create({
          data: { ownerUserId: owner.id, firstName: name, email: `elig.${name}.${n}.${run}@example.test` },
          select,
        }),
      );
    }
    return { ownerId: owner.id, contacts: rows };
  };
  const caseOf = (ownerUserId: string) =>
    prisma.deathVerificationCase.findMany({
      where: { ownerUserId },
      select: { status: true, requiredConfirmations: true, _count: { select: { reports: true } } },
    });
  /** A PENDING invitation for `contact`; returns its raw token. */
  const invite = async (contact: Reporter) => {
    const token = randomBytes(32).toString('base64url');
    await prisma.trustedContactInvitation.create({
      data: {
        trustedContactId: contact.id,
        emailNormalized: contact.email,
        tokenHash: createHash('sha256').update(token).digest('hex'),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    return token;
  };

  beforeAll(async () => {
    process.env.DEATH_VERIFICATION_QUEUE_NAME = `test-elig-death-${run}`;
    moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, RedisModule, AuthModule, TrustedContactsModule],
    })
      .overrideProvider(EmailProvider)
      .useValue(new FakeEmailProvider())
      .overrideProvider(SmsSender)
      .useValue({ name: 'fake', send: vi.fn() })
      .compile();
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    contacts = moduleRef.get(TrustedContactsService);
    const adminEmail = `elig.admin.${run}@example.test`;
    emails.push(adminEmail);
    const row = await prisma.user.create({ data: { email: adminEmail, passwordHash: 'x', role: 'ADMIN' } });
    admin = { type: AuditActorType.ADMIN, userId: row.id };
  });

  beforeEach(() => {
    queue.afterReport.mockClear();
    queue.afterVerify.mockClear();
  });

  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { email: { in: emails } } });
    await moduleRef?.close();
  });

  describe('PROD-003: contact edits and removals vs case sizing', () => {
    it("an edit cannot land between the report's reporter check and its sizing (lone contact → 1, not 2)", async () => {
      const { ownerId, contacts: [a] } = await fixture('a');
      // Paused after the User lock and the reporter re-check, before sizing reads the contacts.
      const b = pausedPrisma(prisma, 'trustedContact', 'findMany');
      const reporting = settle(deaths(b.db).submitReport(a, { confirmReport: true }));
      const pid = await b.reached;
      const editing = settle(contacts.update(ownerId, a.id, { baseRevision: 1, email: `elig.renamed.${run}@example.test` }));
      expect(await blockedOrSettled(prisma, pid, editing)).toBe('blocked');
      b.open();
      const [r, e] = await Promise.all([reporting, editing]);
      expect([status(r), status(e)]).toEqual(['ok', 'ok']);
      // Before the fix the edit committed mid-report: old + new email = 2 "people", unreachable with one contact.
      expect(await caseOf(ownerId)).toEqual([
        { status: 'PENDING_VERIFICATION', requiredConfirmations: 1, _count: { reports: 1 } },
      ]);
    });

    it('a removal while a report sizes waits; the report is ordered first (snapshot rule, N-02)', async () => {
      const { ownerId, contacts: [a, other] } = await fixture('a', 'b');
      const b = pausedPrisma(prisma, 'deathVerificationCase', 'create'); // sizing done, case not yet written
      const reporting = settle(deaths(b.db).submitReport(a, { confirmReport: true }));
      const pid = await b.reached;
      const removing = settle(contacts.remove(ownerId, other.id));
      expect(await blockedOrSettled(prisma, pid, removing)).toBe('blocked');
      b.open();
      const [r, x] = await Promise.all([reporting, removing]);
      expect([status(r), status(x)]).toEqual(['ok', 'ok']);
      expect((await caseOf(ownerId))[0].requiredConfirmations).toBe(2);
      expect((await prisma.trustedContact.findUniqueOrThrow({ where: { id: other.id } })).deletedAt).not.toBeNull();
    });

    it('a removal that holds the lock first is seen by the report: the case needs 1', async () => {
      const { ownerId, contacts: [a, other] } = await fixture('a', 'b');
      const b = pausedPrisma(prisma, 'trustedContact', 'update'); // inside remove, after the User lock
      const removing = settle(new TrustedContactsService(b.db, invitations(), moduleRef.get(ConfigService)).remove(ownerId, other.id));
      // No pause point means the removal ran outside a locked transaction: fail now, not by timeout.
      const pid = await Promise.race([b.reached, removing.then(() => 'no-transaction' as const)]);
      if (pid === 'no-transaction') throw new Error('remove() never paused inside a locked transaction');
      const reporting = settle(deaths().submitReport(a, { confirmReport: true }));
      expect(await blockedOrSettled(prisma, pid, reporting)).toBe('blocked');
      b.open();
      const [x, r] = await Promise.all([removing, reporting]);
      expect([status(x), status(r)]).toEqual(['ok', 'ok']);
      expect((await caseOf(ownerId))[0].requiredConfirmations).toBe(1);
    });
  });

  describe('contact changes vs admin verify (historical reports and snapshots preserved)', () => {
    it("removing a contact who already reported waits for verify; their report still counts and the snapshot stays", async () => {
      const { ownerId, contacts: [a, other] } = await fixture('a', 'b');
      const past = new Date(Date.now() - 60_000);
      const kase = await prisma.deathVerificationCase.create({
        data: { ownerUserId: ownerId, status: 'READY_FOR_REVIEW', safetyNoticeSentAt: past, safeguardStartedAt: past, safeguardEndsAt: past, requiredConfirmations: 2 },
      });
      for (const c of [a, other]) {
        await prisma.deathReport.create({
          data: { deathVerificationCaseId: kase.id, reportedByTrustedContactId: c.id, reporterFirstNameSnapshot: c.firstName, reporterEmailNormalized: c.email },
        });
      }
      const b = pausedPrisma(prisma, 'deathReport', 'findMany'); // verify holds User + case
      const verifying = settle(deaths(b.db).verify(kase.id, admin as never, verifyDto));
      const pid = await b.reached;
      const removing = settle(contacts.remove(ownerId, other.id));
      expect(await blockedOrSettled(prisma, pid, removing)).toBe('blocked');
      b.open();
      const [v, x] = await Promise.all([verifying, removing]);
      expect([status(v), status(x)]).toEqual(['ok', 'ok']);
      expect(await caseOf(ownerId)).toEqual([{ status: 'VERIFIED', requiredConfirmations: 2, _count: { reports: 2 } }]);
    });
  });

  describe('PROD-001 follow-up: a decline committed before the report decides', () => {
    it('a relationship authorized before the decline (stale read) cannot file the report', async () => {
      const { ownerId, contacts: [a] } = await fixture('a');
      const token = await invite(a);
      const reporter = await new TrustedContactPortalService(prisma).findRelationship({ emailNormalized: a.email! }, a.id);
      await invitations().respond(token, 'DECLINED');
      const r = await settle(deaths().submitReport(reporter, { confirmReport: true }));
      expect(r.ok ? r : (r.error as { status: number; message: string })).toMatchObject({ status: 404, message: ACCOUNT_NOT_FOUND });
      expect(await caseOf(ownerId)).toEqual([]);
      expect(queue.afterReport).not.toHaveBeenCalled();
    });

    it('a decline in flight holds the lock; the waiting report then sees it and is refused', async () => {
      const { ownerId, contacts: [a] } = await fixture('a');
      const token = await invite(a);
      const reporter = await new TrustedContactPortalService(prisma).findRelationship({ emailNormalized: a.email! }, a.id);
      const b = pausedPrisma(prisma, 'auditLog', 'create'); // DECLINED written, not committed
      const declining = settle(invitations(b.db).respond(token, 'DECLINED'));
      const pid = await b.reached;
      const reporting = settle(deaths().submitReport(reporter, { confirmReport: true }));
      expect(await blockedOrSettled(prisma, pid, reporting)).toBe('blocked');
      b.open();
      const [d, r] = await Promise.all([declining, reporting]);
      expect([status(d), status(r)]).toEqual(['ok', 404]);
      expect(await caseOf(ownerId)).toEqual([]);
      expect(queue.afterReport).not.toHaveBeenCalled();
    });
  });

  describe('account-state change (admin suspend) vs admin verify', () => {
    const readyCase = async () => {
      const { ownerId, contacts: [a] } = await fixture('a');
      const past = new Date(Date.now() - 60_000);
      const kase = await prisma.deathVerificationCase.create({
        data: { ownerUserId: ownerId, status: 'READY_FOR_REVIEW', safetyNoticeSentAt: past, safeguardStartedAt: past, safeguardEndsAt: past, requiredConfirmations: 1 },
      });
      await prisma.deathReport.create({
        data: { deathVerificationCaseId: kase.id, reportedByTrustedContactId: a.id, reporterFirstNameSnapshot: 'a', reporterEmailNormalized: a.email },
      });
      return { ownerId, caseId: kase.id };
    };
    const adminService = (db: PrismaService = prisma) => new AdminService(db, null as never, null as never, null as never);
    const userStatus = async (id: string) => (await prisma.user.findUniqueOrThrow({ where: { id } })).status;

    it('verify holds the account lock; a suspend waits and then loses with 409 (no SUSPENDED over PASSED)', async () => {
      const { ownerId, caseId } = await readyCase();
      const b = pausedPrisma(prisma, 'deathReport', 'findMany');
      const verifying = settle(deaths(b.db).verify(caseId, admin as never, verifyDto));
      const pid = await b.reached;
      const suspending = settle(adminService().suspend(ownerId, 'Fictional test.', admin as never));
      expect(await blockedOrSettled(prisma, pid, suspending)).toBe('blocked');
      b.open();
      const [v, s] = await Promise.all([verifying, suspending]);
      expect([status(v), status(s)]).toEqual(['ok', 409]);
      expect(await userStatus(ownerId)).toBe('PASSED');
      expect(queue.afterVerify).toHaveBeenCalledOnce();
    });

    it('a suspend holding the account row first: verify waits, then completes and the account becomes PASSED', async () => {
      const { ownerId, caseId } = await readyCase();
      const b = pausedPrisma(prisma, 'auditLog', 'create'); // SUSPENDED written, not committed
      const suspending = settle(adminService(b.db).suspend(ownerId, 'Fictional test.', admin as never));
      const pid = await b.reached;
      const verifying = settle(deaths().verify(caseId, admin as never, verifyDto));
      expect(await blockedOrSettled(prisma, pid, verifying)).toBe('blocked');
      b.open();
      const [s, v] = await Promise.all([suspending, verifying]);
      expect([status(s), status(v)]).toEqual(['ok', 'ok']);
      // Existing behaviour, recorded: a verified death supersedes a suspension.
      expect(await userStatus(ownerId)).toBe('PASSED');
      expect((await prisma.deathVerificationCase.findUniqueOrThrow({ where: { id: caseId } })).status).toBe('VERIFIED');
    });
  });
});
