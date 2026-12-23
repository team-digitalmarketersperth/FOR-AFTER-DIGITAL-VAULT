import { ConfigModule, type ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { AfterDeathCancellationService } from '../src/billing/after-death-cancellation.service.js';
import { AFTER_DEATH_POLICY_VERSION } from '../src/billing/billing-access.js';
import { BillingService } from '../src/billing/billing.service.js';
import { StripeGateway } from '../src/billing/stripe-gateway.js';
import type { DeathVerificationQueue } from '../src/death-verification/death-verification-queue.service.js';
import { DeathVerificationService, type Reporter } from '../src/death-verification/death-verification.service.js';
import { EmailSendError } from '../src/email/email-provider.js';
import { AuditActorType, type Prisma } from '../src/generated/prisma/client.js';
import { MessageReleaseService, OWNER_DEATH_VERIFIED } from '../src/message-release/message-release.service.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { FakeEmailProvider } from './fake-email.js';
import { blockedOrSettled, pausedPrisma, settle } from './tx-barrier.js';

// The approved after-death policy (docs/billing.md §7) on real PostgreSQL with the real services: a verified death stops
// every unreleased message and leaves nothing that renews at Stripe. Stripe is a fake holding subscriptions and sessions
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
      items: { data: [{ price: { id: opts.price ?? PRICE.month }, quantity: 1, current_period_end: sec(opts.end ?? Date.now() + 20 * DAY) }] },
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
    return { billing, email, cancellations: new AfterDeathCancellationService(prisma, stripe, billing, email, config) };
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
    await prisma.billingAccount.create({ data: { userId: p.id, stripeCustomerId: `cus_adp_${p.id}`, livemode: false } });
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

  describe('the release boundary: whichever commits first wins', () => {
    it('verification first: a release already running waits for it, then releases nothing', async () => {
      const p = await person();
      const m = await overdue(p);
      const b = pausedPrisma(prisma, 'deathReport', 'findMany'); // after verify's row locks
      const verifying = settle(verify(p, b.db));
      const pid = await b.reached;
      const releasing = settle(new MessageReleaseService(prisma).release(m.id));
      expect(await blockedOrSettled(prisma, pid, releasing)).toBe('blocked');
      b.open();
      expect((await verifying).ok).toBe(true);
      expect(await releasing).toEqual({ ok: true, value: { result: 'stale', reason: OWNER_DEATH_VERIFIED } });
      expect(await prisma.messageRelease.count({ where: { messageId: m.id } })).toBe(0);
      expect(await prisma.recipientMessageAccessGrant.count({ where: { messageId: m.id } })).toBe(0);
    });

    it('the release first: verification waits, then stands; that release and its access are kept', async () => {
      const p = await person();
      const m = await overdue(p);
      const b = pausedPrisma(prisma, 'messageRelease', 'create');
      const releasing = settle(new MessageReleaseService(b.db).release(m.id));
      const pid = await b.reached;
      const verifying = settle(verify(p));
      expect(await blockedOrSettled(prisma, pid, verifying)).toBe('blocked');
      b.open();
      expect(await releasing).toMatchObject({ ok: true, value: { result: 'released' } });
      expect((await verifying).ok).toBe(true);
      expect(await userStatus(p)).toBe('PASSED');
      expect(await prisma.recipientMessageAccessGrant.count({ where: { messageId: m.id } })).toBe(1);
    });

    it('a yearly occurrence obeys it too; an earlier year’s release stays', async () => {
      const p = await person();
      const m = await message(p, { triggerType: 'ANNIVERSARY', timezone: 'Australia/Perth', localTime: '09:00', annualMonth: 6, annualDay: 15 });
      const year = new Date().getUTCFullYear();
      const occurrence = (occurrenceYear: number) =>
        prisma.messageRecipientRelease.create({ data: { messageId: m.id, recipientId: p.recipientId, occurrenceYear, dueAt: new Date(Date.now() - 1000) } });
      const releases = new MessageReleaseService(prisma);
      const first = await occurrence(year - 1);
      expect(await releases.releaseOccurrence(first.id)).toMatchObject({ result: 'occurrence_released' });
      await prisma.messageRecipientRelease.deleteMany({ where: { messageId: m.id, releasedAt: null } });
      const next = await occurrence(year);
      await verify(p);
      expect(await releases.releaseOccurrence(next.id)).toEqual({ result: 'stale', reason: OWNER_DEATH_VERIFIED });
      expect(await prisma.messageRecipientRelease.findMany({ where: { messageId: m.id, releasedAt: { not: null } } })).toHaveLength(1);
      expect(await prisma.recipientMessageAccessGrant.count({ where: { messageId: m.id } })).toBe(1);
    });
  });

  it('a pending report, then a rejected one: billing and delivery carry on unchanged', async () => {
    const p = await subscriber();
    const { cancellations } = services();
    const releases = new MessageReleaseService(prisma);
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
