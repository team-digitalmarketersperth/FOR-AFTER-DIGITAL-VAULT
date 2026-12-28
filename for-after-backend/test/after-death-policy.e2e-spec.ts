import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Stripe from 'stripe';
import { AfterDeathCancellationService } from '../src/billing/after-death-cancellation.service.js';
import { AfterDeathCaseService } from '../src/billing/after-death-case.service.js';
import { CANCELLATION_REVIEW_VERSION } from '../src/billing/after-death-case.js';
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
  const paid = new Map<string, Stripe.Invoice[]>(); // subscription → paid invoices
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
      id, active: true, livemode: false, type: 'recurring', currency: 'aud', unit_amount: 2199,
      recurring: { interval: id === PRICE.year ? 'year' : 'month', interval_count: 1, usage_type: 'licensed' },
    }) as Stripe.Price),
    retrieveSubscription: vi.fn(async (id: string) => subs.get(id)!),
    paidInvoices: vi.fn(async (id: string): Promise<Stripe.Invoice[]> => paid.get(id) ?? []),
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
      add(s, p, { kind: 'RENEWAL', ...YES, billingInformationShared: true, cancellationReviewVersion: CANCELLATION_REVIEW_VERSION, renewalDate: periodEnd(p), ...over }, role);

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

  describe('the latest renewal decision counts (Task 26)', () => {
    const YES = { authority: 'EXECUTOR', identityVerified: true, authorityVerified: true, scopeVerified: true, note: 'Fictional check.', billingInformationShared: true, cancellationReviewVersion: CANCELLATION_REVIEW_VERSION };
    const decide = (s: ReturnType<typeof services>, p: Person & { sub: string }, decision: string, role: UserRole = UserRole.SUPER_ADMIN) =>
      s.cases.add(p.caseId, admin as never, role, { kind: 'RENEWAL', decision, ...YES, renewalDate: new Date(subs.get(p.sub)!.items.data[0]!.current_period_end * 1000).toISOString() } as never);
    const soon = () => new Date(Date.now() + 1000);
    const ends = (p: { sub: string }) => subs.get(p.sub)!.cancel_at_period_end;
    /** Verified, on hold, and approved; the run that lets it through is the test's own. */
    const approvedCase = async () => {
      const p = await subscriber();
      await message(p, { triggerType: 'FIXED_DATE', scheduledFor: new Date(Date.now() + 400 * DAY) });
      await verify(p);
      const s = services();
      await s.cancellations.run();
      await decide(s, p, 'APPROVED');
      return { p, s };
    };

    it.each(['DECLINED', 'MORE_INFORMATION_NEEDED'])('approved and let through, then %s: on hold again, kept on repeats, and history is kept', async (decision) => {
      const { p, s } = await approvedCase();
      await s.cancellations.run(soon());
      expect(ends(p)).toBe(false);
      await decide(s, p, decision, UserRole.ADMIN); // withdrawing needs no super admin
      expect((await request(p))!.renewalApprovedFor).toBeNull();
      await s.cancellations.run(soon());
      await webhook(s.billing, 'customer.subscription.updated', { id: p.sub, customer: `cus_adp_${p.id}` });
      await s.cancellations.run(new Date(Date.now() + 3 * 60 * MIN));
      expect(ends(p)).toBe(true);
      expect(fake.resumeRenewal).toHaveBeenCalledTimes(1);
      expect(await prisma.afterDeathCaseEntry.count({ where: { cancellation: { userId: p.id } } })).toBe(2);
      expect(await prisma.message.count({ where: { ownerUserId: p.id, status: 'SCHEDULED', schedule: { releaseBlockedAt: null } } })).toBe(1);
      expect(await userStatus(p)).toBe('PASSED');
      // It is our own hold, so a new valid approval still works, once.
      await decide(s, p, 'APPROVED');
      await s.cancellations.run(soon());
      expect(ends(p)).toBe(false);
    });

    it('withdrawn before the run: Stripe is never asked to resume', async () => {
      const { p, s } = await approvedCase();
      await decide(s, p, 'DECLINED');
      await s.cancellations.run(soon());
      expect(fake.resumeRenewal).not.toHaveBeenCalled();
      expect(ends(p)).toBe(true);
    });

    it.each(['before', 'after'])('withdrawn while the run is under way, just %s Stripe resumes it: ends on hold', async (when) => {
      const { p, s } = await approvedCase();
      const answer = fake.listSubscriptions.getMockImplementation()!;
      if (when === 'before') {
        fake.listSubscriptions.mockImplementationOnce(async (cus) => {
          await decide(s, p, 'DECLINED');
          return answer(cus);
        });
      } else {
        fake.resumeRenewal.mockImplementationOnce(async (id: string) => {
          Object.assign(subs.get(id)!, { cancel_at_period_end: false });
          await decide(s, p, 'DECLINED');
          return subs.get(id)!;
        });
      }
      await s.cancellations.run(soon());
      expect(ends(p)).toBe(true);
      expect(fake.resumeRenewal).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
      expect(await request(p)).toMatchObject({ confirmedAt: null, renewalApprovedFor: null, heldSubscriptionIds: [p.sub] });
    });

    it('cancelled in Stripe after the approval: kept, staff told once, and undoing it needs a new approval', async () => {
      const { p, s } = await approvedCase();
      await s.cancellations.run(soon());
      subs.get(p.sub)!.cancel_at_period_end = true; // by hand, outside the app
      s.email.sent.length = 0;
      await webhook(s.billing, 'customer.subscription.updated', { id: p.sub, customer: `cus_adp_${p.id}` });
      for (const hours of [2, 4, 6]) await s.cancellations.run(new Date(Date.now() + hours * 60 * MIN));
      expect(ends(p)).toBe(true);
      expect(fake.resumeRenewal).toHaveBeenCalledTimes(1);
      expect(await request(p)).toMatchObject({ renewalApprovedFor: null, heldSubscriptionIds: [], confirmedAt: expect.any(Date) });
      expect(s.email.sent.map((e) => e.subject)).toEqual(['Approved renewal will not go ahead after a verified death']);
      await expect(decide(s, p, 'APPROVED')).rejects.toMatchObject({ status: 409 });
      subs.get(p.sub)!.cancel_at_period_end = false; // undone by hand: back on hold, the old approval is gone
      await webhook(s.billing, 'customer.subscription.updated', { id: p.sub, customer: `cus_adp_${p.id}` });
      await s.cancellations.run(soon());
      expect(ends(p)).toBe(true);
    });

    it.each([true, false])('Stripe failing on the approved renewal (applied anyway: %s): retried, and a later manual cancellation is still kept', async (applied) => {
      const { p, s } = await approvedCase();
      fake.resumeRenewal.mockImplementationOnce(async (id: string) => {
        if (applied) subs.get(id)!.cancel_at_period_end = false;
        throw Object.assign(new Error('timeout'), { type: 'StripeConnectionError' });
      });
      await s.cancellations.run(soon());
      expect((await request(p))!.failures).toBe(applied ? 0 : 1);
      await s.cancellations.run(new Date(Date.now() + 2 * 60 * MIN));
      expect(ends(p)).toBe(false);
      expect((await request(p))!.heldSubscriptionIds).toEqual([]);
      subs.get(p.sub)!.cancel_at_period_end = true;
      await s.cancellations.run(new Date(Date.now() + 4 * 60 * MIN));
      expect(ends(p)).toBe(true);
    });

    it('stopping between giving up the hold and asking Stripe leaves the plan cancelled and staff told', async () => {
      const { p, s } = await approvedCase();
      await prisma.afterDeathCancellation.update({ where: { userId: p.id }, data: { heldSubscriptionIds: [] } });
      s.email.sent.length = 0;
      await s.cancellations.run(soon());
      expect(ends(p)).toBe(true);
      expect(fake.resumeRenewal).not.toHaveBeenCalled();
      expect(s.email.sent).toHaveLength(1);
    });

    it('declining the next renewal does not touch the one already approved and made', async () => {
      const { p, s } = await approvedCase();
      await s.cancellations.run(soon());
      const item = subs.get(p.sub)!.items.data[0]!;
      await prisma.afterDeathCancellation.update({ where: { userId: p.id }, data: { renewalApprovedFor: new Date(sec(Date.now()) * 1000) } });
      Object.assign(item, { current_period_start: sec(Date.now()), current_period_end: item.current_period_end + 30 * 86400 });
      await decide(s, p, 'DECLINED');
      drafts.set(p.sub, ['in_approved_made']);
      await s.cancellations.run(new Date(Date.now() + 2 * 60 * MIN));
      expect(fake.pauseInvoice).not.toHaveBeenCalled();
      expect(ends(p)).toBe(true);
    });
  });

  describe('a renewal that fails after the hold (Task 26)', () => {
    const fails = (billing: BillingService, p: Person & { sub: string }, invoice: string) => {
      subs.get(p.sub)!.status = 'past_due';
      open.set(p.sub, [invoice]);
      return webhook(billing, 'invoice.payment_failed', { id: invoice, customer: `cus_adp_${p.id}`, subscription: p.sub, billing_reason: 'subscription_cycle' });
    };
    const soon = () => new Date(Date.now() + 1000);

    it.each([
      ['no message left', false, 'true'],
      ['messages left', true, 'true'],
      ['no message left, billing off', false, 'false'],
    ])('%s: paused at the next run, staff told once, duplicates change nothing', async (_name, dated, enabled) => {
      const p = await subscriber();
      if (dated) await message(p, { triggerType: 'FIXED_DATE', scheduledFor: new Date(Date.now() + 400 * DAY) });
      await verify(p);
      const s = services({ BILLING_ENABLED: enabled });
      await s.cancellations.run();
      expect(!!(await request(p))!.confirmedAt).toBe(!dated);
      s.email.sent.length = 0;
      await fails(s.billing, p, 'in_late');
      await s.cancellations.run(soon()); // not an hour later
      expect(fake.pauseCollection.mock.calls).toEqual([[p.sub]]);
      expect(fake.pauseInvoice.mock.calls).toEqual([['in_late']]);
      expect(await request(p)).toMatchObject({ pausedInvoiceIds: ['in_late'], collectionPausedAt: expect.any(Date) });
      expect(s.email.sent.map((e) => e.subject)).toEqual(['Unpaid invoice needs review after a verified death']);
      expect(subs.get(p.sub)!.cancel_at_period_end).toBe(true);
      // The next failure event, and a reviewer resuming collection: never paused twice.
      await fails(s.billing, p, 'in_late');
      await s.cancellations.run(soon());
      subs.get(p.sub)!.pause_collection = null;
      await fails(s.billing, p, 'in_late');
      await s.cancellations.run(soon());
      expect(fake.pauseInvoice).toHaveBeenCalledTimes(1);
      expect(s.email.sent).toHaveLength(1);
    });

    it('Stripe refusing the pause: not recorded as paused, shown as failing, and retried until it works', async () => {
      const p = await subscriber();
      await verify(p);
      const s = services();
      await s.cancellations.run();
      s.email.sent.length = 0;
      fake.pauseInvoice.mockRejectedValueOnce(Object.assign(new Error('down'), { type: 'StripeAPIError' }));
      await fails(s.billing, p, 'in_retry');
      await s.cancellations.run(soon());
      const row = (await request(p))!;
      expect(row).toMatchObject({ pausedInvoiceIds: [], collectionPausedAt: null, confirmedAt: null, failures: 1, failingSince: expect.any(Date) });
      expect(s.email.sent).toHaveLength(0);
      await s.cancellations.run(row.nextAttemptAt);
      expect(await request(p)).toMatchObject({ pausedInvoiceIds: ['in_retry'], confirmedAt: expect.any(Date), failures: 0 });
      expect(s.email.sent).toHaveLength(1);
    });

    it('a renewal staff approved that then fails: paused, on hold for the next one, staff told', async () => {
      const p = await subscriber();
      await message(p, { triggerType: 'FIXED_DATE', scheduledFor: new Date(Date.now() + 400 * DAY) });
      await verify(p);
      const s = services();
      await s.cancellations.run();
      // Stripe made the approved renewal just now: a new period, let through and no longer our hold.
      const item = subs.get(p.sub)!.items.data[0]!;
      Object.assign(item, { current_period_start: sec(Date.now()), current_period_end: item.current_period_end + 30 * 86400 });
      subs.get(p.sub)!.cancel_at_period_end = false;
      await prisma.afterDeathCancellation.update({ where: { userId: p.id }, data: { renewalApprovedFor: new Date(item.current_period_start * 1000), heldSubscriptionIds: [] } });
      s.email.sent.length = 0;
      await fails(s.billing, p, 'in_approved_failed');
      await s.cancellations.run(soon());
      expect(fake.pauseInvoice.mock.calls).toEqual([['in_approved_failed']]);
      expect(subs.get(p.sub)!.cancel_at_period_end).toBe(true);
      expect(s.email.sent.map((e) => e.subject).sort()).toEqual(['Renewal on hold after a verified death', 'Unpaid invoice needs review after a verified death']);
    });

    it('a second subscription of the same Customer that fails is paused too', async () => {
      const p = await subscriber();
      const second = setSub(`sub_adp_second_${p.id}`, p.id, { end: Date.now() + 10 * DAY });
      await verify(p);
      const s = services();
      await s.cancellations.run();
      await webhook(s.billing, 'customer.subscription.updated', { id: p.sub, customer: `cus_adp_${p.id}` });
      expect((await request(p))!.confirmedAt).not.toBeNull();
      subs.get(second)!.status = 'past_due';
      open.set(second, ['in_second']);
      await webhook(s.billing, 'invoice.payment_failed', { id: 'in_second', customer: `cus_adp_${p.id}`, subscription: second });
      await s.cancellations.run(soon());
      expect(fake.pauseInvoice.mock.calls).toEqual([['in_second']]);
    });

    it('a living Customer’s failed renewal keeps Stripe’s ordinary retries', async () => {
      const p = await subscriber();
      const s = services();
      await fails(s.billing, p, 'in_living');
      await s.cancellations.run(soon());
      expect(await request(p)).toBeNull();
      expect(fake.pauseCollection).not.toHaveBeenCalled();
      expect(fake.pauseInvoice).not.toHaveBeenCalled();
    });
  });

  describe('a renewal paid after the recorded death (Task 26)', () => {
    const REVIEW = 'Renewal payment needs review after a verified death';
    // The recorded time of death is a day before this suite started.
    const pays = (p: { sub: string }, id: string, at = Date.now(), over: object = {}) =>
      paid.set(p.sub, [{ id, status: 'paid', billing_reason: 'subscription_cycle', amount_paid: 2199, status_transitions: { paid_at: sec(at) }, lines: { data: [] }, ...over } as unknown as Stripe.Invoice, ...(paid.get(p.sub) ?? [])]);
    const reviews = (s: ReturnType<typeof services>) => s.email.sent.filter((e) => e.subject === REVIEW);
    const soon = () => new Date(Date.now() + 1000);
    const paidEvent = (s: ReturnType<typeof services>, p: Person & { sub: string }, id: string, reason = 'subscription_cycle') =>
      webhook(s.billing, 'invoice.paid', { id, customer: `cus_adp_${p.id}`, subscription: p.sub, billing_reason: reason });

    it('paid before the verification, no message left: one alert with references only', async () => {
      const p = await subscriber();
      pays(p, 'in_before', run + DAY / 24);
      await verify(p);
      const s = services({ BILLING_ENABLED: 'false' });
      await s.cancellations.run();
      expect(reviews(s)).toHaveLength(1);
      const { text, to } = reviews(s)[0]!;
      expect(to).toBe('ops@example.test');
      for (const part of ['in_before', p.sub, p.id, new Date(run - DAY).toISOString(), 'does not mean the charge was wrong']) expect(text).toContain(part);
      expect(text).not.toMatch(/@example\.test|Fictional|within a day/);
      expect((await request(p))!.confirmedAt).not.toBeNull();
      await paidEvent(s, p, 'in_before'); // the same payment again
      await s.cancellations.run(soon());
      expect(reviews(s)).toHaveLength(1);
      expect(subs.get(p.sub)!.cancel_at_period_end).toBe(true);
    });

    it('paid after the verification was settled: the payment’s webhook brings the alert', async () => {
      const p = await subscriber();
      await verify(p);
      const s = services();
      await s.cancellations.run();
      expect((await request(p))!.confirmedAt).not.toBeNull();
      expect(s.email.sent).toHaveLength(0);
      pays(p, 'in_after', run + DAY / 24);
      await paidEvent(s, p, 'in_after');
      await s.cancellations.run(soon());
      expect(reviews(s)).toHaveLength(1);
      expect((await request(p))!.confirmedAt).not.toBeNull();
    });

    it('close to the recorded time of death, before or after it: reported as uncertain', async () => {
      const p = await subscriber();
      pays(p, 'in_close_before', run - DAY - 60 * MIN);
      pays(p, 'in_close_after', run - DAY + 60 * MIN);
      await verify(p);
      const s = services();
      await s.cancellations.run();
      expect(reviews(s)).toHaveLength(2);
      for (const e of reviews(s)) expect(e.text).toContain('check which came first');
    });

    it('a first purchase, a plan change, a manual or unpaid-for invoice, and a renewal well before the death: no alert', async () => {
      const p = await subscriber();
      for (const reason of ['subscription_create', 'subscription_update', 'manual']) pays(p, `in_${reason}`, run, { billing_reason: reason });
      pays(p, 'in_free', run, { amount_paid: 0 });
      pays(p, 'in_old', run - 3 * DAY);
      await verify(p);
      const s = services();
      await s.cancellations.run();
      await paidEvent(s, p, 'in_subscription_create', 'subscription_create');
      expect((await request(p))!.confirmedAt).not.toBeNull(); // not even looked at again
      expect(s.email.sent).toHaveLength(0);
    });

    it('a living Customer’s paid renewal: no alert', async () => {
      const p = await subscriber();
      const s = services();
      pays(p, 'in_living_paid');
      await paidEvent(s, p, 'in_living_paid');
      await s.cancellations.run(soon());
      expect(s.email.sent).toHaveLength(0);
    });
  });

  describe('emails to staff are saved and retried (Task 26)', () => {
    const YES = { decision: 'APPROVED', authority: 'EXECUTOR', identityVerified: true, authorityVerified: true, scopeVerified: true, note: 'Fictional check.', billingInformationShared: true, cancellationReviewVersion: CANCELLATION_REVIEW_VERSION };
    const soon = (min = 0) => new Date(Date.now() + 1000 + min * MIN);
    const down = () => new EmailSendError('provider_down', true);
    const notices = (p: Person) => prisma.afterDeathNotice.findMany({ where: { cancellation: { userId: p.id } }, orderBy: { createdAt: 'asc' } });
    const renewal = (s: ReturnType<typeof services>, p: Person & { sub: string }, over: object = {}) =>
      s.cases.add(p.caseId, admin as never, UserRole.SUPER_ADMIN, { kind: 'RENEWAL', ...YES, renewalDate: new Date(subs.get(p.sub)!.items.data[0]!.current_period_end * 1000).toISOString(), ...over } as never);
    const dated = async () => {
      const p = await subscriber();
      await message(p, { triggerType: 'FIXED_DATE', scheduledFor: new Date(Date.now() + 400 * DAY) });
      return p;
    };

    // Each makes its event happen and returns the subject expected.
    const events: [string, (s: ReturnType<typeof services>) => Promise<[Person & { sub: string }, string]>][] = [
      ['renewal on hold', async () => {
        const p = await dated();
        await verify(p);
        return [p, 'Renewal on hold after a verified death'];
      }],
      ['invoice paused', async () => {
        const p = await subscriber({ status: 'past_due' });
        open.set(p.sub, ['in_mail_paused']);
        await verify(p);
        return [p, 'Unpaid invoice needs review after a verified death'];
      }],
      ['approval overtaken', async (s) => {
        const p = await dated();
        await verify(p);
        await s.cancellations.run();
        await renewal(s, p);
        await s.cancellations.run(soon());
        subs.get(p.sub)!.cancel_at_period_end = true;
        await prisma.afterDeathCancellation.update({ where: { userId: p.id }, data: { nextAttemptAt: new Date() } }); // the hourly look
        return [p, 'Approved renewal will not go ahead after a verified death'];
      }],
      ['renewal paid after the death', async () => {
        const p = await subscriber();
        paid.set(p.sub, [{ id: 'in_mail_paid', status: 'paid', billing_reason: 'subscription_cycle', amount_paid: 2199, status_transitions: { paid_at: sec(run) }, lines: { data: [] } } as unknown as Stripe.Invoice]);
        await verify(p);
        return [p, 'Renewal payment needs review after a verified death'];
      }],
    ];
    it.each(events)('%s: a failing provider delays only the email, which is then sent once', async (_name, happen) => {
      const s = services();
      const [p, subject] = await happen(s);
      s.email.sent.length = 0;
      s.email.failures.push(down(), down());
      await s.cancellations.run(soon(1));
      // Billing work is done, whatever the email did.
      expect(subs.get(p.sub)!.cancel_at_period_end).toBe(true);
      expect(await request(p)).toMatchObject({ failures: 0, failingSince: null });
      const [n] = (await notices(p)).filter((x) => x.subject === subject);
      expect(n).toMatchObject({ sentAt: null, failures: 1, lastErrorCode: 'provider_down' });
      await s.cancellations.run(soon(1.5)); // not due yet
      expect(s.email.failures).toHaveLength(1);
      for (const min of [4, 10, 70, 140]) await s.cancellations.run(soon(min));
      expect(s.email.sent.map((e) => e.subject)).toEqual([subject]);
      expect(s.email.sent[0]!.text).not.toMatch(/@example\.test|Fictional/);
    });

    it('two API instances at once: one saved email and one sent for the hold', async () => {
      const p = await dated();
      await verify(p);
      const [a, b] = [services(), services()];
      const row = (await request(p))!;
      const settle = (s: typeof a) => (s.cancellations as unknown as { settle(r: unknown, now: Date): Promise<unknown> }).settle({ ...row, heldSubscriptionIds: [] }, new Date());
      await Promise.all([settle(a), settle(b)]);
      expect(await notices(p)).toHaveLength(1);
      await Promise.all([a.cancellations.run(soon()), b.cancellations.run(soon())]);
      expect(a.email.sent.length + b.email.sent.length).toBe(1);
    });

    it('the hold email waits until Stripe shows the hold; one email for each time it is put on hold', async () => {
      const p = await dated();
      await verify(p);
      const s = services();
      fake.cancelAtPeriodEnd.mockRejectedValueOnce(Object.assign(new Error('down'), { type: 'StripeAPIError' }));
      await s.cancellations.run();
      expect(s.email.sent).toHaveLength(0);
      for (const min of [5, 70, 140]) await s.cancellations.run(soon(min));
      expect(s.email.sent).toHaveLength(1);
      await renewal(s, p);
      await s.cancellations.run(soon());
      expect(s.email.sent).toHaveLength(1);
      await renewal(s, p, { decision: 'DECLINED' });
      for (const min of [1, 70, 140]) await s.cancellations.run(soon(min));
      expect(s.email.sent.map((e) => e.subject)).toEqual(Array(2).fill('Renewal on hold after a verified death'));
    });

    it('without a staff address nothing is lost: it is sent once the setting is there', async () => {
      const p = await dated();
      await verify(p);
      const without = services({ OPS_ALERT_EMAIL: '' });
      await without.cancellations.run();
      expect(subs.get(p.sub)!.cancel_at_period_end).toBe(true);
      expect((await notices(p))[0]).toMatchObject({ sentAt: null, lastErrorCode: 'no_staff_address' });
      const s = services();
      await s.cancellations.run(soon(5));
      expect(s.email.sent).toHaveLength(1);
    });
  });

  describe('the cancellation review a super admin confirms (Task 26)', () => {
    const YES = { kind: 'RENEWAL', decision: 'APPROVED', authority: 'EXECUTOR', identityVerified: true, authorityVerified: true, scopeVerified: true, note: 'Fictional check.', billingInformationShared: true };
    const CONFIRMED = { cancellationReviewVersion: CANCELLATION_REVIEW_VERSION };
    const HOUR = 60 * MIN;
    const end = (p: { sub: string }) => new Date(subs.get(p.sub)!.items.data[0]!.current_period_end * 1000).toISOString();
    const approve = (s: ReturnType<typeof services>, p: Person & { sub: string }, over: object, role: UserRole = UserRole.SUPER_ADMIN) =>
      s.cases.add(p.caseId, admin as never, role, { ...YES, renewalDate: end(p), ...over } as never);
    const onHold = async () => {
      const p = await subscriber();
      await message(p, { triggerType: 'FIXED_DATE', scheduledFor: new Date(Date.now() + 400 * DAY) });
      await verify(p);
      const s = services();
      await s.cancellations.run();
      return { p, s };
    };

    it('missing, false or an older statement: refused, nothing recorded or approved', async () => {
      const { p, s } = await onHold();
      for (const cancellationReviewVersion of [undefined, null, false, true, '', '2026-01-01']) {
        await expect(approve(s, p, { cancellationReviewVersion })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('reviewed cancellation requests') });
      }
      expect((await request(p))!.renewalApprovedFor).toBeNull();
      expect(await prisma.afterDeathCaseEntry.count({ where: { cancellation: { userId: p.id } } })).toBe(0);
    });

    it('confirmed, it still opens nothing else: role, authority, date, open request, final cancellation, unverified case', async () => {
      const { p, s } = await onHold();
      await expect(approve(s, p, CONFIRMED, UserRole.ADMIN)).rejects.toMatchObject({ status: 403 });
      for (const missing of ['authority', 'identityVerified', 'authorityVerified', 'scopeVerified', 'billingInformationShared']) {
        await expect(approve(s, p, { ...CONFIRMED, [missing]: undefined })).rejects.toMatchObject({ status: 400 });
      }
      await expect(approve(s, p, { ...CONFIRMED, renewalDate: new Date(Date.now() + 3 * DAY).toISOString() })).rejects.toMatchObject({ status: 409 });
      await approve(s, p, { kind: 'CANCEL_RENEWAL', decision: 'MORE_INFORMATION_NEEDED' });
      await expect(approve(s, p, CONFIRMED)).rejects.toMatchObject({ status: 409 });
      await approve(s, p, { kind: 'CANCEL_RENEWAL' });
      await expect(approve(s, p, CONFIRMED)).rejects.toMatchObject({ status: 409 });
      const unverified = await subscriber();
      await expect(approve(s, unverified, CONFIRMED)).rejects.toMatchObject({ status: 404 });
      expect((await request(p))!.renewalApprovedFor).toBeNull();
    });

    it('recorded for that one renewal; the next one needs a fresh confirmation', async () => {
      const { p, s } = await onHold();
      const first = end(p);
      await approve(s, p, CONFIRMED);
      const log = () => prisma.auditLog.findMany({ where: { eventType: 'AFTER_DEATH_CASE_UPDATED', subjectId: p.id }, orderBy: { createdAt: 'asc' } });
      expect(await log()).toMatchObject([{
        actorUserId: admin.userId, createdAt: expect.any(Date),
        metadata: { ...CONFIRMED, subscriptionReference: p.sub, effectiveAt: first, decision: 'APPROVED' },
      }]);
      await s.cancellations.run(new Date(Date.now() + 1000));
      const item = subs.get(p.sub)!.items.data[0]!;
      Object.assign(item, { current_period_start: item.current_period_end, current_period_end: item.current_period_end + 30 * 86400 });
      await s.cancellations.run(new Date(Date.now() + 2 * HOUR));
      expect(subs.get(p.sub)!.cancel_at_period_end).toBe(true);
      await expect(approve(s, p, {})).rejects.toMatchObject({ status: 400 });
      await approve(s, p, { decision: 'DECLINED' }); // a refusal needs no confirmation, and claims none
      expect((await log())[1]!.metadata).not.toHaveProperty('cancellationReviewVersion');
      await approve(s, p, CONFIRMED);
      expect((await log())[2]).toMatchObject({ metadata: { ...CONFIRMED, effectiveAt: end(p) } });
    });
  });

  describe('a cancellation someone asked for (Task 26)', () => {
    const YES = { authority: 'EXECUTOR', identityVerified: true, authorityVerified: true, scopeVerified: true, note: 'Fictional check.', billingInformationShared: true, cancellationReviewVersion: CANCELLATION_REVIEW_VERSION };
    const soon = () => new Date(Date.now() + 1000);
    const decide = (s: ReturnType<typeof services>, p: Person & { sub: string }, kind: string, decision: string, role: UserRole = UserRole.SUPER_ADMIN, now?: Date) =>
      s.cases.add(p.caseId, admin as never, role, { kind, decision, ...YES, renewalDate: new Date(subs.get(p.sub)!.items.data[0]!.current_period_end * 1000).toISOString() } as never, now);
    const onHold = async () => {
      const p = await subscriber();
      await message(p, { triggerType: 'FIXED_DATE', scheduledFor: new Date(Date.now() + 400 * DAY) });
      await verify(p);
      const s = services();
      await s.cancellations.run();
      return { p, s };
    };

    it('still being checked: it takes the approval back and blocks a new one until it is decided; messages are untouched', async () => {
      const { p, s } = await onHold();
      await decide(s, p, 'RENEWAL', 'APPROVED');
      await s.cancellations.run(soon());
      await decide(s, p, 'CANCEL_RENEWAL', 'MORE_INFORMATION_NEEDED', UserRole.ADMIN);
      await s.cancellations.run(soon());
      expect(subs.get(p.sub)!.cancel_at_period_end).toBe(true);
      await expect(decide(s, p, 'RENEWAL', 'APPROVED')).rejects.toMatchObject({ status: 409, message: expect.stringContaining('still open') });
      const log = await prisma.auditLog.findMany({ where: { eventType: 'AFTER_DEATH_CASE_UPDATED', subjectId: p.id }, orderBy: { createdAt: 'asc' } });
      expect(log.map((l) => (l.metadata as { approvalWithdrawn: boolean }).approvalWithdrawn)).toEqual([false, true]);
      expect(log.every((l) => l.actorUserId === admin.userId)).toBe(true);
      expect(await prisma.messageSchedule.count({ where: { message: { ownerUserId: p.id }, releaseBlockedAt: null } })).toBe(1);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: p.id } })).deletedAt).toBeNull();
      // Turned down (no authority): a renewal may be approved again.
      await decide(s, p, 'CANCEL_RENEWAL', 'DECLINED');
      expect((await decide(s, p, 'RENEWAL', 'APPROVED')).entries).toHaveLength(4);
    });

    it('approved while the run is letting the renewal through: the cancellation wins and is final', async () => {
      const { p, s } = await onHold();
      await decide(s, p, 'RENEWAL', 'APPROVED');
      fake.resumeRenewal.mockImplementationOnce(async (id: string) => {
        Object.assign(subs.get(id)!, { cancel_at_period_end: false });
        await decide(s, p, 'CANCEL_RENEWAL', 'APPROVED');
        return subs.get(id)!;
      });
      await s.cancellations.run(soon());
      await s.cancellations.run(new Date(Date.now() + 2 * 60 * MIN));
      expect(subs.get(p.sub)!.cancel_at_period_end).toBe(true);
      expect(await request(p)).toMatchObject({ renewalCancelledAt: expect.any(Date), renewalApprovedFor: null, confirmedAt: expect.any(Date) });
      await expect(decide(s, p, 'RENEWAL', 'APPROVED')).rejects.toMatchObject({ status: 409 });
    });

    it('recorded at the same moment as an approval: never approved with a request still open', async () => {
      const { p, s } = await onHold();
      await Promise.allSettled([decide(s, p, 'RENEWAL', 'APPROVED'), decide(s, p, 'CANCEL_RENEWAL', 'MORE_INFORMATION_NEEDED')]);
      expect((await request(p))!.renewalApprovedFor).toBeNull();
    });

    it.each(['before', 'after'])('in Stripe during our hold, with another end date, %s the approval: kept', async (when) => {
      const { p, s } = await onHold();
      const cancelInStripe = () => Object.assign(subs.get(p.sub)!, { cancel_at_period_end: false, cancel_at: sec(Date.now() + 5 * DAY) });
      if (when === 'before') {
        cancelInStripe();
        await expect(decide(s, p, 'RENEWAL', 'APPROVED')).rejects.toMatchObject({ status: 409 });
      } else {
        await decide(s, p, 'RENEWAL', 'APPROVED');
        cancelInStripe();
        s.email.sent.length = 0;
        await s.cancellations.run(soon());
        await s.cancellations.run(new Date(Date.now() + 2 * 60 * MIN));
        expect(s.email.sent.map((e) => e.subject)).toEqual(['Approved renewal will not go ahead after a verified death']);
        expect(await request(p)).toMatchObject({ renewalApprovedFor: null, heldSubscriptionIds: [] });
      }
      expect(fake.resumeRenewal).not.toHaveBeenCalled();
      expect(subs.get(p.sub)).toMatchObject({ cancel_at: expect.any(Number) });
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
