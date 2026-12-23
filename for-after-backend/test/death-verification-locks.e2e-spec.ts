import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import type { DeathVerificationQueue } from '../src/death-verification/death-verification-queue.service.js';
import {
  CASE_CLOSED,
  DeathVerificationService,
  NOT_ACCEPTING_REPORTS,
  type Reporter,
} from '../src/death-verification/death-verification.service.js';
import { AuditActorType } from '../src/generated/prisma/client.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

// PROD-002 regression (Production Readiness Step 1): verify() locked the case
// and then the User (PASSED update), submitReport() the User and then the
// case, so the two deadlocked (40P01, a 500). Every interleaving below runs
// through the real service methods on PostgreSQL. A barrier pauses one
// transaction right after it holds its row locks; the other is started and
// observed WAITING ON A LOCK in pg_stat_activity (no sleeps decide order);
// then the barrier opens. Fake queue (counts side-effect calls), no HTTP, no
// guards: this suite is about transaction behaviour only. Fictional rows.
describe('Death verification lock order (PROD-002, e2e)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  const run = Date.now();
  const emails: string[] = [];
  let admin: { type: AuditActorType; userId: string };
  const queue = { afterReport: vi.fn(async () => undefined) };
  const dto = { verifiedDeathAt: new Date(Date.now() - 86_400_000).toISOString(), confirmVerification: true } as never;

  // ─── barrier ──────────────────────────────────────────────────────────────
  /** reached: resolves with the paused transaction's backend pid. */
  type Barrier = { reached: Promise<number>; open: () => void };
  /** A DeathVerificationService whose transactions pause before the first `model.method` call. */
  const pausedAt = (model: string, method: string): [DeathVerificationService, Barrier] => {
    let hit!: (pid: number) => void;
    let open!: () => void;
    const reached = new Promise<number>((r) => (hit = r));
    const gate = new Promise<void>((r) => (open = r));
    let armed = true;
    const bind = <T extends object>(target: T, key: PropertyKey) => {
      const v = Reflect.get(target, key) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    };
    const wrapTx = (tx: { $queryRaw: PrismaService['$queryRaw'] }) =>
      new Proxy(tx, {
        get: (t, k) =>
          k !== model
            ? bind(t, k)
            : new Proxy(Reflect.get(t, k) as object, {
                get: (m, mk) => {
                  const fn = bind(m, mk) as (...a: unknown[]) => unknown;
                  if (mk !== method || !armed) return fn;
                  return async (...args: unknown[]) => {
                    armed = false;
                    const [{ pid }] = await t.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
                    hit(pid);
                    await gate;
                    return fn(...args);
                  };
                },
              }),
      });
    const gated = new Proxy(prisma, {
      get: (t, k) =>
        k === '$transaction'
          ? (fn: (tx: object) => unknown, opts?: object) =>
              t.$transaction((tx) => fn(wrapTx(tx)) as Promise<unknown>, opts)
          : bind(t, k),
    });
    return [new DeathVerificationService(gated, queue as unknown as DeathVerificationQueue), { reached, open }];
  };
  const plain = () => new DeathVerificationService(prisma, queue as unknown as DeathVerificationQueue);

  /** Resolves once some backend is blocked by the paused transaction (pid). */
  const blockedBy = async (pid: number) => {
    const end = Date.now() + 10_000;
    while (Date.now() < end) {
      const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
      if (n > 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('nothing became blocked by the paused transaction');
  };
  const settle = <T>(p: Promise<T>) =>
    p.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );

  // ─── fixtures ─────────────────────────────────────────────────────────────
  /** A READY_FOR_REVIEW case (notice sent, safeguard over) with one report by A; B has not reported. */
  const fixture = async (requiredConfirmations: number) => {
    const n = emails.length;
    const email = `locks.owner.${n}.${run}@example.test`;
    emails.push(email);
    const owner = await prisma.user.create({ data: { email, passwordHash: 'x', firstName: 'Fictional' } });
    const [a, b] = await Promise.all(
      ['a', 'b'].map((x) =>
        prisma.trustedContact.create({
          data: { ownerUserId: owner.id, firstName: x, email: `locks.${x}.${n}.${run}@example.test` },
          select: { id: true, ownerUserId: true, firstName: true, lastName: true, email: true, mobile: true },
        }),
      ),
    );
    const past = new Date(Date.now() - 60_000);
    const kase = await prisma.deathVerificationCase.create({
      data: {
        ownerUserId: owner.id,
        status: 'READY_FOR_REVIEW',
        safetyNoticeSentAt: past,
        safeguardStartedAt: past,
        safeguardEndsAt: past,
        requiredConfirmations,
      },
    });
    await prisma.deathReport.create({
      data: {
        deathVerificationCaseId: kase.id,
        reportedByTrustedContactId: a.id,
        reporterFirstNameSnapshot: a.firstName,
        reporterEmailNormalized: a.email,
      },
    });
    return { ownerId: owner.id, caseId: kase.id, b: b as Reporter };
  };
  /** The after-death cancellation request, written with the verification (never without it). */
  const cancellations = (userId: string) => prisma.afterDeathCancellation.count({ where: { userId } });
  const state = async (caseId: string, ownerId: string) => {
    const kase = await prisma.deathVerificationCase.findUniqueOrThrow({
      where: { id: caseId },
      select: { status: true, _count: { select: { reports: true } } },
    });
    const events = await prisma.deathVerificationAuditEvent.findMany({
      where: { deathVerificationCaseId: caseId },
      select: { eventType: true },
    });
    const user = await prisma.user.findUniqueOrThrow({ where: { id: ownerId }, select: { status: true } });
    return {
      status: kase.status,
      reports: kase._count.reports,
      userStatus: user.status,
      decisions: events.map((e) => e.eventType).filter((t) => t !== 'REPORT_RECEIVED'),
      cases: await prisma.deathVerificationCase.count({ where: { ownerUserId: ownerId } }),
    };
  };

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule],
    }).compile();
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    const adminEmail = `locks.admin.${run}@example.test`;
    emails.push(adminEmail);
    const row = await prisma.user.create({ data: { email: adminEmail, passwordHash: 'x', role: 'ADMIN' } });
    admin = { type: AuditActorType.ADMIN, userId: row.id };
  });

  beforeEach(() => {
    queue.afterReport.mockClear();
  });

  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { email: { in: emails } } });
    await moduleRef?.close();
  });

  it('verify holds its locks, a report arrives: no deadlock; verify wins, the report gets 409', async () => {
    const f = await fixture(1);
    const [verifier, barrier] = pausedAt('deathReport', 'findMany'); // after verify's row locks
    const verifying = settle(verifier.verify(f.caseId, admin as never, dto));
    const pid = await barrier.reached;
    const reporting = settle(plain().submitReport(f.b, { confirmReport: true }));
    await blockedBy(pid);
    barrier.open();
    const [v, r] = await Promise.all([verifying, reporting]);
    expect(v.ok).toBe(true);
    expect(r.ok ? r.value : (r.error as { status?: number; message: string })).toMatchObject({
      status: 409,
      message: NOT_ACCEPTING_REPORTS,
    });
    expect(await state(f.caseId, f.ownerId)).toEqual({
      status: 'VERIFIED',
      reports: 1,
      userStatus: 'PASSED',
      decisions: ['ADMIN_VERIFIED'],
      cases: 1,
    });
    expect(await cancellations(f.ownerId)).toBe(1);
    expect(queue.afterReport).not.toHaveBeenCalled();
  });

  it('a report holds its locks, verify arrives: verify waits and counts the new confirmation', async () => {
    const f = await fixture(2); // A alone does not meet 2: only B's report makes verify possible
    const [reporter, barrier] = pausedAt('deathReport', 'create'); // after the report's row locks
    const reporting = settle(reporter.submitReport(f.b, { confirmReport: true }));
    const pid = await barrier.reached;
    const verifying = settle(plain().verify(f.caseId, admin as never, dto));
    await blockedBy(pid);
    barrier.open();
    const [r, v] = await Promise.all([reporting, verifying]);
    expect(r).toMatchObject({ ok: true, value: { status: 'READY_FOR_REVIEW' } });
    expect(v.ok).toBe(true);
    expect(await state(f.caseId, f.ownerId)).toEqual({
      status: 'VERIFIED',
      reports: 2,
      userStatus: 'PASSED',
      decisions: ['ADMIN_VERIFIED'],
      cases: 1,
    });
    expect(await cancellations(f.ownerId)).toBe(1);
    expect(queue.afterReport).not.toHaveBeenCalled(); // not a PENDING_VERIFICATION case
  });

  it.each([
    ['confirmAlive', 'CANCELLED', 'CUSTOMER_CONFIRMED_ALIVE'],
    ['reject', 'REJECTED', 'ADMIN_REJECTED'],
  ] as const)('%s commits first, verify waits: verify gets 409, nobody is marked PASSED', async (other, status, event) => {
    const f = await fixture(1);
    const [svc, barrier] = pausedAt('deathVerificationAuditEvent', 'create'); // after its conditional update
    const first = settle<unknown>(
      other === 'confirmAlive'
        ? svc.confirmAlive(f.ownerId)
        : svc.reject(f.caseId, admin as never, { confirmRejection: true } as never),
    );
    const pid = await barrier.reached;
    const verifying = settle(plain().verify(f.caseId, admin as never, dto));
    await blockedBy(pid);
    barrier.open();
    const [o, v] = await Promise.all([first, verifying]);
    expect(o.ok).toBe(true);
    expect(v.ok ? v.value : (v.error as { status?: number })).toMatchObject({ status: 409 });
    expect(await state(f.caseId, f.ownerId)).toEqual({
      status,
      reports: 1,
      userStatus: 'ACTIVE',
      decisions: [event],
      cases: 1,
    });
    expect(await cancellations(f.ownerId)).toBe(0);
  });

  it.each(['confirmAlive', 'reject'] as const)(
    'verify commits first, %s waits: it gets 409 and changes nothing',
    async (other) => {
      const f = await fixture(1);
      const [verifier, barrier] = pausedAt('deathReport', 'findMany');
      const verifying = settle(verifier.verify(f.caseId, admin as never, dto));
      const pid = await barrier.reached;
      const second = settle<unknown>(
        other === 'confirmAlive'
          ? plain().confirmAlive(f.ownerId)
          : plain().reject(f.caseId, admin as never, { confirmRejection: true } as never),
      );
      await blockedBy(pid);
      barrier.open();
      const [v, o] = await Promise.all([verifying, second]);
      expect(v.ok).toBe(true);
      expect(o.ok ? o.value : (o.error as { status?: number; message?: string })).toMatchObject({
        status: 409,
        ...(other === 'confirmAlive' ? { message: CASE_CLOSED } : {}),
      });
      expect(await state(f.caseId, f.ownerId)).toEqual({
        status: 'VERIFIED',
        reports: 1,
        userStatus: 'PASSED',
        decisions: ['ADMIN_VERIFIED'],
        cases: 1,
      });
      expect(await cancellations(f.ownerId)).toBe(1);
    },
  );
});
