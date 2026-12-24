import { ConfigModule, ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import session from 'express-session';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import request from 'supertest';
import { adminSignIn } from './admin-sign-in.js';
import { AdminModule } from '../src/admin/admin.module.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { AFTER_DEATH_POLICY_VERSION, accessState, accessStateWhere, ADMIN_BILLING_FILTERS, billingRecordWhere } from '../src/billing/billing-access.js';
import { BillingModule } from '../src/billing/billing.module.js';
import { BillingService } from '../src/billing/billing.service.js';
import { StripeGateway } from '../src/billing/stripe-gateway.js';
import { configureApp } from '../src/config/app.setup.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RecipientsModule } from '../src/recipients/recipients.module.js';
import { RedisModule } from '../src/redis/redis.module.js';
import { verifyEmail } from './verify-email.js';
import { revisionOf } from './revision.js';

// Step 10 billing on real HTTP, sessions, PostgreSQL and the real Stripe
// signature check. Stripe API calls are fakes: nothing reaches Stripe, nothing
// is charged. Fictional people only.
const WHSEC = 'whsec_test_fictional_secret_for_e2e';
describe('Billing (e2e, PostgreSQL, Stripe mocked)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const run = Date.now();
  const at = (n: string) => `billing.${n}.${run}@example.test`;
  const emails = { ana: at('ana'), ben: at('ben'), old: at('old'), admin: at('admin'), root: at('root') };
  const password = 'StrongPassword123!';
  type Agent = ReturnType<typeof request.agent>;
  const agents = {} as Record<'ana' | 'ben' | 'old' | 'admin' | 'root', Agent>;
  const ids = {} as Record<string, string>;
  const subs = new Map<string, Stripe.Subscription>(); // the fake Stripe's current subscriptions
  const fake = {
    createCustomer: vi.fn(async (userId: string) => ({ id: `cus_${userId.slice(0, 8)}${run}`, livemode: false }) as Stripe.Customer),
    // Readiness S2-001: one session per idempotency key (the purchase attempt), open until expired.
    createCheckout: vi.fn(
      async (input: { idempotencyKey: string; expiresAt: Date }) =>
        ({ id: `cs_${input.idempotencyKey}`, status: 'open', expires_at: Math.floor(input.expiresAt.getTime() / 1000), url: 'https://checkout.stripe.example/c/test_session' }) as Stripe.Checkout.Session,
    ),
    retrieveCheckout: vi.fn(async (id: string) => ({ id, status: 'open', expires_at: Math.floor(Date.now() / 1000) + 3600, url: 'https://checkout.stripe.example/c/test_session' }) as Stripe.Checkout.Session),
    expireCheckout: vi.fn(async (id: string) => ({ id, status: 'expired' }) as Stripe.Checkout.Session),
    createPortal: vi.fn(async () => ({ url: 'https://billing.stripe.example/p/test' }) as Stripe.BillingPortal.Session),
    retrievePrice: vi.fn(
      async (id: string) =>
        ({ id, active: true, livemode: false, type: 'recurring', currency: 'aud', unit_amount: id.includes('premium') ? (/annual|year/.test(id) ? 5900 : 599) : /annual|year/.test(id) ? 9900 : 1999, recurring: { interval: id.endsWith('annual_test') ? 'year' : 'month', interval_count: 1, usage_type: 'licensed' } }) as Stripe.Price,
    ),
    retrieveSubscription: vi.fn(async (id: string) => {
      const s = subs.get(id);
      if (!s) throw new Error('No such subscription (fake)');
      return s;
    }),
    // S2-002 default: one paid invoice covering the subscription's own period (a paid renewal).
    paidInvoices: vi.fn(async (id: string): Promise<Stripe.Invoice[]> => {
      const end = Math.max(...(subs.get(id)?.items?.data ?? []).map((i) => i.current_period_end ?? 0));
      return [{ status: 'paid', lines: { data: [{ parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } }, period: { end } }] } } as unknown as Stripe.Invoice];
    }),
    listSubscriptions: vi.fn(async (customer: string) => [...subs.values()].filter((s) => s.customer === customer).reverse()),
  };
  const api = (p: string) => `/api/v1${p}`;
  const signIn = async (email: string) => {
    const agent = request.agent(app.getHttpServer());
    await agent.post(api('/auth/login')).send({ email, password }).expect(200);
    return agent;
  };
  const fakeSub = (id: string, customer: string, status: string, periodEnd: Date, cancelAtPeriodEnd = false, price = 'price_monthly_test') =>
    subs.set(id, {
      id,
      object: 'subscription',
      customer,
      status,
      livemode: false,
      cancel_at_period_end: cancelAtPeriodEnd,
      items: { data: [{ price: { id: price }, current_period_end: Math.floor(periodEnd.getTime() / 1000) }] },
    } as unknown as Stripe.Subscription);
  const send = (event: object, secret = WHSEC, via = () => app) => {
    const payload = JSON.stringify(event);
    const header = Stripe.webhooks.generateTestHeaderString({ payload, secret });
    return request(via().getHttpServer()).post(api('/webhooks/stripe')).set('Stripe-Signature', header).set('Content-Type', 'application/json').send(payload);
  };
  const event = (type: string, object: object, over: object = {}) => ({
    id: `evt_${randomUUID().replace(/-/g, '')}`,
    object: 'event',
    type,
    livemode: false,
    created: Math.floor(Date.now() / 1000),
    data: { object },
    ...over,
  });
  const status = async (agent: Agent) => (await agent.get(api('/billing')).expect(200)).body;
  const write = (agent: Agent) => agent.post(api('/recipients')).send({ firstName: 'Mia' });

  // One API process: its own BillingService (so its own webhook sync queue) on the shared database and fake Stripe.
  const apiProcess = async (overrides: Record<string, string> = {}) => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, RedisModule, AuthModule, BillingModule, RecipientsModule, AdminModule],
    })
      .overrideProvider(ConfigService)
      .useValue(new ConfigService({ ...process.env, ...overrides }))
      .overrideProvider(StripeGateway)
      .useFactory({
        factory: (config: ConfigService) => Object.assign(new StripeGateway(config), fake),
        inject: [ConfigService],
      })
      .compile();
    const instance = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
    configureApp(instance, new session.MemoryStore(), new session.MemoryStore());
    return instance.init();
  };

  beforeAll(async () => {
    Object.assign(process.env, {
      BILLING_ENABLED: 'true',
      BILLING_ENFORCE_FROM: new Date(run - 60_000).toISOString(),
      STRIPE_SECRET_KEY: 'sk_test_fictional_not_a_real_key',
      STRIPE_WEBHOOK_SECRET: WHSEC,
      STRIPE_PRICE_MONTHLY: 'price_monthly_test',
      STRIPE_PRICE_ANNUAL: 'price_annual_test',
      STRIPE_PRICE_COMPLETE_MONTHLY: 'price_complete_monthly_test',
      STRIPE_PRICE_COMPLETE_ANNUAL: 'price_complete_annual_test',
      // Pinned empty: a developer .env with Premium prices must not change what this suite offers.
      STRIPE_PRICE_PREMIUM_MONTHLY: '',
      STRIPE_PRICE_PREMIUM_ANNUAL: '',
      THROTTLE_KEY_PREFIX: `for_after:test_billing_throttle:${run}:`,
    });
    app = await apiProcess();
    prisma = app.get(PrismaService);
    for (const [k, email] of Object.entries(emails)) {
      await request(app.getHttpServer()).post(api('/auth/register')).send({ email, password, firstName: k, lastName: 'Test' }).expect(202).then(() => verifyEmail(email));
      ids[k] = (await prisma.user.findUniqueOrThrow({ where: { email } })).id;
    }
    // An account from before billing enforcement (rollout rule).
    await prisma.user.update({ where: { id: ids.old }, data: { createdAt: new Date(run - 86_400_000) } });
    await prisma.user.updateMany({ where: { email: { in: [emails.ana, emails.ben, emails.old, emails.admin, emails.root] } }, data: { emailVerifiedAt: new Date() } });
    await prisma.user.update({ where: { id: ids.admin }, data: { role: 'ADMIN' } });
    await prisma.user.update({ where: { id: ids.root }, data: { role: 'SUPER_ADMIN' } });
    agents.ana = await signIn(emails.ana);
    agents.ben = await signIn(emails.ben);
    agents.old = await signIn(emails.old);
    agents.admin = (await adminSignIn(app, emails.admin, password)).agent;
    agents.root = (await adminSignIn(app, emails.root, password)).agent;
  });

  afterAll(async () => {
    for (const k of ['BILLING_ENABLED', 'BILLING_ENFORCE_FROM', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PRICE_MONTHLY', 'STRIPE_PRICE_ANNUAL', 'STRIPE_PRICE_COMPLETE_MONTHLY', 'STRIPE_PRICE_COMPLETE_ANNUAL', 'STRIPE_PRICE_PREMIUM_MONTHLY', 'STRIPE_PRICE_PREMIUM_ANNUAL', 'THROTTLE_KEY_PREFIX'])
      delete process.env[k];
    await prisma?.user.deleteMany({ where: { email: { in: Object.values(emails) } } });
    await prisma?.user.deleteMany({ where: { email: { startsWith: `billing.fx.${run}.` } } });
    await app?.close();
  });

  it('sales off + require-plan: an older unpaid Customer is read-only, cannot start trials or Checkout, and Stripe is not called', async () => {
    const off = await apiProcess({ BILLING_ENABLED: 'false', BILLING_REQUIRE_PLAN: 'true', BILLING_ENFORCE_FROM: '' });
    try {
      const agent = request.agent(off.getHttpServer());
      await agent.post(api('/auth/login')).send({ email: emails.old, password }).expect(200);
      const before = await prisma.recipient.count({ where: { ownerUserId: ids.old } });
      const stripeCreates = fake.createCustomer.mock.calls.length + fake.createCheckout.mock.calls.length;
      const b = (await agent.get(api('/billing')).expect(200)).body;
      expect(b).toMatchObject({ enabled: false, enforced: true, hasAccess: false, trialEligible: false, checkoutOptions: [], productTier: { tier: null, exemption: null } });
      await agent.get(api('/recipients')).expect(200);
      await agent.post(api('/recipients')).send({ firstName: 'Must not be created' }).expect(402);
      await agent.post(api('/billing/trial')).expect(404);
      await agent.post(api('/billing/checkout')).send({ tier: 'COMPLETE', interval: 'monthly', afterDeathPolicyVersion: AFTER_DEATH_POLICY_VERSION }).expect(503);
      expect(await prisma.recipient.count({ where: { ownerUserId: ids.old } })).toBe(before);
      expect(fake.createCustomer.mock.calls.length + fake.createCheckout.mock.calls.length).toBe(stripeCreates);
    } finally {
      await off.close();
    }
  });

  it('a new account must start a trial: content writes are refused (402), reading and the plan page are not; no-store', async () => {
    const res = await agents.ana.get(api('/billing')).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({ enabled: true, state: 'trial_available', hasAccess: false, trialEligible: true, trial: null, subscription: null, plans: ['monthly', 'annual'] });
    // Step 6: only configured tier prices are offered (Premium is unpriced here); legacy prices are never sold.
    expect(res.body.checkoutOptions).toEqual([{ tier: 'COMPLETE', interval: 'monthly' }, { tier: 'COMPLETE', interval: 'annual' }]);
    expect(JSON.stringify(res.body)).not.toMatch(/sk_test|whsec|cus_|price_/);
    await write(agents.ana).expect(402);
    await agents.ana.get(api('/recipients')).expect(200);
    await request(app.getHttpServer()).get(api('/billing')).expect(401);
    await agents.admin.get(api('/billing')).expect(401); // admins are not Customers
  });

  it('trial: server dates (7 days), one per account under concurrency, retries return the same trial, audited; a GET never starts one', async () => {
    expect(await prisma.customerTrial.count({ where: { userId: ids.ana } })).toBe(0);
    const forged = { userId: ids.ben, endsAt: '2099-01-01T00:00:00Z', startedAt: '2000-01-01T00:00:00Z' };
    const [a, b] = await Promise.all([
      agents.ana.post(api('/billing/trial')).send(forged),
      agents.ana.post(api('/billing/trial')).send({}),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const trials = await prisma.customerTrial.findMany({ where: { userId: ids.ana } });
    expect(trials).toHaveLength(1);
    expect(trials[0]!.endsAt.getTime() - trials[0]!.startedAt.getTime()).toBe(7 * 86_400_000);
    expect(trials[0]!.endsAt.getFullYear()).not.toBe(2099);
    expect(await prisma.customerTrial.count({ where: { userId: ids.ben } })).toBe(0); // forged owner ignored
    const again = await agents.ana.post(api('/billing/trial')).expect(200);
    expect(again.body.trial).toEqual(a.body.trial);
    expect(again.body).toMatchObject({ state: 'trial_active', hasAccess: true, trialEligible: false });
    expect(await prisma.auditLog.count({ where: { eventType: 'TRIAL_STARTED', subjectId: ids.ana } })).toBe(1);
    await write(agents.ana).expect(201);
  });

  it('expiry needs no scheduler: past the end instant writes are refused, reads and support stay; no second trial; nothing deleted', async () => {
    await prisma.customerTrial.update({ where: { userId: ids.ana }, data: { endsAt: new Date(Date.now() - 1000) } });
    expect(await status(agents.ana)).toMatchObject({ state: 'trial_expired', hasAccess: false, trialEligible: false });
    const blocked = await write(agents.ana).expect(402);
    expect(blocked.body.message).toMatch(/Choose a plan/);
    expect((await agents.ana.get(api('/recipients')).expect(200)).body).toBeDefined();
    expect(await prisma.recipient.count({ where: { ownerUserId: ids.ana, deletedAt: null } })).toBe(1);
    // Asking again returns the same (expired) trial: no restart, no extension.
    const again = await agents.ana.post(api('/billing/trial')).expect(200);
    expect(again.body).toMatchObject({ state: 'trial_expired', hasAccess: false });
    expect(await prisma.customerTrial.count({ where: { userId: ids.ana } })).toBe(1);
  });

  it('accounts created before enforcement keep access and get no trial (rollout rule)', async () => {
    expect(await status(agents.old)).toMatchObject({ state: 'no_billing_record', hasAccess: true, trialEligible: false });
    await write(agents.old).expect(201);
    await agents.old.post(api('/billing/trial')).expect(409);
  });

  it('checkout: allowlisted tier + interval → configured price and fixed return URLs; one Stripe customer per account; the success URL grants nothing', async () => {
    await agents.ana.post(api('/billing/checkout')).send({ tier: 'COMPLETE', interval: 'weekly', afterDeathPolicyVersion: AFTER_DEATH_POLICY_VERSION }).expect(400);
    await agents.ana.post(api('/billing/checkout')).send({ tier: 'GOLD', interval: 'monthly', afterDeathPolicyVersion: AFTER_DEATH_POLICY_VERSION }).expect(400);
    await agents.ana.post(api('/billing/checkout')).send({ plan: 'monthly', afterDeathPolicyVersion: AFTER_DEATH_POLICY_VERSION }).expect(400); // the old body: no tier
    await agents.ana.post(api('/billing/checkout')).send({ tier: 'COMPLETE', interval: 'monthly', price: 'price_free', amount: 0, afterDeathPolicyVersion: AFTER_DEATH_POLICY_VERSION }).expect(400);
    await agents.ana.post(api('/billing/checkout')).send({ tier: 'PREMIUM', interval: 'monthly', afterDeathPolicyVersion: AFTER_DEATH_POLICY_VERSION }).expect(400); // not priced
    // The after-death notice must be accepted, in its current version, before anything reaches Stripe.
    for (const accepted of [{}, { afterDeathPolicyVersion: '2026-01-01' }, { afterDeathPolicyVersion: true }])
      await agents.ana.post(api('/billing/checkout')).send({ tier: 'COMPLETE', interval: 'monthly', ...accepted }).expect(400);
    expect(fake.createCheckout).not.toHaveBeenCalled();
    const res = await agents.ana.post(api('/billing/checkout')).send({ tier: 'COMPLETE', interval: 'monthly', afterDeathPolicyVersion: AFTER_DEATH_POLICY_VERSION }).expect(200);
    expect(res.body).toEqual({ url: 'https://checkout.stripe.example/c/test_session' });
    await agents.ana.post(api('/billing/checkout')).send({ tier: 'COMPLETE', interval: 'annual', afterDeathPolicyVersion: AFTER_DEATH_POLICY_VERSION }).expect(200);
    expect(fake.createCustomer).toHaveBeenCalledTimes(1);
    const args = fake.createCheckout.mock.calls.map((c) => c[0] as unknown as { price: string; successUrl: string; cancelUrl: string; idempotencyKey: string });
    expect(args.map((a) => a.price)).toEqual(['price_complete_monthly_test', 'price_complete_annual_test']);
    expect(args[0]!.successUrl).toMatch(/\/settings\/plan\?checkout=success$/);
    // Readiness S2-001: one key per purchase attempt; changing plan expired the first session before the second.
    expect(args[0]!.idempotencyKey).toMatch(/^checkout-attempt-[0-9a-f-]{36}$/);
    expect(args[1]!.idempotencyKey).not.toBe(args[0]!.idempotencyKey);
    expect(fake.expireCheckout).toHaveBeenCalledWith(`cs_${args[0]!.idempotencyKey}`);
    // Returning to the success URL is just a page: still no access until a verified webhook.
    expect(await status(agents.ana)).toMatchObject({ state: 'trial_expired', hasAccess: false });
  });

  it('webhooks: unsigned, forged, wrong-environment and foreign events change nothing', async () => {
    const acct = await prisma.billingAccount.findUniqueOrThrow({ where: { userId: ids.ana } });
    fakeSub('sub_ana1', acct.stripeCustomerId, 'active', new Date(Date.now() + 30 * 86_400_000));
    const ev = event('customer.subscription.updated', { id: 'sub_ana1', customer: acct.stripeCustomerId });
    await request(app.getHttpServer()).post(api('/webhooks/stripe')).send(ev).expect(400); // no signature
    await send(ev, 'whsec_wrong').expect(400);
    await send({ ...ev, livemode: true }).expect(400);
    // A customer this app never created: acknowledged, ignored.
    await send(event('customer.subscription.updated', { id: 'sub_other', customer: 'cus_not_ours' })).expect(200, { received: true, ignored: true });
    // A subscription that belongs to someone else: refused, not recorded (Stripe would retry).
    fakeSub('sub_foreign', 'cus_someone_else', 'active', new Date(Date.now() + 86_400_000));
    const foreign = event('customer.subscription.updated', { id: 'sub_foreign', customer: acct.stripeCustomerId });
    await send(foreign).expect(400);
    expect(await prisma.stripeEvent.count({ where: { id: foreign.id } })).toBe(0);
    expect(await status(agents.ana)).toMatchObject({ state: 'trial_expired', hasAccess: false });
  });

  it('webhooks: pending payment grants nothing; verified active grants access; duplicates, retries and out-of-order events converge', async () => {
    const acct = await prisma.billingAccount.findUniqueOrThrow({ where: { userId: ids.ana } });
    const periodEnd = new Date(Date.now() + 30 * 86_400_000);
    fakeSub('sub_ana1', acct.stripeCustomerId, 'incomplete', periodEnd);
    await send(event('checkout.session.completed', { id: 'cs_1', customer: acct.stripeCustomerId, subscription: 'sub_ana1' })).expect(200);
    expect(await status(agents.ana)).toMatchObject({ state: 'payment_pending', hasAccess: false });

    // A failed fetch from Stripe: 500, not recorded, so Stripe's retry can still apply it.
    fake.listSubscriptions.mockRejectedValueOnce(new Error('stripe down'));
    fakeSub('sub_ana1', acct.stripeCustomerId, 'active', periodEnd);
    const paid = event('invoice.paid', { id: 'in_1', customer: acct.stripeCustomerId, parent: { subscription_details: { subscription: 'sub_ana1' } } });
    await send(paid).expect(500);
    expect(await prisma.stripeEvent.count({ where: { id: paid.id } })).toBe(0);
    expect((await status(agents.ana)).hasAccess).toBe(false); // an outage never grants access
    await send(paid).expect(200);
    const s = await status(agents.ana);
    expect(s).toMatchObject({ state: 'paid_active', hasAccess: true, subscription: { plan: 'monthly', cancelAtPeriodEnd: false } });
    expect(Date.parse(s.subscription.currentPeriodEnd)).toBe(Math.floor(periodEnd.getTime() / 1000) * 1000);
    await write(agents.ana).expect(201);

    // The same event again, and two deliveries at once: processed exactly once.
    const audits = () => prisma.auditLog.count({ where: { eventType: 'SUBSCRIPTION_SYNCED', subjectId: ids.ana } });
    const before = await audits();
    await send(paid).expect(200, { received: true, duplicate: true });
    const twice = event('customer.subscription.updated', { id: 'sub_ana1', customer: acct.stripeCustomerId });
    await Promise.all([send(twice), send(twice)]);
    expect(await audits()).toBe(before + 1);
    // Stripe sends a renewal as a burst of different events for one customer (sandbox run 5: 9 real deliveries were
    // answered 503 "busy"). Each is recorded on its first delivery, never refused while another sync is running.
    const slowRead = fake.listSubscriptions.getMockImplementation()!;
    fake.listSubscriptions.mockImplementation(async (c: string) => (await new Promise((r) => setTimeout(r, 25)), slowRead(c)));
    const burst = ['invoice.created', 'invoice.finalized', 'invoice.paid', 'invoice.payment_succeeded', 'customer.subscription.updated', 'invoice.updated', 'customer.subscription.updated', 'invoice.updated'].map(
      (type) => event(type, type.startsWith('invoice.') ? { id: 'in_2', customer: acct.stripeCustomerId, subscription: 'sub_ana1' } : { id: 'sub_ana1', customer: acct.stripeCustomerId }),
    );
    const answers = await Promise.all(burst.map((e) => send(e)));
    fake.listSubscriptions.mockImplementation(slowRead);
    expect(answers.map((r) => r.status)).toEqual(burst.map(() => 200));
    expect(await prisma.stripeEvent.count({ where: { id: { in: burst.map((e) => e.id) } } })).toBe(burst.length);
    expect((await status(agents.ana)).state).toBe('paid_active');
    // An old "incomplete" event arriving late re-reads the current state: still paid.
    await send(event('customer.subscription.created', { id: 'sub_ana1', customer: acct.stripeCustomerId }, { created: 1 })).expect(200);
    expect((await status(agents.ana)).state).toBe('paid_active');
    // The audit holds states and references only.
    const rows = await prisma.auditLog.findMany({ where: { eventType: 'SUBSCRIPTION_SYNCED', subjectId: ids.ana } });
    expect(rows[0]).toMatchObject({ actorType: 'SYSTEM', actorUserId: null });
    expect(JSON.stringify(rows)).not.toMatch(/whsec|sk_test|card|checkout\.stripe/);
  });

  it('cancellation scheduled keeps access until the period ends; payment issue keeps access; ended removes it', async () => {
    const acct = await prisma.billingAccount.findUniqueOrThrow({ where: { userId: ids.ana } });
    const sync = async (statusName: string, end: Date, cancel = false) => {
      fakeSub('sub_ana1', acct.stripeCustomerId, statusName, end, cancel);
      await send(event('customer.subscription.updated', { id: 'sub_ana1', customer: acct.stripeCustomerId })).expect(200);
      return status(agents.ana);
    };
    const future = new Date(Date.now() + 86_400_000);
    expect(await sync('active', future, true)).toMatchObject({ state: 'cancellation_scheduled', hasAccess: true });
    expect(await sync('past_due', future)).toMatchObject({ state: 'payment_issue', hasAccess: true });
    // S2-002 (fixtures): access follows PAID invoices, plus the approved 7-day grace from the end of paid coverage.
    // Each sync re-reads Stripe, so retries, duplicates and event order recompute the same window.
    const DAY_S = 86_400;
    const nowS = () => Math.floor(Date.now() / 1000);
    const line = (end: number, proration = false) => ({ parent: { type: 'subscription_item_details', subscription_item_details: { proration } }, period: { end } });
    const paidInv = (...lines: object[]) => ({ status: 'paid', lines: { data: lines } }) as unknown as Stripe.Invoice;
    const renew = (subStatus: string, invoices: Stripe.Invoice[] | Error, over: object = {}) => {
      if (invoices instanceof Error) fake.paidInvoices.mockRejectedValueOnce(invoices);
      else fake.paidInvoices.mockResolvedValueOnce(invoices);
      const start = nowS() - 3600;
      subs.set('sub_ana1', {
        ...subs.get('sub_ana1')!,
        status: subStatus,
        cancel_at_period_end: false,
        cancellation_details: null,
        latest_invoice: 'in_open', // an id only: never read for coverage
        items: { data: [{ price: { id: 'price_monthly_test' }, current_period_start: start, current_period_end: start + 30 * DAY_S }] },
        ...over,
      } as unknown as Stripe.Subscription);
      return send(event('invoice.payment_failed', { id: 'in_x', customer: acct.stripeCustomerId, subscription: 'sub_ana1' }));
    };
    const stored = () => prisma.billingAccount.findUniqueOrThrow({ where: { userId: ids.ana } });
    // Renewal failed an hour ago: coverage ended then; grace runs 7 days from there (full access, payment issue).
    const covered = nowS() - 3600;
    await renew('past_due', [paidInv(line(covered))]).expect(200);
    expect(await status(agents.ana)).toMatchObject({ state: 'payment_issue', hasAccess: true });
    expect(await stored()).toMatchObject({ currentPeriodEnd: new Date(covered * 1000), graceEndsAt: new Date((covered + 7 * DAY_S) * 1000) });
    const body = await status(agents.ana);
    expect(body.subscription.graceEndsAt).toBe(new Date((covered + 7 * DAY_S) * 1000).toISOString());
    // A paid proration or credit newer than the renewal is not a paid period: the window does not move.
    await renew('past_due', [paidInv(line(nowS() + 29 * DAY_S, true)), paidInv(line(covered))]).expect(200);
    expect((await stored()).graceEndsAt).toEqual(new Date((covered + 7 * DAY_S) * 1000));
    // Repeated failure, now unpaid: same anchor, never restarted.
    await renew('unpaid', [paidInv(line(covered))]).expect(200);
    expect(await status(agents.ana)).toMatchObject({ state: 'payment_issue', hasAccess: true });
    expect((await stored()).graceEndsAt).toEqual(new Date((covered + 7 * DAY_S) * 1000));
    // Coverage ended more than 7 days ago (e.g. a second unpaid renewal): grace over; read/download/delete only.
    const old = nowS() - 8 * DAY_S;
    await renew('past_due', [paidInv(line(old))]).expect(200);
    expect(await status(agents.ana)).toMatchObject({ state: 'access_ended', hasAccess: false });
    await write(agents.ana).expect(402);
    // Nothing ever paid: no grace.
    await renew('past_due', []).expect(200);
    expect(await stored()).toMatchObject({ currentPeriodEnd: null, graceEndsAt: null });
    expect(await status(agents.ana)).toMatchObject({ state: 'access_ended', hasAccess: false });
    // Invoices unreadable: the sync fails (Stripe retries the webhook) and what is stored stays as it was.
    await renew('past_due', [paidInv(line(covered))]).expect(200);
    const before = await stored();
    await renew('past_due', new Error('stripe down')).expect(500);
    expect(await stored()).toMatchObject({ currentPeriodEnd: before.currentPeriodEnd, graceEndsAt: before.graceEndsAt, syncedAt: before.syncedAt });
    // Retries exhausted, Stripe cancels: grace still ends where it would have; never a new paid period.
    await renew('canceled', [paidInv(line(covered))], { cancellation_details: { reason: 'payment_failed' } }).expect(200);
    expect(await status(agents.ana)).toMatchObject({ state: 'payment_issue', hasAccess: true });
    expect((await stored()).graceEndsAt).toEqual(new Date((covered + 7 * DAY_S) * 1000));
    // Step 3: the cancellation notice is recorded with the transition, once; a duplicate event adds nothing.
    const cancelNotices = () => prisma.billingNotice.findMany({ where: { billingAccount: { userId: ids.ana }, kind: 'CANCELLED_NONPAYMENT' } });
    expect((await cancelNotices()).map((r) => [r.status, r.periodEnd])).toEqual([['PENDING', new Date(covered * 1000)]]);
    await renew('canceled', [paidInv(line(covered))], { cancellation_details: { reason: 'payment_failed' } }).expect(200);
    expect(await cancelNotices()).toHaveLength(1);
    // A cancellation the customer asked for: no grace.
    await renew('canceled', [paidInv(line(covered))], { cancellation_details: { reason: 'cancellation_requested' } }).expect(200);
    expect(await status(agents.ana)).toMatchObject({ state: 'access_ended', hasAccess: false });
    expect((await stored()).graceEndsAt).toBeNull();
    // A successful retry: active for the renewed (now paid) period; grace cleared.
    await renew('active', [paidInv(line(nowS() + 29 * DAY_S))]).expect(200);
    expect(await status(agents.ana)).toMatchObject({ state: 'paid_active', hasAccess: true });
    expect((await stored()).graceEndsAt).toBeNull();
    expect(await sync('canceled', future)).toMatchObject({ state: 'access_ended', hasAccess: false });
    await write(agents.ana).expect(402);
    expect(await prisma.recipient.count({ where: { ownerUserId: ids.ana, deletedAt: null } })).toBe(2); // nothing deleted
    // The plan page can still start a new checkout; a portal needs a subscription.
    await agents.ana.post(api('/billing/portal')).expect(200);
    await agents.ben.post(api('/billing/portal')).expect(404);
  });

  // Task 21: flexible billing mode records a Customer Portal cancellation as cancel_at, with cancel_at_period_end false.
  it('cancel_at alone schedules a cancellation: shown, moved, removed; a later date still renews; grace is unchanged', async () => {
    const acct = await prisma.billingAccount.findUniqueOrThrow({ where: { userId: ids.ana } });
    const nowS = Math.floor(Date.now() / 1000);
    const DAY_S = 86_400;
    const end = nowS + 30 * DAY_S;
    const iso = (s: number) => new Date(s * 1000).toISOString();
    const sync = async (cancelAt: number | null, over: object = {}) => {
      fakeSub('sub_ana1', acct.stripeCustomerId, 'active', new Date(end * 1000));
      subs.set('sub_ana1', { ...subs.get('sub_ana1')!, cancel_at: cancelAt, ...over } as Stripe.Subscription);
      await send(event('customer.subscription.updated', { id: 'sub_ana1', customer: acct.stripeCustomerId })).expect(200);
      return status(agents.ana);
    };
    const scheduled = (at: number) => ({ state: 'cancellation_scheduled', hasAccess: true, subscription: { cancelAtPeriodEnd: true, currentPeriodEnd: iso(at) } });
    const renewing = { state: 'paid_active', hasAccess: true, subscription: { cancelAtPeriodEnd: false, currentPeriodEnd: iso(end) } };
    expect(await sync(end)).toMatchObject(scheduled(end)); // the portal's end-of-period cancellation
    expect(await sync(null)).toMatchObject(renewing); // the customer changed their mind
    expect(await sync(nowS + 10 * DAY_S)).toMatchObject(scheduled(nowS + 10 * DAY_S)); // earlier than the period end
    expect(await sync(nowS + 20 * DAY_S)).toMatchObject(scheduled(nowS + 20 * DAY_S)); // rescheduled
    // Beyond this period: it renews first, so nothing ends at this date and no unpaid time is granted.
    expect(await sync(end + 45 * DAY_S)).toMatchObject(renewing);
    // The date has passed and the deletion event is late: no access past it.
    expect(await sync(nowS - 60)).toMatchObject({ state: 'access_ended', hasAccess: false });
    // Unpaid renewal: coverage and the 7-day grace still come from the paid invoice, not from cancel_at.
    const covered = nowS - 3600;
    fake.paidInvoices.mockReset(); // drops a one-time answer an earlier test queued and never used; the default stays
    const paid = { status: 'paid', lines: { data: [{ parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } }, period: { end: covered } }] } };
    const inGrace = { state: 'payment_issue', hasAccess: true, subscription: { currentPeriodEnd: iso(covered), graceEndsAt: iso(covered + 7 * DAY_S) } };
    for (const over of [{ status: 'past_due' }, { status: 'canceled', cancellation_details: { reason: 'payment_failed' } }]) {
      fake.paidInvoices.mockResolvedValueOnce([paid as unknown as Stripe.Invoice]);
      expect(await sync(end, over)).toMatchObject(inGrace);
    }
    // Cancelled at once by request: access ends now, whatever cancel_at still says.
    expect(await sync(end, { status: 'canceled', cancellation_details: { reason: 'cancellation_requested' } })).toMatchObject({ state: 'access_ended', hasAccess: false });
  });

  it('admin: billing is SUPER_ADMIN only; filters map to the same states; Users shows the summary to SUPER_ADMIN only', async () => {
    await agents.admin.get(api('/admin/billing/accounts')).expect(403);
    await agents.ana.get(api('/admin/billing/accounts')).expect(401);
    const all = await agents.root.get(api('/admin/billing/accounts')).query({ limit: 100 }).expect(200);
    expect(all.headers['cache-control']).toBe('no-store');
    const mine = all.body.items.find((i: { accountId: string }) => i.accountId === ids.ana);
    expect(mine).toMatchObject({ state: 'access_ended', subscriptionStatus: 'canceled', plan: 'monthly', subscriptionReference: 'sub_ana1' });
    expect(JSON.stringify(all.body)).not.toMatch(/cus_|whsec|sk_test|card/);
    // ben never started anything: not a billing row.
    expect(all.body.items.some((i: { accountId: string }) => i.accountId === ids.ben)).toBe(false);
    const ended = await agents.root.get(api('/admin/billing/accounts')).query({ state: 'access_ended', accountId: ids.ana }).expect(200);
    expect(ended.body.items).toHaveLength(1);
    expect((await agents.root.get(api('/admin/billing/accounts')).query({ state: 'trial_active', accountId: ids.ana }).expect(200)).body.items).toEqual([]);
    await agents.root.get(api('/admin/billing/accounts')).query({ state: 'free' }).expect(400);
    await agents.root.get(api('/admin/billing/accounts')).query({ subscriptionReference: 'drop table' }).expect(400);

    const rootUser = (await agents.root.get(api(`/admin/users/${ids.ana}`)).expect(200)).body;
    expect(rootUser.billing).toMatchObject({ state: 'access_ended' });
    const benUser = (await agents.root.get(api(`/admin/users/${ids.ben}`)).expect(200)).body;
    expect(benUser.billing).toMatchObject({ state: 'trial_available', trialEndsAt: null });
    const adminView = (await agents.admin.get(api(`/admin/users/${ids.ana}`)).expect(200)).body;
    expect(adminView).not.toHaveProperty('billing');
    const list = (await agents.admin.get(api('/admin/users')).query({ search: emails.ana }).expect(200)).body;
    expect(list.items[0]).not.toHaveProperty('billing');
  });

  it('the gate reads the matched route, so the spelling of the URL cannot avoid it; reads and deletes stay open', async () => {
    // Express routes case-insensitively: this really reaches the recipients controller.
    await agents.old.post(api('/RECIPIENTS')).send({ firstName: 'Upper' }).expect(201);
    expect((await status(agents.ana)).hasAccess).toBe(false);
    await agents.ana.post(api('/RECIPIENTS')).send({ firstName: 'Upper' }).expect(402);
    await agents.ana.post(api('/Recipients/')).send({ firstName: 'Upper' }).expect(402);
    await agents.ana.post(api('/recipients?x=1')).send({ firstName: 'Upper' }).expect(402);
    const [mine] = (await agents.ana.get(api('/RECIPIENTS')).expect(200)).body.items as { id: string }[];
    await agents.ana.get(api(`/recipients/${mine!.id}`)).expect(200);
    await agents.ana.patch(api(`/recipients/${mine!.id}`)).send({ baseRevision: await revisionOf(`/recipients/${mine!.id}`), firstName: 'Changed' }).expect(402);
    await agents.ana.delete(api(`/recipients/${mine!.id}`)).expect((r) => expect(r.status).toBeLessThan(300));
    await agents.ana.post(api('/billing/portal')).expect(200); // billing stays open
  });

  describe('which subscription the account holds, and concurrent syncs', () => {
    // A second API process: syncs in one process queue per customer, so a race between commits needs two.
    let other: NestExpressApplication;
    beforeAll(async () => (other = await apiProcess()));
    afterAll(() => other?.close());
    const future = () => new Date(Date.now() + 30 * 86_400_000);
    let n = 0;
    const account = async () => {
      n += 1;
      const email = `billing.fx.${run}.sync${n}@example.test`;
      const { id } = await prisma.user.create({ data: { email, passwordHash: 'x', role: 'CUSTOMER', emailVerifiedAt: new Date() }, select: { id: true } });
      const customer = `cus_sync${n}${run}`;
      await prisma.billingAccount.create({ data: { userId: id, stripeCustomerId: customer, livemode: false } });
      return { id, customer };
    };
    const updated = (subscription: string, customer: string) => event('customer.subscription.updated', { id: subscription, customer });
    const stored = (userId: string) => prisma.billingAccount.findUniqueOrThrow({ where: { userId } });
    const audits = (userId: string) => prisma.auditLog.count({ where: { eventType: 'SUBSCRIPTION_SYNCED', subjectId: userId } });
    const state = async (userId: string) => (await app.get(BillingService).status(userId)).state;
    const tag = () => `${run}${(n += 1)}`;

    it('an old subscription\'s late events never displace the replacement; once it is final they change nothing and audit nothing', async () => {
      const { id, customer } = await account();
      const [a, b] = [`sub_a${tag()}`, `sub_b${tag()}`];
      fakeSub(a, customer, 'active', future());
      await send(updated(a, customer)).expect(200);
      expect(await stored(id)).toMatchObject({ stripeSubscriptionId: a, subscriptionStatus: 'active' });

      // The replacement: the first one lapsed, a new checkout succeeded.
      fakeSub(a, customer, 'past_due', new Date(Date.now() - 1000));
      fakeSub(b, customer, 'active', future());
      await send(event('checkout.session.completed', { id: 'cs_x', customer, subscription: b })).expect(200);
      // Readiness S2-001: the old one is still past_due (Stripe keeps retrying its charge): an admin alert, kept visible.
      expect(await stored(id)).toMatchObject({ stripeSubscriptionId: b, subscriptionStatus: 'active', additionalSubscriptionIds: [a] });

      // Dunning finishes on the old one, delivered after the replacement: the first event clears the alert (one audit
      // row); the account's subscription is untouched.
      fakeSub(a, customer, 'canceled', new Date(Date.now() - 1000));
      await send(updated(a, customer)).expect(200, { received: true });
      expect(await stored(id)).toMatchObject({ stripeSubscriptionId: b, subscriptionStatus: 'active', additionalSubscriptionIds: [] });
      const before = await audits(id);
      for (const late of [event('customer.subscription.deleted', { id: a, customer }), event('invoice.payment_failed', { id: 'in_x', customer, subscription: a })]) {
        await send(late).expect(200, { received: true, superseded: true });
        expect(await prisma.stripeEvent.count({ where: { id: late.id } })).toBe(1);
      }
      expect(await stored(id)).toMatchObject({ stripeSubscriptionId: b, subscriptionStatus: 'active' });
      expect(await state(id)).toBe('paid_active');
      expect(await audits(id)).toBe(before);
    });

    it('legitimate transitions still apply: renewal, scheduled cancellation, cancellation, then falling back to what is left', async () => {
      const { id, customer } = await account();
      const [a, b] = [`sub_a${tag()}`, `sub_b${tag()}`];
      fakeSub(a, customer, 'incomplete', future());
      await send(updated(a, customer)).expect(200);
      expect(await state(id)).toBe('payment_pending');
      const renewal = future();
      fakeSub(a, customer, 'active', renewal);
      await send(event('invoice.paid', { id: 'in_1', customer, subscription: a })).expect(200);
      expect((await stored(id)).currentPeriodEnd!.getTime()).toBe(Math.floor(renewal.getTime() / 1000) * 1000);
      fakeSub(a, customer, 'active', renewal, true);
      await send(updated(a, customer)).expect(200);
      expect(await state(id)).toBe('cancellation_scheduled');
      // A second, active subscription outranks the one that is cancelling, whichever event says so.
      fakeSub(b, customer, 'active', renewal);
      await send(updated(a, customer)).expect(200);
      const audit = await prisma.auditLog.findFirstOrThrow({ where: { eventType: 'SUBSCRIPTION_SYNCED', subjectId: id }, orderBy: { createdAt: 'desc' } });
      expect(audit.metadata).toMatchObject({ eventSubscriptionCurrent: false, subscriptionReplaced: true, newStatus: 'active' });
      expect(await stored(id)).toMatchObject({ stripeSubscriptionId: b, cancelAtPeriodEnd: false });
      // Cancelled for good: no entitled subscription left, so the account says so.
      fakeSub(b, customer, 'canceled', renewal);
      fakeSub(a, customer, 'canceled', renewal);
      await send(updated(b, customer)).expect(200);
      expect(await state(id)).toBe('access_ended');
    });

    it('a slow sync holding older Stripe data cannot overwrite a newer commit, even if it finishes last; it re-reads', async () => {
      const { id, customer } = await account();
      const a = `sub_a${tag()}`;
      fakeSub(a, customer, 'active', future());
      await send(updated(a, customer)).expect(200);
      const audited = await audits(id);

      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let read!: () => void;
      const hasRead = new Promise<void>((r) => (read = r));
      const stale = [...subs.values()].filter((s) => s.customer === customer);
      fake.listSubscriptions.mockImplementationOnce(async () => {
        read();
        await gate; // this response is delayed, and already out of date when it lands
        return stale;
      });
      const slowEvent = updated(a, customer);
      const slow = send(slowEvent).then((r) => r);
      await hasRead;

      fakeSub(a, customer, 'canceled', new Date(Date.now() - 1000));
      await send(updated(a, customer), WHSEC, () => other).expect(200);
      expect(await stored(id)).toMatchObject({ subscriptionStatus: 'canceled' });

      release();
      expect((await slow).status).toBe(200);
      expect(await stored(id)).toMatchObject({ subscriptionStatus: 'canceled' });
      expect(await state(id)).toBe('access_ended');
      // One audit row per update applied; the stale read never produced one.
      expect(await audits(id)).toBe(audited + 2);
      const rows = await prisma.auditLog.findMany({ where: { eventType: 'SUBSCRIPTION_SYNCED', subjectId: id } });
      expect(rows.filter((r) => (r.metadata as { newStatus: string }).newStatus === 'canceled')).toHaveLength(2);
      expect(await prisma.stripeEvent.count({ where: { id: slowEvent.id } })).toBe(1);
    });

    it('losing every sync attempt is a non-2xx with nothing recorded, so Stripe retries the event', async () => {
      const { id, customer } = await account();
      const a = `sub_a${tag()}`;
      fakeSub(a, customer, 'active', future());
      const contended = updated(a, customer);
      const spy = fake.listSubscriptions.getMockImplementation()!;
      // Another sync commits during each of this event's reads. Strictly increasing, like real syncs: a random time
      // could repeat the version just read, and then this event's write would rightly win.
      let version = Date.now() + 60_000;
      fake.listSubscriptions.mockImplementation(async (c: string) => {
        const listed = await spy(c);
        await prisma.billingAccount.update({ where: { userId: id }, data: { syncedAt: new Date(++version) } });
        return listed;
      });
      try {
        await send(contended).expect(503);
      } finally {
        fake.listSubscriptions.mockImplementation(spy);
      }
      expect(await prisma.stripeEvent.count({ where: { id: contended.id } })).toBe(0);
      expect(await audits(id)).toBe(0);
      await send(contended).expect(200);
      expect(await stored(id)).toMatchObject({ subscriptionStatus: 'active' });
    });
  });

  it('admin filters and the displayed state agree on every combination of trial, status, period and cancel flag', async () => {
    const now = new Date();
    const later = new Date(now.getTime() + 86_400_000);
    const earlier = new Date(now.getTime() - 86_400_000);
    const trials = [null, { startedAt: earlier, endsAt: later }, { startedAt: earlier, endsAt: earlier }];
    const statuses = ['active', 'trialing', 'past_due', 'incomplete', 'incomplete_expired', 'canceled', 'unpaid', 'paused', 'something_new'];
    type Acct = { subscriptionStatus: string | null; currentPeriodEnd: Date | null; cancelAtPeriodEnd: boolean; priceUnresolved?: boolean; graceEndsAt?: Date | null } | null;
    const accts: Acct[] = [null, { subscriptionStatus: null, currentPeriodEnd: null, cancelAtPeriodEnd: false }];
    for (const subscriptionStatus of statuses)
      for (const currentPeriodEnd of [later, earlier, null]) for (const cancelAtPeriodEnd of [false, true]) accts.push({ subscriptionStatus, currentPeriodEnd, cancelAtPeriodEnd });
    // Step 6: an unresolved price, in and out of a paid period.
    for (const subscriptionStatus of ['active', 'past_due', 'incomplete', 'canceled'])
      for (const currentPeriodEnd of [later, earlier]) accts.push({ subscriptionStatus, currentPeriodEnd, cancelAtPeriodEnd: false, priceUnresolved: true });
    // S2-002: renewal grace (in force / over) on every status, resolved and unresolved, coverage ended.
    for (const subscriptionStatus of statuses)
      for (const graceEndsAt of [later, earlier])
        for (const priceUnresolved of [false, true]) accts.push({ subscriptionStatus, currentPeriodEnd: earlier, cancelAtPeriodEnd: false, priceUnresolved, graceEndsAt });

    const expected = new Map<string, string>();
    const inScope = new Set<string>(); // listed accounts: a trial or a billing account
    const createdFrom = new Date();
    const policy = { enabled: true, enforceFrom: new Date(run - 60_000) };
    let i = 0;
    for (const trial of trials)
      for (const acct of accts) {
        i += 1;
        const { id, createdAt } = await prisma.user.create({
          data: {
            email: `billing.fx.${run}.state${i}@example.test`,
            passwordHash: 'x',
            role: 'CUSTOMER',
            ...(trial && { trial: { create: trial } }),
            ...(acct && { billingAccount: { create: { ...acct, stripeCustomerId: `cus_state${i}${run}`, livemode: false, syncedAt: acct.subscriptionStatus ? new Date() : null } } }),
          },
          select: { id: true, createdAt: true },
        });
        expected.set(id, accessState({ userCreatedAt: createdAt, trial, account: acct && { ...acct, plan: null } }, policy, now).state);
        if (trial || acct) inScope.add(id);
      }

    const seen = new Map<string, string[]>();
    for (const state of ADMIN_BILLING_FILTERS) {
      const rows = await prisma.user.findMany({ where: { AND: [{ id: { in: [...expected.keys()] } }, accessStateWhere(state, now)] }, select: { id: true } });
      for (const { id } of rows) seen.set(id, [...(seen.get(id) ?? []), state]);
    }
    for (const [id, state] of expected) {
      const want = (ADMIN_BILLING_FILTERS as readonly string[]).includes(state) ? [state] : [];
      expect([state, seen.get(id) ?? []]).toEqual([state, want]);
    }
    // Admin billing summary: over every non-state filter (here the fixtures' created range), each account once, and the
    // per-state counts are exactly the resolver's states; the page and the state filter never change them.
    const range = { from: createdFrom.toISOString(), to: new Date().toISOString() };
    const stripeCalls = () => Object.values(fake).reduce((n, f) => n + f.mock.calls.length, 0);
    const callsBefore = stripeCalls();
    // Scoped to this test's reader and accounts: other e2e files run in parallel on the same database and write their own
    // audit rows (a global count was flaky in the Step 6 combined run).
    const ours = { OR: [{ actorUserId: { in: [ids.root!, ids.admin!] } }, { subjectId: { in: [...expected.keys()] } }] };
    const auditBefore = await prisma.auditLog.count({ where: ours });
    const want: Record<string, number> = {};
    for (const id of inScope) want[expected.get(id)!] = (want[expected.get(id)!] ?? 0) + 1;
    const sum = (await agents.root.get(api('/admin/billing/accounts')).query({ ...range, limit: 5 }).expect(200)).body;
    expect(sum.items).toHaveLength(5);
    expect(sum.pagination.total).toBe(inScope.size);
    expect(sum.summary.accounts).toBe(inScope.size);
    expect(Object.fromEntries(Object.entries(sum.summary.states as Record<string, number>).filter(([, n]) => n > 0))).toEqual(want);
    expect(Object.values(sum.summary.states as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(inScope.size);
    const syncedInScope = inScope.size - (await prisma.user.count({ where: { id: { in: [...inScope] }, OR: [{ billingAccount: { is: null } }, { billingAccount: { is: { syncedAt: null } } }] } }));
    expect(sum.summary.verified).toBe(syncedInScope);
    const narrowed = (await agents.root.get(api('/admin/billing/accounts')).query({ ...range, state: 'payment_issue', limit: 100 }).expect(200)).body;
    expect(narrowed.summary).toEqual(sum.summary);
    expect(narrowed.items.every((i: { state: string }) => i.state === 'payment_issue')).toBe(true);
    expect(narrowed.pagination.total).toBe(want.payment_issue);
    // Reading never calls Stripe, writes audit rows, or changes records.
    expect(stripeCalls()).toBe(callsBefore);
    expect(await prisma.auditLog.count({ where: ours })).toBe(auditBefore);
    await agents.admin.get(api('/admin/billing/accounts')).query(range).expect(403);

    // Admin → Users "billing record" count: exactly the accounts outside the two no-record states.
    const recorded = await prisma.user.findMany({ where: { AND: [{ id: { in: [...expected.keys()] } }, billingRecordWhere] }, select: { id: true } });
    const noRecord = ['no_billing_record', 'trial_available'];
    expect(new Set(recorded.map((r) => r.id))).toEqual(new Set([...expected].filter(([, s]) => !noRecord.includes(s)).map(([id]) => id)));
    // Every filter is exercised, and the API serves the same answer, paginated on the server.
    expect(new Set(expected.values())).toEqual(new Set([...ADMIN_BILLING_FILTERS, 'trial_available']));
    const scheduled = [...expected].find(([, s]) => s === 'cancellation_scheduled')![0];
    const http = await agents.root.get(api('/admin/billing/accounts')).query({ state: 'cancellation_scheduled', accountId: scheduled }).expect(200);
    expect(http.body.items).toEqual([expect.objectContaining({ accountId: scheduled, state: 'cancellation_scheduled' })]);
    expect((await agents.root.get(api('/admin/billing/accounts')).query({ state: 'paid_active', accountId: scheduled }).expect(200)).body.items).toEqual([]);
    const page = await agents.root.get(api('/admin/billing/accounts')).query({ state: 'trial_active', limit: 5, page: 1 }).expect(200);
    expect(page.body.items.length).toBe(5);
    expect(page.body.items.every((b: { state: string }) => b.state === 'trial_active')).toBe(true);
    expect(page.body.pagination.total).toBeGreaterThanOrEqual([...expected.values()].filter((s) => s === 'trial_active').length);
  });
});
