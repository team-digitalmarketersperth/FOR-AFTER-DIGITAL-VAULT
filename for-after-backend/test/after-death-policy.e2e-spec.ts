import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Stripe from 'stripe';
import { AfterDeathCancellationService } from '../src/billing/after-death-cancellation.service.js';
import { AfterDeathCaseService } from '../src/billing/after-death-case.service.js';
import { AFTER_DEATH_POLICY_VERSION } from '../src/billing/billing-access.js';
import { BillingService } from '../src/billing/billing.service.js';
import { StripeGateway } from '../src/billing/stripe-gateway.js';
import type { DeathVerificationQueue } from '../src/death-verification/death-verification-queue.service.js';
import { DeathVerificationService, type Reporter } from '../src/death-verification/death-verification.service.js';
import { EmailSendError } from '../src/email/email-provider.js';
import { AuditActorType, UserRole, type Prisma } from '../src/generated/prisma/client.js';
import { MessageReleaseService, RELEASE_FAILED_AFTER_MS } from '../src/message-release/message-release.service.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { FakeEmailProvider } from './fake-email.js';

// The after-death policy (docs/billing.md §7) on real PostgreSQL with the real services: scheduled messages go on, and
// the subscription does not renew unless staff approve that one renewal. Stripe is a fake holding subscriptions and sessions
// (nothing reaches Stripe, nothing is charged). run() claims every due request in the database, so this suite runs
// alone (EXCLUSIVE_SUITES). Fictional people.
describe('After-death policy (e2e, PostgreSQL, Stripe faked)', () => {
  const DAY = 86_400_000;
  const MIN = 60_000;
  const WHSEC = 'whsec_test_fictional_secret_for_after_death';
  const PRICE = { month: 'price_adp_complete_month', year: 'price_adp_complete_year' };
  const run = Date.now();
  const emails: string[] = [];
  const customers: string[] = [];
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let admin: { type: AuditActorType; userId: string };

  // ─── Stripe, faked ────────────────────────────────────────────────────────
  const subs = new Map<string, Stripe.Subscription>();
  const open = new Map<string, string[]>(); // subscription → unpaid invoices
  const drafts = new Map<string, string[]>(); // subscription → renewal invoices not charged yet
  const sessions = new Map<string, { id: string; status: string; expires_at: number; url: string }>();
  const sec = (ms: number) => Math.floor(ms / 1000);
  const fake = {
    createCustomer: vi.fn(async (userId: string) => {
      customers.push(`cus_adp_${userId}`);
      return { id: `cus_adp_${userId}`, livemode: false } as Stripe.Customer;
    }),
    createCheckout: vi.fn(async (input: { idempotencyKey: string; expiresAt: Date }) => {
      const id = `cs_${input.idempotencyKey}`;
      const s = sessions.get(id) ?? { id, status: 'open', expires_at: sec(input.expiresAt.getTime()), url: `https://checkout.stripe.example/${id}` };
      sessions.set(id, s);
      return s as unknown as Stripe.Checkout.Session;
    }),
    retrieveCheckout: vi.fn(async (id: string) => sessions.get(id) as unknown as Stripe.Checkout.Session),
    expireCheckout: vi.fn(async (id: string) => {
      const s = sessions.get(id)!;
      if (s.status !== 'open') throw new Error('only an open session can be expired (fake)');
      s.status = 'expired';
      return s as unknown as Stripe.Checkout.Session;
    }),
    retrievePrice: vi.fn(async (id: string) => ({
      id, active: true, livemode: false, type: 'recurring', currency: 'aud', unit_amount: 1999,
      recurring: { interval: id === PRICE.year ? 'year' : 'month', interval_count: 1, usage_type: 'licensed' },
    }) as Stripe.Price),
    retrieveSubscription: vi.fn(async (id: string) => subs.get(id)!),
    paidInvoices: vi.fn(async (): Promise<Stripe.Invoice[]> => []),
    listSubscriptions: vi.fn(async (cus: string) => [...subs.values()].filter((s) => s.customer === cus)),
    openInvoices: vi.fn(async (id: string) => (open.get(id) ?? []).map((i) => ({ id: i }) as Stripe.Invoice)),
    draftRenewals: vi.fn(async (id: string) => (drafts.get(id) ?? []).map((i) => ({ id: i }) as Stripe.Invoice)),
    resumeRenewal: vi.fn(async (id: string) => Object.assign(subs.get(id)!, { cancel_at_period_end: false })),
    pauseInvoice: vi.fn(async (id: string) => ({ id })),
    pauseCollection: vi.fn(async (id: string) => Object.assign(subs.get(id)!, { pause_collection: { behavior: 'keep_as_draft', resumes_at: null } })),
    cancelAtPeriodEnd: vi.fn(async (id: string) => {
      const s = subs.get(id)!;
      s.cancel_at_period_end = true;
      return s;
    }),
  };
  const setSub = (id: string, userId: string, opts: { price?: string; status?: string; end?: number; cancelAt?: number } = {}) => {
    subs.set(id, {
      id,
      object: 'subscription',
      customer: `cus_adp_${userId}`,
      status: opts.status ?? 'active',
      livemode: false,
      created: sec(Date.now()),
      cancel_at_period_end: false,
      cancel_at: opts.cancelAt ? sec(opts.cancelAt) : null,
      items: { data: [{ price: { id: opts.price ?? PRICE.month, unit_amount: 2199, currency: 'aud' }, quantity: 1, current_period_end: sec(opts.end ?? Date.now() + 20 * DAY) }] },
    } as unknown as Stripe.Subscription);
    return id;
  };

  // ─── services ─────────────────────────────────────────────────────────────
  const env = (over: Record<string, string> = {}) => {
    const values: Record<string, string> = {
      BILLING_ENABLED: 'true',
      BILLING_ENFORCE_FROM: new Date(run - MIN).toISOString(),
      BILLING_CHECKOUT_RECONCILE_INTERVAL_SECONDS: '0',
      STRIPE_SECRET_KEY: 'sk_test_fictional_not_a_real_key',
      STRIPE_WEBHOOK_SECRET: WHSEC,
      STRIPE_PRICE_COMPLETE_MONTHLY: PRICE.month,
      STRIPE_PRICE_COMPLETE_ANNUAL: PRICE.year,
      FRONTEND_URL: 'http://app.test',
      OPS_ALERT_EMAIL: 'ops@example.test',
      ...over,
    };
    return { get: (k: string) => values[k] } as unknown as ConfigService;
  };
  const services = (over: Record<string, string> = {}) => {
    const config = env(over);
    const stripe = Object.assign(new StripeGateway(config), fake) as unknown as StripeGateway;
    const billing = new BillingService(prisma, stripe, config);
    const email = new FakeEmailProvider();
    const cancellations = new AfterDeathCancellationService(prisma, stripe, billing, email, config);
    return { billing, email, cancellations, cases: new AfterDeathCaseService(prisma, stripe, cancellations) };
  };
  const queue = { afterReport: vi.fn(async () => undefined) } as unknown as DeathVerificationQueue;
  const deaths = (db = prisma) => new DeathVerificationService(db, queue);
  const verifyDto = { verifiedDeathAt: new Date(run - DAY).toISOString(), confirmVerification: true } as never;

  // ─── fixtures ─────────────────────────────────────────────────────────────
  /** A living Customer with one Recipient and a case an admin may verify. */
  const person = async () => {
    const n = emails.length;
    const email = `adp.${n}.${run}@example.test`;
    emails.push(email);
    const user = await prisma.user.create({ data: { email, passwordHash: 'x', firstName: 'Fictional', emailVerifiedAt: new Date() } });
    const contact: Reporter = await prisma.trustedContact.create({
      data: { ownerUserId: user.id, firstName: 'Tess', email: `adp.tc.${n}.${run}@example.test` },
      select: { id: true, ownerUserId: true, firstName: true, lastName: true, email: true, mobile: true },
    });
    const recipient = await prisma.recipient.create({ data: { ownerUserId: user.id, firstName: 'Rita', email: `adp.r.${n}.${run}@example.test` } });
    const past = new Date(Date.now() - MIN);
    const kase = await prisma.deathVerificationCase.create({
      data: { ownerUserId: user.id, status: 'READY_FOR_REVIEW', safetyNoticeSentAt: past, safeguardStartedAt: past, safeguardEndsAt: past, requiredConfirmations: 1 },
    });
    await prisma.deathReport.create({
      data: { deathVerificationCaseId: kase.id, reportedByTrustedContactId: contact.id, reporterFirstNameSnapshot: 'Tess', reporterEmailNormalized: contact.email },
    });
    return { id: user.id, caseId: kase.id, recipientId: recipient.id };
  };
  type Person = Awaited<ReturnType<typeof person>>;
  const subscriber = async (opts: Parameters<typeof setSub>[2] = {}) => {
    const p = await person();
    customers.push(`cus_adp_${p.id}`);
    await prisma.billingAccount.create({ data: { userId: p.id, stripeCustomerId: `cus_adp_${p.id}`, livemode: false, stripeSubscriptionId: `sub_adp_${p.id}` } });
    return { ...p, sub: setSub(`sub_adp_${p.id}`, p.id, opts) };
  };
  const message = (p: Person, schedule: Omit<Prisma.MessageScheduleUncheckedCreateWithoutMessageInput, 'messageId'>) =>
    prisma.message.create({
      data: {
        ownerUserId: p.id, title: 'Fictional', textContent: 'Fictional.', status: 'SCHEDULED',
        recipients: { create: { recipientId: p.recipientId } },
        schedule: { create: schedule },
      },
    });
  const overdue = (p: Person) => message(p, { triggerType: 'FIXED_DATE', scheduledFor: new Date(Date.now() - 1000) });
  const verify = (p: Person, db = prisma) => deaths(db).verify(p.caseId, admin as never, verifyDto);
  const request = (p: Person) => prisma.afterDeathCancellation.findUnique({ where: { userId: p.id } });
  const userStatus = async (p: Person) => (await prisma.user.findUniqueOrThrow({ where: { id: p.id } })).status;
  const webhook = (billing: BillingService, type: string, object: object) => {
    const payload = JSON.stringify({ id: `evt_${randomUUID().replace(/-/g, '')}`, object: 'event', type, livemode: false, created: sec(Date.now()), data: { object } });
    return billing.webhook(Buffer.from(payload), Stripe.webhooks.generateTestHeaderString({ payload, secret: WHSEC }));
  };

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule] }).compile();
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    const email = `adp.admin.${run}@example.test`;
    emails.push(email);
    admin = { type: AuditActorType.ADMIN, userId: (await prisma.user.create({ data: { email, passwordHash: 'x', role: 'ADMIN' } })).id };
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { email: { in: emails } } });
    await moduleRef?.close();
  });

  describe('scheduled messages after a verified death (Task 24)', () => {
    const releases = () => new MessageReleaseService(prisma, new ConfigService());
    const later = (days: number) => new Date(Date.now() + days * DAY);
    const arrive = (messageId: string) => prisma.messageSchedule.update({ where: { messageId }, data: { scheduledFor: new Date(Date.now() - 1000) } });
    const renews = (p: { sub: string }) => !subs.get(p.sub)!.cancel_at_period_end;
    /** On hold with something still to send, so staff may approve one renewal. */
    const undecided = async (p: { id: string }) => (await request(p as never))!.confirmedAt === null;
    const HOUR = 60 * MIN;

    // Staff approve the renewal the case shows, after checking the person with authority.
    const YES = { decision: 'APPROVED', authority: 'EXECUTOR', identityVerified: true, authorityVerified: true, scopeVerified: true, note: 'Fictional check.' };
    const periodEnd = (p: { sub: string }) => new Date(subs.get(p.sub)!.items.data[0]!.current_period_end * 1000).toISOString();
    const add = (s: ReturnType<typeof services>, p: Person, dto: object, role: UserRole = UserRole.SUPER_ADMIN) => s.cases.add(p.caseId, admin as never, role, dto as never);
    const approve = (s: ReturnType<typeof services>, p: Person & { sub: string }, over: object = {}, role?: UserRole) =>
      add(s, p, { kind: 'RENEWAL', ...YES, billingInformationShared: true, renewalDate: periodEnd(p), ...over }, role);

    it('messages still to come: the renewal is on hold, recorded and staff told; nothing is released, held or deleted by it', async () => {
      const p = await subscriber();
      const m = await message(p, { triggerType: 'FIXED_DATE', scheduledFor: later(400) });
      await verify(p);
      const s = services();
      await s.cancellations.run();
      expect(renews(p)).toBe(false);
      expect(subs.get(p.sub)!.status).toBe('active'); // the paid time stays
      expect(await request(p)).toMatchObject({ confirmedAt: null, heldSubscriptionIds: [p.sub], assignedToUserId: admin.userId, renewalAmountCents: 2199, renewalCurrency: 'aud' });
      expect(s.email.sent).toHaveLength(1);
      expect(s.email.sent[0]).toMatchObject({ to: 'ops@example.test' });
      expect(s.email.sent[0]!.text).not.toMatch(/@example\.test|Fictional/);
      expect(await prisma.messageSchedule.findUniqueOrThrow({ where: { messageId: m.id } })).toMatchObject({ releaseBlockedAt: null });
      expect((await prisma.message.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('SCHEDULED');
      await s.cancellations.run(new Date(Date.now() + 2 * HOUR)); // looked at again: no second email
      expect(s.email.sent).toHaveLength(1);
      expect(fake.resumeRenewal).not.toHaveBeenCalled();
    });

    it('an approval covers exactly one renewal; the next one is on hold again', async () => {
      const p = await subscriber();
      await message(p, { triggerType: 'FIXED_DATE', scheduledFor: later(400) });
      await verify(p);
      const s = services();
      await s.cancellations.run();
      await prisma.billingAccount.update({ where: { userId: p.id }, data: { currentPeriodEnd: new Date(periodEnd(p)) } });
      expect((await approve(s, p)).renewal).toMatchObject({ status: 'APPROVED', amountCents: 2199 });
      await s.cancellations.run(new Date(Date.now() + 1000));
      expect(renews(p)).toBe(true);
      await s.cancellations.run(new Date(Date.now() + 2 * HOUR));
      expect(renews(p)).toBe(true);
      // Stripe renews it: a new period, and its draft invoice is the approved one, so it is not paused.
      const item = subs.get(p.sub)!.items.data[0]!;
      Object.assign(item, { current_period_start: item.current_period_end, current_period_end: item.current_period_end + 30 * 86400 });
      drafts.set(p.sub, ['in_approved']);
      await s.cancellations.run(new Date(Date.now() + 4 * HOUR));
      expect(renews(p)).toBe(false);
      expect(fake.pauseInvoice).not.toHaveBeenCalled();
      expect(await prisma.auditLog.count({ where: { eventType: 'AFTER_DEATH_CASE_UPDATED', subjectId: p.id } })).toBe(1);
    });

    it('no approval without authority, the shared facts, the right date, a super admin, or a message to send', async () => {
      const p = await subscriber();
      const m = await message(p, { triggerType: 'FIXED_DATE', scheduledFor: later(400) });
      await verify(p);
      const s = services();
      await s.cancellations.run();
      for (const [over, status] of [
        [{ authority: undefined }, 400], [{ identityVerified: false }, 400], [{ authorityVerified: undefined }, 400], [{ scopeVerified: false }, 400],
        [{ billingInformationShared: false }, 400], [{ renewalDate: later(3).toISOString() }, 409],
      ] as const) await expect(approve(s, p, over)).rejects.toMatchObject({ status });
      await expect(approve(s, p, {}, UserRole.ADMIN)).rejects.toMatchObject({ status: 403 });
      subs.get(p.sub)!.pause_collection = { behavior: 'keep_as_draft', resumes_at: null };
      await expect(approve(s, p)).rejects.toMatchObject({ status: 409 });
      subs.get(p.sub)!.pause_collection = null;
      await approve(s, p, { decision: 'DECLINED' });
      await approve(s, p, { decision: 'MORE_INFORMATION_NEEDED' });
      await add(s, p, { kind: 'COMMUNICATION', note: 'Told the executor the date.' });
      await prisma.messageSchedule.update({ where: { messageId: m.id }, data: { releaseBlockedAt: new Date(), releaseBlockedReason: 'RELEASE_FAILED' } });
      await expect(approve(s, p)).rejects.toMatchObject({ status: 409 });
      await s.cancellations.run(new Date(Date.now() + 2 * HOUR));
      expect(renews(p)).toBe(false);
      expect(fake.resumeRenewal).not.toHaveBeenCalled();
      expect(await prisma.afterDeathCaseEntry.count({ where: { cancellation: { userId: p.id } } })).toBe(3);
    });

    it('three requests, three effects: cancelling the renewal, stopping one message, closing the account', async () => {
      const [p, other] = [await subscriber(), await subscriber()];
      const [one, two, theirs] = [await overdue(p), await message(p, { triggerType: 'FIXED_DATE', scheduledFor: later(400) }), await overdue(other)];
      await verify(p);
      const s = services();
      await s.cancellations.run();
      await add(s, p, { kind: 'ACCOUNT_CLOSURE', ...YES });
      expect(await prisma.user.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ deletedAt: null });
      expect((await request(p))!.renewalCancelledAt).toBeNull();

      await expect(add(s, p, { kind: 'STOP_DELIVERY', messageId: theirs.id, ...YES })).rejects.toMatchObject({ status: 404 });
      const seen = await add(s, p, { kind: 'STOP_DELIVERY', messageId: one.id, ...YES }, UserRole.ADMIN);
      expect(seen.renewal).toMatchObject({ status: 'ON_HOLD', amountCents: null, canApprove: false });
      expect(JSON.stringify(seen.messages)).not.toContain('Fictional');
      expect(await releases().release(one.id)).toMatchObject({ result: 'blocked', reason: 'stopped by an approved request' });
      expect(await prisma.messageSchedule.findUniqueOrThrow({ where: { messageId: two.id } })).toMatchObject({ releaseBlockedAt: null });

      await add(s, p, { kind: 'CANCEL_RENEWAL', ...YES });
      await expect(approve(s, p)).rejects.toMatchObject({ status: 409 });
      await s.cancellations.run(new Date(Date.now() + 1000));
      expect(renews(p)).toBe(false);
      expect((await request(p))!.confirmedAt).not.toBeNull();
      expect((await prisma.message.findUniqueOrThrow({ where: { id: two.id } })).status).toBe('SCHEDULED'); // still sent while the plan lasts
      await arrive(two.id);
      expect(await releases().release(two.id)).toMatchObject({ result: 'released' });
    });

    it('an approved renewal is withdrawn when its last message goes out first', async () => {
      const p = await subscriber();
      const m = await message(p, { triggerType: 'FIXED_DATE', scheduledFor: later(400) });
      await verify(p);
      const s = services();
      await s.cancellations.run();
      await approve(s, p);
      await s.cancellations.run(new Date(Date.now() + 1000));
      expect(renews(p)).toBe(true);
      await arrive(m.id);
      expect(await releases().release(m.id)).toMatchObject({ result: 'released', grants: 1 });
      await s.cancellations.run(new Date(Date.now() + 1000));
      expect(renews(p)).toBe(false);
      expect((await request(p))!.confirmedAt).not.toBeNull();
    });

    it('a renewal invoice made just before the hold is stopped before it is charged', async () => {
      const p = await subscriber();
      drafts.set(p.sub, ['in_draft']);
      await message(p, { triggerType: 'FIXED_DATE', scheduledFor: later(400) });
      await verify(p);
      const { cancellations } = services();
      await cancellations.run();
      expect(fake.pauseInvoice.mock.calls).toEqual([['in_draft']]);
      expect(await request(p)).toMatchObject({ pausedInvoiceIds: ['in_draft'], collectionPausedAt: expect.any(Date) });
      expect(renews(p)).toBe(false);
    });

    it('one the Customer or a representative already cancelled is never renewed for a message', async () => {
      const p = await subscriber();
      subs.get(p.sub)!.cancel_at_period_end = true;
      await message(p, { triggerType: 'FIXED_DATE', scheduledFor: later(400) });
      await verify(p);
      await services().cancellations.run();
      expect(renews(p)).toBe(false);
      expect(await request(p)).toMatchObject({ confirmedAt: expect.any(Date), heldSubscriptionIds: [] });
      await expect(approve(services(), p)).rejects.toMatchObject({ status: 409 });
    });

    it('a yearly message with a last year leaves something to approve until that year, then is finished', async () => {
      const p = await subscriber();
      const year = new Date().getUTCFullYear();
      const yearly = { triggerType: 'ANNIVERSARY' as const, timezone: 'Australia/Perth', localTime: '09:00', annualMonth: 6, annualDay: 15 };
      const m = await message(p, { ...yearly, lastYear: year + 1 });
      const occ = await prisma.messageRecipientRelease.create({ data: { messageId: m.id, recipientId: p.recipientId, occurrenceYear: year + 1, dueAt: later(200) } });
      await verify(p);
      const { cancellations } = services();
      await cancellations.run();
      expect(await undecided(p)).toBe(true);
      await prisma.messageRecipientRelease.update({ where: { id: occ.id }, data: { dueAt: new Date(Date.now() - 1000) } });
      expect(await releases().releaseOccurrence(occ.id)).toMatchObject({ result: 'occurrence_released', next: null });
      expect((await prisma.message.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('RELEASED');
      await cancellations.run(new Date(Date.now() + 1000));
      expect(await undecided(p)).toBe(false);
      expect(renews(p)).toBe(false);
    });

    it('nothing without an end, or that can’t be released, leaves a renewal to approve', async () => {
      const p = await subscriber();
      const endless = await message(p, { triggerType: 'ANNIVERSARY', timezone: 'Australia/Perth', localTime: '09:00', annualMonth: 6, annualDay: 15 });
      await prisma.messageRecipientRelease.create({ data: { messageId: endless.id, recipientId: p.recipientId, occurrenceYear: new Date().getUTCFullYear() + 1, dueAt: later(200) } });
      await message(p, { triggerType: 'ON_DEATH' });
      await message(p, { triggerType: 'FIXED_DATE', scheduledFor: later(-1), releaseBlockedAt: new Date(), releaseBlockedReason: 'PLAN_ENDED' });
      const deleted = await message(p, { triggerType: 'FIXED_DATE', scheduledFor: later(5) });
      await prisma.message.update({ where: { id: deleted.id }, data: { deletedAt: new Date() } });
      await verify(p);
      await services().cancellations.run();
      expect(await undecided(p)).toBe(false);
      expect(renews(p)).toBe(false);
    });

    it('a release that keeps failing for a day is held for review and leaves no renewal to approve; a retry can still release it', async () => {
      const p = await subscriber();
      const m = await overdue(p);
      await verify(p);
      const { cancellations } = services();
      const t = Date.now();
      expect(await releases().recordFailure(m.id, undefined, new Date(t))).toBe(false);
      expect(await releases().recordFailure(m.id, undefined, new Date(t + RELEASE_FAILED_AFTER_MS - 1))).toBe(false);
      await cancellations.run(new Date(t));
      expect(await undecided(p)).toBe(true);
      expect(await releases().recordFailure(m.id, undefined, new Date(t + RELEASE_FAILED_AFTER_MS))).toBe(true);
      expect(await prisma.messageSchedule.findUniqueOrThrow({ where: { messageId: m.id } })).toMatchObject({ releaseBlockedReason: 'RELEASE_FAILED' });
      await cancellations.run(new Date(t + 2 * HOUR));
      expect(await undecided(p)).toBe(false);
      expect(renews(p)).toBe(false);
      expect(await releases().release(m.id)).toMatchObject({ result: 'released' });
    });

    it('a message stuck for days for a reason nobody recorded stops counting, so it can’t keep a renewal open for ever', async () => {
      const p = await subscriber();
      await overdue(p);
      await verify(p);
      const { cancellations } = services();
      await cancellations.run(new Date(Date.now() + 2 * DAY));
      expect(await undecided(p)).toBe(true);
      await cancellations.run(new Date(Date.now() + 3 * DAY + HOUR));
      expect(await undecided(p)).toBe(false);
      expect(renews(p)).toBe(false);
    });

    it('a death verified before this release: the migration holds its messages, and nothing releases or renews for them', async () => {
      const [old, living] = [await subscriber(), await subscriber()];
      const yearly = { triggerType: 'ANNIVERSARY' as const, timezone: 'Australia/Perth', localTime: '09:00', annualMonth: 6, annualDay: 15, lastYear: new Date().getUTCFullYear() + 5 };
      const [once, every, other] = [await overdue(old), await message(old, yearly), await overdue(living)];
      const occ = await prisma.messageRecipientRelease.create({ data: { messageId: every.id, recipientId: old.recipientId, occurrenceYear: 2026, dueAt: later(-1) } });
      await verify(old);
      const sql = readFileSync('prisma/migrations/20261226110000_after_death_lifecycle/migration.sql', 'utf8');
      await prisma.$executeRawUnsafe(`${sql.slice(sql.indexOf('UPDATE "MessageSchedule"')).trim().replace(/;$/, '')} AND u.id = '${old.id}'::uuid`);
      expect(await releases().release(once.id)).toMatchObject({ result: 'blocked' });
      expect(await releases().releaseOccurrence(occ.id)).toMatchObject({ result: 'blocked' });
      expect(await releases().release(other.id)).not.toMatchObject({ reason: 'held for review after a verified death' });
      expect((await prisma.messageSchedule.findUniqueOrThrow({ where: { messageId: once.id } })).releaseBlockedReason).toBe('DEATH_REVIEW');
      await services().cancellations.run();
      expect(renews(old)).toBe(false);
    });

    it('Stripe refusing the pause never stops the renewal from being ended; it stays open and is tried again', async () => {
      const p = await subscriber({ status: 'past_due' });
      open.set(p.sub, ['in_9']);
      await verify(p);
      fake.pauseCollection.mockRejectedValueOnce(Object.assign(new Error('no permission'), { type: 'StripePermissionError' }));
      const { cancellations } = services();
      await cancellations.run();
      expect(renews(p)).toBe(false);
      const row = (await request(p))!;
      expect(row).toMatchObject({ confirmedAt: null, failures: 1, collectionPausedAt: null });
      await cancellations.run(row.nextAttemptAt);
      expect(await request(p)).toMatchObject({ confirmedAt: expect.any(Date), pausedInvoiceIds: ['in_9'] });
    });

    it('an unpaid renewal: collection is paused once for review, nothing is waived, and a resumed invoice is left alone', async () => {
      const p = await subscriber({ status: 'past_due' });
      open.set(p.sub, ['in_1']);
      await message(p, { triggerType: 'FIXED_DATE', scheduledFor: later(400) });
      await verify(p);
      const { cancellations, email } = services();
      await cancellations.run();
      expect(fake.pauseCollection.mock.calls).toEqual([[p.sub]]);
      expect(fake.pauseInvoice.mock.calls).toEqual([['in_1']]);
      expect(await request(p)).toMatchObject({ collectionPausedAt: expect.any(Date), pausedInvoiceIds: ['in_1'], confirmedAt: null });
      expect(email.sent).toHaveLength(2); // the pause, and the renewal on hold
      expect(email.sent[0]).toMatchObject({ kind: 'ops-alert', to: 'ops@example.test' });
      expect(email.sent[0]!.text).not.toMatch(/@example\.test|Fictional/);
      expect(await prisma.auditLog.count({ where: { eventType: 'AFTER_DEATH_COLLECTION_PAUSED', subjectId: p.id } })).toBe(1);
      // A reviewer resumed it: the next look changes nothing. A new unpaid invoice is paused too.
      await cancellations.run(new Date(Date.now() + 2 * HOUR));
      expect(fake.pauseInvoice).toHaveBeenCalledTimes(1);
      open.set(p.sub, ['in_1', 'in_2']);
      await cancellations.run(new Date(Date.now() + 4 * HOUR));
      expect(fake.pauseInvoice.mock.calls).toEqual([['in_1'], ['in_2']]);
      expect(email.sent).toHaveLength(3);
      expect(await undecided(p)).toBe(true);
      // Still unpaid when the grace ends: nothing can be sent any more, so it stops renewing.
      const graceEndsAt = new Date(Date.now() + 5 * HOUR);
      await prisma.billingAccount.update({ where: { userId: p.id }, data: { graceEndsAt } });
      await cancellations.run(new Date(graceEndsAt.getTime() + HOUR));
      expect(renews(p)).toBe(false);
    });
  });

  it('a pending report, then a rejected one: billing and delivery carry on unchanged', async () => {
    const p = await subscriber();
    const { cancellations } = services();
    const releases = new MessageReleaseService(prisma, new ConfigService());
    const [one, two] = [await overdue(p), await overdue(p)];
    await cancellations.run();
    expect(await releases.release(one.id)).toMatchObject({ result: 'released' });
    await deaths().reject(p.caseId, admin as never, { confirmRejection: true } as never);
    await cancellations.run();
    expect(await releases.release(two.id)).toMatchObject({ result: 'released' });
    expect(await request(p)).toBeNull();
    expect(fake.cancelAtPeriodEnd).not.toHaveBeenCalled();
    expect(subs.get(p.sub)!.cancel_at_period_end).toBe(false);
  });

  describe('subscription cancellation', () => {
    it.each([
      ['monthly', PRICE.month, 20 * DAY],
      ['annual', PRICE.year, 300 * DAY],
    ])('%s: set to end with the paid period, confirmed from Stripe, audited once', async (_name, price, left) => {
      const end = Date.now() + left;
      const p = await subscriber({ price, end });
      await verify(p);
      expect(await request(p)).toMatchObject({ confirmedAt: null, failures: 0 });
      const { cancellations } = services();
      await cancellations.run();
      expect(fake.cancelAtPeriodEnd.mock.calls).toEqual([[p.sub]]);
      expect(subs.get(p.sub)).toMatchObject({ status: 'active', cancel_at_period_end: true }); // not cancelled now
      expect(await request(p)).toMatchObject({ confirmedAt: expect.any(Date), endsAt: new Date(sec(end) * 1000), failingSince: null });
      // Nothing is left to do: later runs never touch it again.
      await cancellations.run(new Date(Date.now() + 2 * DAY));
      expect(fake.cancelAtPeriodEnd).toHaveBeenCalledTimes(1);
      expect(await prisma.auditLog.count({ where: { eventType: 'AFTER_DEATH_CANCELLATION_CONFIRMED', subjectId: p.id } })).toBe(1);
    });

    it('an earlier cancellation date is kept, never extended', async () => {
      const cancelAt = Date.now() + 5 * DAY;
      const p = await subscriber({ end: Date.now() + 20 * DAY, cancelAt });
      await verify(p);
      await services().cancellations.run();
      expect(fake.cancelAtPeriodEnd).not.toHaveBeenCalled();
      expect(await request(p)).toMatchObject({ confirmedAt: expect.any(Date), endsAt: new Date(sec(cancelAt) * 1000) });
    });

    it('no subscription at all: confirmed with nothing to end', async () => {
      const p = await person();
      await verify(p);
      await services().cancellations.run();
      expect(await request(p)).toMatchObject({ confirmedAt: expect.any(Date), endsAt: null });
    });

    it('works with app billing switched off', async () => {
      const p = await subscriber();
      await verify(p);
      const { billing, cancellations } = services({ BILLING_ENABLED: 'false' });
      expect(billing.policy.enabled).toBe(false);
      await cancellations.run();
      expect(subs.get(p.sub)!.cancel_at_period_end).toBe(true);
      expect((await request(p))!.confirmedAt).not.toBeNull();
    });

    it('Stripe failing: the verification stands, retries back off, operators get one alert a day, then it completes', async () => {
      const p = await subscriber();
      await verify(p);
      const { cancellations, email } = services();
      fake.cancelAtPeriodEnd.mockRejectedValue(Object.assign(new Error('down'), { type: 'StripeAPIError' }));
      let now = new Date();
      for (let i = 1; i <= 7; i++) {
        await cancellations.run(now);
        const row = (await request(p))!;
        expect(row).toMatchObject({ failures: i, confirmedAt: null });
        // Not due yet: another run in between does nothing.
        await cancellations.run(new Date(row.nextAttemptAt.getTime() - 1000));
        expect((await request(p))!.failures).toBe(i);
        expect(email.sent).toHaveLength(i < 5 ? 0 : 1);
        now = row.nextAttemptAt;
      }
      expect(await userStatus(p)).toBe('PASSED');
      expect(email.sent[0]).toMatchObject({ kind: 'ops-alert', to: 'ops@example.test' });
      expect(email.sent[0]!.text).toContain(p.id);
      expect(email.sent[0]!.text).not.toMatch(/@example\.test|Fictional/);
      fake.cancelAtPeriodEnd.mockImplementation(async (id: string) => Object.assign(subs.get(id)!, { cancel_at_period_end: true }));
      await cancellations.run(now);
      expect(await request(p)).toMatchObject({ confirmedAt: now, failures: 0, failingSince: null });
    });

    it('a failed alert email is tried again; Stripe answering without the change is not a success', async () => {
      const p = await subscriber();
      await verify(p);
      await prisma.afterDeathCancellation.update({ where: { userId: p.id }, data: { failures: 4 } });
      const { cancellations, email } = services();
      email.failures.push(new EmailSendError('provider_down', true));
      fake.cancelAtPeriodEnd.mockImplementationOnce(async (id: string) => subs.get(id)!); // accepted, still renewing
      await cancellations.run();
      const row = (await request(p))!;
      expect(row).toMatchObject({ failures: 5, confirmedAt: null, alertedAt: null });
      fake.cancelAtPeriodEnd.mockImplementationOnce(async (id: string) => subs.get(id)!);
      await cancellations.run(row.nextAttemptAt);
      expect(email.sent).toHaveLength(1);
      await cancellations.run((await request(p))!.nextAttemptAt);
      expect((await request(p))!.confirmedAt).not.toBeNull();
    });

    it('two API instances at once: one request to Stripe', async () => {
      const p = await subscriber();
      await verify(p);
      await Promise.all([services().cancellations.run(), services().cancellations.run()]);
      expect(fake.cancelAtPeriodEnd).toHaveBeenCalledTimes(1);
      expect((await request(p))!.confirmedAt).not.toBeNull();
    });
  });

  describe('a Checkout around the verification', () => {
    it('records the accepted notice, version and time; an open payment page is closed after a verified death', async () => {
      const p = await person();
      const { billing, cancellations } = services();
      const { url } = await billing.checkout(p.id, 'COMPLETE', 'monthly', AFTER_DEATH_POLICY_VERSION);
      const attempt = await prisma.checkoutAttempt.findFirstOrThrow({ where: { userId: p.id } });
      expect(attempt).toMatchObject({ status: 'OPEN', afterDeathPolicyVersion: AFTER_DEATH_POLICY_VERSION, afterDeathPolicyAcceptedAt: expect.any(Date) });
      // A page opened before the notice existed records it when it is handed out again.
      await prisma.checkoutAttempt.update({ where: { id: attempt.id }, data: { afterDeathPolicyVersion: null, afterDeathPolicyAcceptedAt: null } });
      expect((await billing.checkout(p.id, 'COMPLETE', 'monthly', AFTER_DEATH_POLICY_VERSION)).url).toBe(url);
      expect(await prisma.checkoutAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).toMatchObject({ afterDeathPolicyVersion: AFTER_DEATH_POLICY_VERSION, afterDeathPolicyAcceptedAt: expect.any(Date) });
      await verify(p);
      await cancellations.run();
      expect(sessions.get(attempt.stripeSessionId!)!.status).toBe('expired');
      expect((await request(p))!.confirmedAt).not.toBeNull();
      // A request that passed the session guard before the verification starts nothing new.
      await expect(billing.checkout(p.id, 'COMPLETE', 'monthly', AFTER_DEATH_POLICY_VERSION)).rejects.toMatchObject({ status: 409 });
      expect(fake.createCheckout).toHaveBeenCalledTimes(1);
    });

    it('paid just as the death is verified: that subscription is set to end too', async () => {
      const p = await person();
      const { billing, cancellations } = services();
      await billing.checkout(p.id, 'COMPLETE', 'monthly', AFTER_DEATH_POLICY_VERSION);
      const attempt = await prisma.checkoutAttempt.findFirstOrThrow({ where: { userId: p.id } });
      await verify(p);
      sessions.get(attempt.stripeSessionId!)!.status = 'complete';
      const sub = setSub(`sub_adp_race_${p.id}`, p.id);
      await cancellations.run();
      expect(subs.get(sub)!.cancel_at_period_end).toBe(true);
      expect((await request(p))!.confirmedAt).not.toBeNull();
    });

    it('a purchase whose outcome is unknown, or a first payment still open, keeps the request open', async () => {
      const p = await subscriber({ status: 'incomplete' });
      await prisma.checkoutAttempt.create({ data: { userId: p.id, tier: 'COMPLETE', interval: 'monthly', priceId: PRICE.month, expiresAt: new Date(Date.now() + 60 * MIN) } });
      await verify(p);
      const { cancellations } = services();
      await cancellations.run();
      expect(await request(p)).toMatchObject({ confirmedAt: null, failures: 0 });
      // The payment goes through; the unanswered attempt runs out.
      subs.get(p.sub)!.status = 'active';
      await cancellations.run(new Date(Date.now() + 6 * MIN));
      expect(subs.get(p.sub)!.cancel_at_period_end).toBe(true);
      expect((await request(p))!.confirmedAt).toBeNull();
      await cancellations.run(new Date(Date.now() + 80 * MIN));
      expect((await request(p))!.confirmedAt).not.toBeNull();
    });

    it('a renewing subscription seen after confirmation (late Checkout, or undone in Stripe) reopens the request', async () => {
      const p = await subscriber();
      const { billing, cancellations } = services();
      await verify(p);
      await cancellations.run();
      expect((await request(p))!.confirmedAt).not.toBeNull();
      await webhook(billing, 'customer.subscription.updated', { id: p.sub, customer: `cus_adp_${p.id}` });
      expect((await request(p))!.confirmedAt).not.toBeNull(); // our own change: nothing to do
      const late = setSub(`sub_adp_late_${p.id}`, p.id);
      await webhook(billing, 'customer.subscription.created', { id: late, customer: `cus_adp_${p.id}` });
      expect((await request(p))!.confirmedAt).toBeNull();
      await cancellations.run(new Date(Date.now() + 1000));
      expect(subs.get(late)!.cancel_at_period_end).toBe(true);
      expect((await request(p))!.confirmedAt).not.toBeNull();
    });

    it('a living Customer’s renewing subscription gets no request from its webhooks', async () => {
      const p = await subscriber();
      const { billing, cancellations } = services();
      await webhook(billing, 'customer.subscription.updated', { id: p.sub, customer: `cus_adp_${p.id}` });
      await cancellations.run();
      expect(await request(p)).toBeNull();
      expect(subs.get(p.sub)!.cancel_at_period_end).toBe(false);
    });
  });
});
