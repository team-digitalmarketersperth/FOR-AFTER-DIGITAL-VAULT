import { Logger } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import session from 'express-session';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import request from 'supertest';
import { adminSignIn } from './admin-sign-in.js';
import { verifyEmail } from './verify-email.js';
import { AdminModule } from '../src/admin/admin.module.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { AFTER_DEATH_POLICY_VERSION } from '../src/billing/billing-access.js';
import { BillingModule } from '../src/billing/billing.module.js';
import { BillingService } from '../src/billing/billing.service.js';
import { StripeGateway } from '../src/billing/stripe-gateway.js';
import { configureApp } from '../src/config/app.setup.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RedisModule } from '../src/redis/redis.module.js';
import { RedisService } from '../src/redis/redis.service.js';

// Production Readiness S2-001 regression: one tracked purchase attempt per account, and every live subscription kept
// visible. Real HTTP, PostgreSQL and the real Stripe signature check; Stripe API calls are an in-memory fake that
// follows Stripe's documented model (one session per idempotency key, expiry only while open, a replay that never ran
// is validated afresh). Nothing reaches Stripe: these results are NOT evidence that a real payment was taken.
const WHSEC = 'whsec_test_fictional_secret_for_s2';
type FakeSession = { id: string; url: string; status: 'open' | 'complete' | 'expired'; expires_at: number; key: string; price: string; owner?: string };
const stripeError = (type: string, code?: string) => Object.assign(new Error(type), { type, code });

describe('S2-001 Checkout attempts and duplicate subscriptions (e2e, Stripe faked)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const run = Date.now();
  const names = ['kim', 'lou', 'max', 'ned', 'ora', 'pat', 'quin', 'rae', 'sal', 'tia', 'uma', 'vic', 'wen', 'xan', 'yul', 'zed', 'abe', 'ace', 'bea', 'cal', 'dee', 'eli', 'fay', 'gus', 'hal', 'ivy'] as const;
  type Name = (typeof names)[number];
  const email = (n: string) => `s2bill.${n}.${run}@example.test`;
  const password = 'StrongPassword123!';
  type Agent = ReturnType<typeof request.agent>;
  const agents = {} as Record<Name, Agent>;
  const ids = {} as Record<Name, string>;
  let root: Agent;

  const subs = new Map<string, Stripe.Subscription>();
  const sessions = new Map<string, FakeSession>();
  const byKey = new Map<string, string>();
  let n = 0;
  // Test hooks: run inside the fake create call (after Stripe "created" the session) / before an expire.
  const hooks: { afterCreate?: (s: FakeSession) => Promise<void> | void; beforeExpire?: (s: FakeSession) => void } = {};
  const fake = {
    createCustomer: vi.fn(async (userId: string) => ({ id: `cus_s2${userId.replace(/-/g, '').slice(0, 12)}${run}`, livemode: false }) as Stripe.Customer),
    createCheckout: vi.fn(async (input: { price: string; idempotencyKey: string; expiresAt: Date; userId: string }) => {
      const known = byKey.get(input.idempotencyKey);
      if (known) return sessions.get(known)! as unknown as Stripe.Checkout.Session; // a replay: the saved result
      // A request that runs now is validated now: Stripe needs expires_at at least 30 minutes ahead.
      if (input.expiresAt.getTime() - Date.now() < 30 * 60_000) throw stripeError('StripeInvalidRequestError', 'parameter_invalid_integer');
      const s: FakeSession = {
        id: `cs_s2_${run}_${++n}`,
        url: `https://checkout.stripe.example/c/s2_${n}`,
        status: 'open',
        expires_at: Math.floor(input.expiresAt.getTime() / 1000),
        key: input.idempotencyKey,
        price: input.price,
        owner: input.userId,
      };
      sessions.set(s.id, s);
      byKey.set(input.idempotencyKey, s.id);
      await hooks.afterCreate?.(s);
      return s as unknown as Stripe.Checkout.Session;
    }),
    retrieveCheckout: vi.fn(async (id: string) => {
      const s = sessions.get(id);
      if (!s) throw stripeError('StripeInvalidRequestError', 'resource_missing');
      return s as unknown as Stripe.Checkout.Session;
    }),
    expireCheckout: vi.fn(async (id: string) => {
      const s = sessions.get(id)!;
      hooks.beforeExpire?.(s);
      if (s.status !== 'open') throw stripeError('StripeInvalidRequestError');
      s.status = 'expired';
      return s as unknown as Stripe.Checkout.Session;
    }),
    createPortal: vi.fn(async () => ({ url: 'https://billing.stripe.example/p/s2' }) as Stripe.BillingPortal.Session),
    retrievePrice: vi.fn(
      async (id: string) =>
        ({ id, active: true, livemode: false, type: 'recurring', currency: 'aud', unit_amount: id.includes('premium') ? (/annual|year/.test(id) ? 6490 : 659) : /annual|year/.test(id) ? 10890 : 2199, recurring: { interval: id.includes('annual') ? 'year' : 'month', interval_count: 1, usage_type: 'licensed' } }) as Stripe.Price,
    ),
    retrieveSubscription: vi.fn(async (id: string) => subs.get(id)!),
    // S2-002 default: one paid invoice covering the subscription's own period (a paid renewal).
    paidInvoices: vi.fn(async (id: string): Promise<Stripe.Invoice[]> => {
      const end = Math.max(...(subs.get(id)?.items?.data ?? []).map((i) => i.current_period_end ?? 0));
      return [{ status: 'paid', lines: { data: [{ parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } }, period: { end } }] } } as unknown as Stripe.Invoice];
    }),
    listSubscriptions: vi.fn(async (customer: string) => [...subs.values()].filter((s) => s.customer === customer).reverse()),
  };
  const api = (p: string) => `/api/v1${p}`;
  const setSub = (id: string, customer: string, price: string, created: number, status = 'active') =>
    subs.set(id, {
      id,
      object: 'subscription',
      customer,
      status,
      livemode: false,
      created,
      cancel_at_period_end: false,
      items: { data: [{ price: { id: price }, current_period_end: Math.floor(Date.now() / 1000) + 30 * 86_400 }] },
    } as unknown as Stripe.Subscription);
  const eventIds: string[] = [];
  const send = (type: string, object: object, id = `evt_${randomUUID().replace(/-/g, '')}`) => {
    eventIds.push(id);
    const payload = JSON.stringify({ id, object: 'event', type, livemode: false, created: Math.floor(Date.now() / 1000), data: { object } });
    const header = Stripe.webhooks.generateTestHeaderString({ payload, secret: WHSEC });
    return request(app.getHttpServer()).post(api('/webhooks/stripe')).set('Stripe-Signature', header).set('Content-Type', 'application/json').send(payload);
  };
  const buy = (who: Name, tier: string, interval: string) => agents[who].post(api('/billing/checkout')).send({ tier, interval, afterDeathPolicyVersion: AFTER_DEATH_POLICY_VERSION });
  const attempts = (who: Name) => prisma.checkoutAttempt.findMany({ where: { userId: ids[who] }, orderBy: { createdAt: 'asc' } });
  const openAtStripe = (who: Name) => [...sessions.values()].filter((s) => s.status === 'open' && s.owner === ids[who]);
  const customerOf = async (who: Name) => (await prisma.billingAccount.findUniqueOrThrow({ where: { userId: ids[who] } })).stripeCustomerId;
  const ENV = {
    BILLING_ENABLED: 'true',
    BILLING_ENFORCE_FROM: new Date(run - 60_000).toISOString(),
    STRIPE_SECRET_KEY: 'sk_test_fictional_not_a_real_key',
    STRIPE_WEBHOOK_SECRET: WHSEC,
    STRIPE_PRICE_PREMIUM_MONTHLY: 'price_s2_premium_monthly',
    STRIPE_PRICE_PREMIUM_ANNUAL: 'price_s2_premium_annual',
    STRIPE_PRICE_COMPLETE_MONTHLY: 'price_s2_complete_monthly',
    STRIPE_PRICE_COMPLETE_ANNUAL: 'price_s2_complete_annual',
    THROTTLE_KEY_PREFIX: `for_after:test_s2_billing_throttle:${run}:`,
  };

  beforeAll(async () => {
    Object.assign(process.env, ENV);
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, RedisModule, AuthModule, BillingModule, AdminModule],
    })
      .overrideProvider(StripeGateway)
      .useFactory({ factory: (config: ConfigService) => Object.assign(new StripeGateway(config), fake), inject: [ConfigService] })
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
    configureApp(app, new session.MemoryStore(), new session.MemoryStore());
    await app.init();
    prisma = app.get(PrismaService);
    for (const k of [...names, 'root']) {
      await resetThrottle();
      await request(app.getHttpServer()).post(api('/auth/register')).send({ email: email(k), password, firstName: k, lastName: 'Test' }).expect(202).then(() => verifyEmail(email(k)));
    }
    await prisma.user.update({ where: { email: email('root') }, data: { role: 'SUPER_ADMIN' } });
    for (const k of names) {
      await resetThrottle();
      const agent = request.agent(app.getHttpServer());
      await agent.post(api('/auth/login')).send({ email: email(k), password }).expect(200);
      agents[k] = agent;
      ids[k] = (await prisma.user.findUniqueOrThrow({ where: { email: email(k) } })).id;
    }
    await resetThrottle();
    root = (await adminSignIn(app, email('root'), password)).agent;
  });

  // Route throttles (five sign-ins, ten Checkouts a minute): this run's own keys are cleared between steps.
  const resetThrottle = async () => {
    const redis = app.get(RedisService).client;
    for (const key of await redis.keys(`${ENV.THROTTLE_KEY_PREFIX}*`)) await redis.del(key);
  };

  beforeEach(async () => {
    await resetThrottle();
    delete hooks.afterCreate;
    delete hooks.beforeExpire;
  });

  afterAll(async () => {
    for (const k of Object.keys(ENV)) delete process.env[k];
    await prisma?.stripeEvent.deleteMany({ where: { id: { in: eventIds } } });
    await prisma?.user.deleteMany({ where: { email: { in: [...names, 'root'].map(email) } } });
    await app?.close();
  });

  it('BILLING_SALES_ALLOWLIST: only the listed account can buy or start a trial; to anyone else billing looks switched off', async () => {
    const env: Record<string, string> = { ...ENV, BILLING_SALES_ALLOWLIST: ` ${email('kim').toUpperCase()} ` };
    const billing = new BillingService(prisma, app.get(StripeGateway), { get: (k: string) => env[k] } as unknown as ConfigService);
    const checkout = (who: Name) => billing.checkout(ids[who], 'PREMIUM', 'monthly', AFTER_DEATH_POLICY_VERSION);
    expect(await billing.status(ids.kim)).toMatchObject({ enabled: true, trialEligible: true, plans: ['monthly', 'annual'] });
    expect(await billing.status(ids.lou)).toMatchObject({ enabled: false, trialEligible: false, plans: [], checkoutOptions: [], hasAccess: false });
    const [customers, created] = [fake.createCustomer.mock.calls.length, fake.createCheckout.mock.calls.length];
    await expect(checkout('lou')).rejects.toMatchObject({ status: 503 });
    await expect(billing.startTrial(ids.lou, { type: 'CUSTOMER', userId: ids.lou })).rejects.toMatchObject({ status: 404 });
    expect([fake.createCustomer.mock.calls.length, fake.createCheckout.mock.calls.length]).toEqual([customers, created]); // Stripe untouched
    expect(await prisma.customerTrial.count({ where: { userId: ids.lou } })).toBe(0);
    const { url } = await checkout('kim');
    expect(url).toBe(openAtStripe('kim')[0]!.url);
    // Leave kim as the next test expects.
    openAtStripe('kim')[0]!.status = 'expired';
    await prisma.checkoutAttempt.deleteMany({ where: { userId: ids.kim } });
  });

  it('two tabs, different plans: the first session is expired at Stripe before the second exists; one payable session remains', async () => {
    const first = await buy('kim', 'PREMIUM', 'monthly').expect(200);
    const second = await buy('kim', 'COMPLETE', 'annual').expect(200);
    expect(second.body.url).not.toBe(first.body.url);
    expect(openAtStripe('kim')).toHaveLength(1);
    expect(openAtStripe('kim')[0]!.price).toBe('price_s2_complete_annual');
    expect((await attempts('kim')).map((a) => a.status)).toEqual(['EXPIRED', 'OPEN']);
  });

  it('retries and double clicks of the same plan reuse the open session (same idempotency key, one Stripe session)', async () => {
    const before = fake.createCheckout.mock.calls.length;
    const a = await buy('lou', 'PREMIUM', 'annual').expect(200);
    const b = await buy('lou', 'PREMIUM', 'annual').expect(200);
    const [c, d] = await Promise.all([buy('lou', 'PREMIUM', 'annual'), buy('lou', 'PREMIUM', 'annual')]);
    expect([c.status, d.status]).toEqual([200, 200]);
    expect(new Set([a.body.url, b.body.url, c.body.url, d.body.url]).size).toBe(1);
    expect(fake.createCheckout.mock.calls.length - before).toBe(1);
    expect(openAtStripe('lou')).toHaveLength(1);
    const keys = fake.createCheckout.mock.calls.slice(before).map((x) => (x[0] as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).toBe(`checkout-attempt-${(await attempts('lou'))[0]!.id}`);
  });

  it('concurrent requests for different plans (as from separate API processes) never leave two payable sessions', async () => {
    // Slow Stripe creates, so the requests overlap inside the create call.
    hooks.afterCreate = () => new Promise((r) => setTimeout(r, 150));
    const plans = [
      ['PREMIUM', 'monthly'],
      ['COMPLETE', 'monthly'],
      ['PREMIUM', 'annual'],
      ['COMPLETE', 'annual'],
    ] as const;
    for (let round = 0; round < 3; round++) {
      await resetThrottle();
      const res = await Promise.all(plans.map(([t, i]) => buy('max', t, i)));
      for (const r of res) expect([200, 409]).toContain(r.status);
      expect(res.some((r) => r.status === 200)).toBe(true);
      expect(openAtStripe('max').length).toBeLessThanOrEqual(1);
      expect((await attempts('max')).filter((a) => a.status === 'PENDING' || a.status === 'OPEN').length).toBeLessThanOrEqual(1);
    }
  });

  it('a Stripe timeout after the session was created: the retry recovers that session instead of making another', async () => {
    hooks.afterCreate = () => {
      delete hooks.afterCreate;
      throw stripeError('StripeConnectionError'); // Stripe created it; the response was lost
    };
    await buy('ned', 'COMPLETE', 'monthly').expect(503);
    expect((await attempts('ned')).map((a) => a.status)).toEqual(['PENDING']);
    // Another plan right away is refused while the first may still be landing.
    await buy('ned', 'PREMIUM', 'monthly').expect(409);
    const again = await buy('ned', 'COMPLETE', 'monthly').expect(200);
    expect(openAtStripe('ned')).toHaveLength(1);
    expect(again.body.url).toBe(openAtStripe('ned')[0]!.url);
    expect((await attempts('ned')).map((a) => a.status)).toEqual(['OPEN']);
  });

  it('process interruption: a stale PENDING attempt is replayed with its stored key; a create that never ran is abandoned, one that ran is found and expired', async () => {
    // (a) The API died before Stripe ever saw the request; 35 minutes on, a replay is invalid (expires_at too soon).
    const lost = await prisma.checkoutAttempt.create({
      data: { userId: ids.ora, tier: 'PREMIUM', interval: 'monthly', priceId: 'price_s2_premium_monthly', expiresAt: new Date(Date.now() + 25 * 60_000), createdAt: new Date(Date.now() - 35 * 60_000) },
    });
    await buy('ora', 'COMPLETE', 'monthly').expect(200);
    expect((await prisma.checkoutAttempt.findUniqueOrThrow({ where: { id: lost.id } })).status).toBe('ABANDONED');
    expect(openAtStripe('ora')).toHaveLength(1);

    // (b) The API died after Stripe created the session but before it was stored: the replay finds it, then expires it.
    await prisma.checkoutAttempt.updateMany({ where: { userId: ids.ora, status: 'OPEN' }, data: { status: 'EXPIRED' } });
    for (const s of openAtStripe('ora')) s.status = 'expired';
    const ran = await prisma.checkoutAttempt.create({
      data: { userId: ids.ora, tier: 'PREMIUM', interval: 'annual', priceId: 'price_s2_premium_annual', expiresAt: new Date(Date.now() + 50 * 60_000), createdAt: new Date(Date.now() - 10 * 60_000) },
    });
    await fake.createCheckout({ price: ran.priceId, idempotencyKey: `checkout-attempt-${ran.id}`, expiresAt: ran.expiresAt, userId: ids.ora });
    const orphan = openAtStripe('ora')[0]!;
    await buy('ora', 'COMPLETE', 'annual').expect(200);
    expect(sessions.get(orphan.id)!.status).toBe('expired');
    expect((await prisma.checkoutAttempt.findUniqueOrThrow({ where: { id: ran.id } })).status).toBe('EXPIRED');
    expect(openAtStripe('ora')).toHaveLength(1);
  });

  it('an expired or nearly expired session is never handed out again; a new one is made', async () => {
    const a = await buy('pat', 'PREMIUM', 'monthly').expect(200);
    openAtStripe('pat')[0]!.status = 'expired';
    const b = await buy('pat', 'PREMIUM', 'monthly').expect(200);
    expect(b.body.url).not.toBe(a.body.url);
    const s = openAtStripe('pat')[0]!;
    s.expires_at = Math.floor(Date.now() / 1000) + 120; // two minutes left
    const c = await buy('pat', 'PREMIUM', 'monthly').expect(200);
    expect(c.body.url).not.toBe(b.body.url);
    expect(sessions.get(s.id)!.status).toBe('expired');
    expect(openAtStripe('pat')).toHaveLength(1);
  });

  it('payment completing during the expiry: refused as being confirmed, no second session; then Stripe’s subscription refuses before any webhook', async () => {
    await buy('quin', 'PREMIUM', 'monthly').expect(200);
    const cus = await customerOf('quin');
    hooks.beforeExpire = (s) => {
      s.status = 'complete'; // paid a moment before the expire reached Stripe
      setSub(`sub_S2quin${run}`, cus, s.price, 1);
    };
    const before = fake.createCheckout.mock.calls.length;
    const res = await buy('quin', 'COMPLETE', 'monthly').expect(409);
    expect(res.body.message).toMatch(/being confirmed/);
    expect(fake.createCheckout.mock.calls.length).toBe(before);
    expect((await attempts('quin')).map((a) => a.status)).toEqual(['COMPLETED']);
    // The webhook is late (or Stripe is still retrying it): Stripe's own subscription list refuses a new purchase.
    await buy('quin', 'COMPLETE', 'annual').expect(409);
    expect(fake.createCheckout.mock.calls.length).toBe(before);
    expect(await prisma.checkoutAttempt.count({ where: { userId: ids.quin } })).toBe(1);
  });

  it('webhook versus Checkout: a session completed at Stripe with its webhook not yet processed refuses the next purchase', async () => {
    await buy('rae', 'COMPLETE', 'annual').expect(200);
    const s = openAtStripe('rae')[0]!;
    s.status = 'complete';
    setSub(`sub_S2rae${run}`, await customerOf('rae'), s.price, 1, 'incomplete'); // first payment still settling
    await buy('rae', 'PREMIUM', 'annual').expect(409);
    await buy('rae', 'COMPLETE', 'annual').expect(409);
    expect(openAtStripe('rae')).toHaveLength(0);
    // The completed webhook records the attempt's outcome; a repeat is a duplicate.
    const ev = `evt_s2rae${run}`;
    await send('checkout.session.completed', { id: s.id, customer: await customerOf('rae'), subscription: `sub_S2rae${run}` }, ev).expect(200);
    await send('checkout.session.completed', { id: s.id, customer: await customerOf('rae'), subscription: `sub_S2rae${run}` }, ev).expect(200, { received: true, duplicate: true });
    expect((await attempts('rae')).map((a) => a.status)).toEqual(['COMPLETED']);
    expect((await agents.rae.get(api('/billing')).expect(200)).body).toMatchObject({ state: 'payment_pending', hasAccess: false });
    // While the first payment is pending, concurrent starts (any plan) are all refused and create nothing at Stripe.
    const created = fake.createCheckout.mock.calls.length;
    const burst = await Promise.all(
      (['PREMIUM', 'COMPLETE', 'PREMIUM', 'COMPLETE', 'PREMIUM'] as const).map((tier, i) => buy('rae', tier, i % 2 ? 'annual' : 'monthly')),
    );
    expect(burst.map((r) => r.status)).toEqual([409, 409, 409, 409, 409]);
    expect(fake.createCheckout.mock.calls.length).toBe(created);
    expect(openAtStripe('rae')).toHaveLength(0);
    expect(await prisma.checkoutAttempt.count({ where: { userId: ids.rae } })).toBe(1);
  });

  it('a subscription made outside this Checkout (state payment_pending): the refusal also expires the session opened before it', async () => {
    await buy('vic', 'PREMIUM', 'monthly').expect(200);
    const cus = await customerOf('vic');
    setSub(`sub_S2vic${run}`, cus, 'price_s2_premium_monthly', 1, 'incomplete');
    await send('customer.subscription.created', { id: `sub_S2vic${run}`, customer: cus }).expect(200);
    expect((await agents.vic.get(api('/billing')).expect(200)).body).toMatchObject({ state: 'payment_pending', hasAccess: false });
    expect(openAtStripe('vic')).toHaveLength(1); // still payable until a purchase is attempted
    const burst = await Promise.all([buy('vic', 'PREMIUM', 'monthly'), buy('vic', 'COMPLETE', 'annual'), buy('vic', 'PREMIUM', 'monthly')]);
    expect(burst.map((r) => r.status)).toEqual([409, 409, 409]);
    expect(openAtStripe('vic')).toHaveLength(0);
    expect((await attempts('vic')).map((a) => a.status)).toEqual(['EXPIRED']);
  });

  it('checkout.session.expired from Stripe frees the slot', async () => {
    await buy('sal', 'PREMIUM', 'monthly').expect(200);
    const s = openAtStripe('sal')[0]!;
    s.status = 'expired';
    await send('checkout.session.expired', { id: s.id, customer: await customerOf('sal') }).expect(200);
    expect((await attempts('sal')).map((a) => a.status)).toEqual(['EXPIRED']);
    await buy('sal', 'PREMIUM', 'monthly').expect(200);
  });

  it('pre-existing duplicates: both live subscriptions stay visible to admins and the customer; access kept; events for either are not lost; nothing is cancelled', async () => {
    await buy('tia', 'PREMIUM', 'monthly').expect(200);
    const cus = await customerOf('tia');
    const premium = `sub_S2tiaPremium${run}`;
    const complete = `sub_S2tiaComplete${run}`;
    setSub(premium, cus, 'price_s2_premium_monthly', 1);
    setSub(complete, cus, 'price_s2_complete_monthly', 2);
    await send('checkout.session.completed', { id: 'cs_s2_tia_a', customer: cus, subscription: premium }).expect(200);
    const stored = await prisma.billingAccount.findUniqueOrThrow({ where: { userId: ids.tia } });
    expect(stored.stripeSubscriptionId).toBe(complete);
    expect(stored.additionalSubscriptionIds).toEqual([premium]);
    // Out of order: a later event about the extra subscription changes nothing further, and it stays recorded.
    await send('customer.subscription.updated', { id: premium, customer: cus }).expect(200, { received: true, superseded: true });

    const me = (await agents.tia.get(api('/billing')).expect(200)).body;
    expect(me).toMatchObject({ state: 'paid_active', hasAccess: true, subscription: { multipleSubscriptions: true } });
    expect(JSON.stringify(me)).not.toContain('sub_'); // no Stripe ids for the Customer

    const one = (await root.get(api(`/admin/billing/accounts?accountId=${ids.tia}`)).expect(200)).body;
    expect(one.items[0]).toMatchObject({ subscriptionReference: complete, additionalSubscriptionReferences: [premium] });
    expect(one.summary.multipleSubscriptions).toBeGreaterThanOrEqual(1);
    const alerts = (await root.get(api('/admin/billing/accounts?alert=multiple_subscriptions&limit=100')).expect(200)).body;
    expect(alerts.items.map((i: { accountId: string }) => i.accountId)).toContain(ids.tia);
    const byExtra = (await root.get(api(`/admin/billing/accounts?subscriptionReference=${premium}`)).expect(200)).body;
    expect(byExtra.items.map((i: { accountId: string }) => i.accountId)).toEqual([ids.tia]);
    const audits = await prisma.auditLog.findMany({ where: { subjectId: ids.tia, eventType: 'SUBSCRIPTION_SYNCED' }, select: { metadata: true } });
    expect(JSON.stringify(audits)).toContain(premium);
    // No further purchase while either is live.
    await buy('tia', 'COMPLETE', 'annual').expect(409);

    // Support cancels the extra one in Stripe: the alert clears on its event; access stays on the remaining one.
    setSub(premium, cus, 'price_s2_premium_monthly', 1, 'canceled');
    await send('customer.subscription.deleted', { id: premium, customer: cus }).expect(200);
    expect((await prisma.billingAccount.findUniqueOrThrow({ where: { userId: ids.tia } })).additionalSubscriptionIds).toEqual([]);
    expect((await agents.tia.get(api('/billing')).expect(200)).body).toMatchObject({ state: 'paid_active', subscription: { multipleSubscriptions: false } });
  });

  it('Stripe outages never start an untracked purchase: a failed expiry, session read or subscription read refuses with 503', async () => {
    await buy('uma', 'PREMIUM', 'monthly').expect(200);
    fake.retrieveCheckout.mockRejectedValueOnce(stripeError('StripeAPIError')); // reading the open attempt
    await buy('uma', 'COMPLETE', 'monthly').expect(503);
    fake.expireCheckout.mockRejectedValueOnce(stripeError('StripeAPIError'));
    fake.retrieveCheckout.mockImplementationOnce(async (id: string) => sessions.get(id) as never); // resolve: open
    fake.retrieveCheckout.mockRejectedValueOnce(stripeError('StripeAPIError')); // after the failed expire: unknown
    await buy('uma', 'COMPLETE', 'monthly').expect(503);
    expect(openAtStripe('uma')).toHaveLength(1);
    openAtStripe('uma')[0]!.status = 'expired';
    fake.listSubscriptions.mockRejectedValueOnce(stripeError('StripeAPIError'));
    await buy('uma', 'COMPLETE', 'monthly').expect(503);
    expect(openAtStripe('uma')).toHaveLength(0);
    await buy('uma', 'COMPLETE', 'monthly').expect(200);
    expect(openAtStripe('uma')).toHaveLength(1);
  });

  describe('reuse path: Stripe is read before any URL is handed out (webhook delayed)', () => {
    const paidElsewhere = async (who: Name, status = 'active') => setSub(`sub_S2${who}${run}`, await customerOf(who), 'price_s2_premium_monthly', 1, status);

    it('regression: a same-plan retry with a subscription Stripe holds but no webhook yet gets no URL; the open session is expired', async () => {
      const first = await buy('wen', 'PREMIUM', 'monthly').expect(200);
      await paidElsewhere('wen');
      expect((await agents.wen.get(api('/billing')).expect(200)).body.state).not.toBe('paid_active'); // the webhook is late
      const created = fake.createCheckout.mock.calls.length;
      const retry = await buy('wen', 'PREMIUM', 'monthly'); // before the fix: 200 with first.body.url, still payable
      expect(retry.status).toBe(409);
      expect(retry.body.url).toBeUndefined();
      expect(JSON.stringify(retry.body)).not.toContain(first.body.url);
      expect(openAtStripe('wen')).toHaveLength(0);
      expect((await attempts('wen')).map((a) => a.status)).toEqual(['EXPIRED']);
      expect(fake.createCheckout.mock.calls.length).toBe(created);
      // The refusal says "manage it from your plan page": that page must now offer a working Manage billing.
      const plan = (await agents.wen.get(api('/billing')).expect(200)).body;
      expect(plan.state).toBe('paid_active');
      expect(plan.canManageSubscription).toBe(true);
      expect((await agents.wen.post(api('/billing/portal')).expect(200)).body.url).toBe('https://billing.stripe.example/p/s2');
      // The late webhook still applies (recorded once), and changes nothing further.
      const sub = subs.get(`sub_S2wen${run}`)!;
      const evt = `evt_late_wen_${run}`;
      await send('customer.subscription.created', sub, evt).expect(200);
      expect(await prisma.stripeEvent.count({ where: { id: evt } })).toBe(1);
      expect((await agents.wen.get(api('/billing')).expect(200)).body.state).toBe('paid_active');
    });

    it('five concurrent same-plan and mixed-plan retries while the webhook is late: all 409, no URL, nothing created, session closed once', async () => {
      await buy('xan', 'PREMIUM', 'monthly').expect(200);
      await paidElsewhere('xan', 'incomplete'); // first payment still settling counts as held too
      const created = fake.createCheckout.mock.calls.length;
      const burst = await Promise.all(
        ([['PREMIUM', 'monthly'], ['PREMIUM', 'monthly'], ['COMPLETE', 'annual'], ['PREMIUM', 'monthly'], ['COMPLETE', 'monthly']] as const).map(([t, i]) => buy('xan', t, i)),
      );
      expect(burst.map((r) => r.status)).toEqual([409, 409, 409, 409, 409]);
      expect(burst.every((r) => r.body.url === undefined)).toBe(true);
      expect(fake.createCheckout.mock.calls.length).toBe(created);
      expect(openAtStripe('xan')).toHaveLength(0);
      expect((await attempts('xan')).map((a) => a.status)).toEqual(['EXPIRED']);
    });

    it('subscription lookup fails: 503 with no URL; the session is not counted as closed; the next request refuses and closes it', async () => {
      await buy('yul', 'PREMIUM', 'monthly').expect(200);
      await paidElsewhere('yul');
      fake.listSubscriptions.mockRejectedValueOnce(stripeError('StripeAPIError'));
      const res = await buy('yul', 'PREMIUM', 'monthly').expect(503);
      expect(res.body.url).toBeUndefined();
      expect((await attempts('yul')).map((a) => a.status)).toEqual(['OPEN']);
      await buy('yul', 'PREMIUM', 'monthly').expect(409);
      expect(openAtStripe('yul')).toHaveLength(0);
      expect((await attempts('yul')).map((a) => a.status)).toEqual(['EXPIRED']);
    });

    it('expiry fails: still 409 with no URL; the attempt stays OPEN and an error is logged (never pretended closed); a later retry closes it', async () => {
      await buy('zed', 'PREMIUM', 'monthly').expect(200);
      await paidElsewhere('zed');
      const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        fake.expireCheckout.mockRejectedValueOnce(stripeError('StripeAPIError'));
        fake.retrieveCheckout.mockRejectedValueOnce(stripeError('StripeAPIError')); // its real status is unknown too
        const res = await buy('zed', 'PREMIUM', 'monthly').expect(409);
        expect(res.body.url).toBeUndefined();
        expect(openAtStripe('zed')).toHaveLength(1);
        expect((await attempts('zed')).map((a) => a.status)).toEqual(['OPEN']);
        expect(error.mock.calls.flat().join(' ')).toMatch(/billing_checkout_open_session_not_closed user \S+ attempt \S+/);
      } finally {
        error.mockRestore();
      }
      await buy('zed', 'COMPLETE', 'annual').expect(409);
      expect(openAtStripe('zed')).toHaveLength(0);
      expect((await attempts('zed')).map((a) => a.status)).toEqual(['EXPIRED']);
    });

    it('refusal-time sync fails: still 409 with no URL, and the wording promises no Manage billing that is not there; the late webhook then applies it', async () => {
      await buy('bea', 'PREMIUM', 'monthly').expect(200);
      await paidElsewhere('bea');
      const real = fake.listSubscriptions.getMockImplementation()!;
      const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        fake.listSubscriptions.mockImplementationOnce(real).mockRejectedValueOnce(stripeError('StripeAPIError')); // the check works, the sync's read fails
        const res = await buy('bea', 'PREMIUM', 'monthly').expect(409);
        expect(res.body.url).toBeUndefined();
        expect(res.body.message).toMatch(/can take a few minutes to appear on your plan page/);
        expect(res.body.message).not.toMatch(/Manage it/);
        expect(error.mock.calls.flat().join(' ')).toMatch(/billing_checkout_refusal_sync_failed user \S+/);
      } finally {
        error.mockRestore();
      }
      expect((await agents.bea.get(api('/billing')).expect(200)).body.canManageSubscription).toBe(false);
      expect(openAtStripe('bea')).toHaveLength(0); // the session is still expired: only the sync failed
      await send('customer.subscription.created', subs.get(`sub_S2bea${run}`)!).expect(200);
      const plan = (await agents.bea.get(api('/billing')).expect(200)).body;
      expect([plan.state, plan.canManageSubscription]).toEqual(['paid_active', true]);
    });

    it('refusal-time sync never revives an ended subscription and never grants an unknown price: ended → no refusal; unknown price → unresolved, no paid access', async () => {
      const first = await buy('cal', 'PREMIUM', 'monthly').expect(200);
      setSub(`sub_S2calold${run}`, await customerOf('cal'), 'price_s2_premium_monthly', 1, 'canceled');
      const ok = await buy('cal', 'PREMIUM', 'monthly').expect(200); // an ended subscription blocks nothing and is not synced
      expect(ok.body.url).toBe(first.body.url);
      const cal = (await agents.cal.get(api('/billing')).expect(200)).body;
      expect([cal.state, cal.canManageSubscription]).toEqual(['trial_available', false]);
      await buy('dee', 'PREMIUM', 'monthly').expect(200);
      setSub(`sub_S2dee${run}`, await customerOf('dee'), 'price_not_in_catalog', 1);
      await buy('dee', 'PREMIUM', 'monthly').expect(409);
      const dee = (await agents.dee.get(api('/billing')).expect(200)).body;
      expect(dee.state).toBe('plan_unresolved'); // fail closed: no tier, no paid access
      expect(dee.hasAccess).toBe(false);
      expect(dee.canManageSubscription).toBe(true); // but the customer can still reach Stripe to manage or cancel it
    });

    it('refusal-time sync racing the webhook: every Checkout 409, the signed webhook is recorded once, one consistent paid state', async () => {
      await buy('eli', 'PREMIUM', 'monthly').expect(200);
      await paidElsewhere('eli');
      const evt = `evt_race_eli_${run}`;
      const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        const [hook, ...buys] = await Promise.all([
          send('customer.subscription.created', subs.get(`sub_S2eli${run}`)!, evt),
          buy('eli', 'PREMIUM', 'monthly'),
          buy('eli', 'COMPLETE', 'annual'),
          buy('eli', 'PREMIUM', 'monthly'),
        ]);
        expect(hook.status).toBe(200);
        expect(buys.map((r) => r.status)).toEqual([409, 409, 409]);
        expect(buys.every((r) => r.body.url === undefined)).toBe(true);
        expect(error.mock.calls.flat().join(' ')).not.toMatch(/refusal_sync_failed/); // a lost version race is not a failure
      } finally {
        error.mockRestore();
      }
      expect(await prisma.stripeEvent.count({ where: { id: evt } })).toBe(1);
      const acct = await prisma.billingAccount.findUniqueOrThrow({ where: { userId: ids.eli } });
      expect([acct.stripeSubscriptionId, acct.subscriptionStatus, acct.tier]).toEqual([`sub_S2eli${run}`, 'active', 'PREMIUM']);
      expect(openAtStripe('eli')).toHaveLength(0);
    });

    it('expiry failed: the old tab stays payable, admins see it, and the reconciler expires it once Stripe answers again (not before)', async () => {
      await buy('fay', 'PREMIUM', 'monthly').expect(200);
      await paidElsewhere('fay');
      const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const billing = app.get(BillingService);
      let seen = 0;
      try {
        fake.expireCheckout.mockRejectedValueOnce(stripeError('StripeAPIError'));
        fake.retrieveCheckout.mockRejectedValueOnce(stripeError('StripeAPIError'));
        await buy('fay', 'PREMIUM', 'monthly').expect(409);
        expect(openAtStripe('fay')).toHaveLength(1); // honestly: still payable at Stripe right now
        expect((await attempts('fay')).map((a) => a.status)).toEqual(['OPEN']);
        seen = (await root.get(api(`/admin/billing/accounts?accountId=${ids.fay}`)).expect(200)).body.summary.openCheckoutsBesideSubscription;
        expect(seen).toBeGreaterThanOrEqual(1);
        // Stripe still down at the next tick: nothing pretended, retried later.
        const real = fake.listSubscriptions.getMockImplementation()!;
        fake.listSubscriptions.mockRejectedValue(stripeError('StripeAPIError'));
        await billing.reconcileOpenCheckouts();
        expect(openAtStripe('fay')).toHaveLength(1);
        expect(warn.mock.calls.flat().join(' ')).toMatch(new RegExp(`billing_checkout_reconcile_unavailable user ${ids.fay}`));
        // Stripe back: the next tick closes it without the customer doing anything.
        fake.listSubscriptions.mockReset();
        fake.listSubscriptions.mockImplementation(real);
        await billing.reconcileOpenCheckouts();
      } finally {
        error.mockRestore();
        warn.mockRestore();
      }
      expect(openAtStripe('fay')).toHaveLength(0);
      expect((await attempts('fay')).map((a) => a.status)).toEqual(['EXPIRED']);
      const after = (await root.get(api(`/admin/billing/accounts?accountId=${ids.fay}`)).expect(200)).body.summary;
      expect(after.openCheckoutsBesideSubscription).toBeLessThan(seen); // global count: fay's is gone
    });

    it('a session past its expires_at cannot be paid: the reconciler never asks Stripe about it and admins are not alerted', async () => {
      await buy('gus', 'PREMIUM', 'monthly').expect(200);
      await paidElsewhere('gus');
      await send('customer.subscription.created', subs.get(`sub_S2gus${run}`)!).expect(200); // recorded: the tab is now beside it
      const count = async () => (await root.get(api(`/admin/billing/accounts?accountId=${ids.gus}`)).expect(200)).body.summary.openCheckoutsBesideSubscription as number;
      const live = await count();
      expect(live).toBeGreaterThanOrEqual(1);
      await prisma.checkoutAttempt.updateMany({ where: { userId: ids.gus, status: 'OPEN' }, data: { expiresAt: new Date(Date.now() - 1000) } });
      expect(await count()).toBe(live - 1);
      const customer = await customerOf('gus');
      fake.listSubscriptions.mockClear();
      await app.get(BillingService).reconcileOpenCheckouts();
      expect(fake.listSubscriptions.mock.calls.some(([c]) => c === customer)).toBe(false);
      expect((await attempts('gus')).map((a) => a.status)).toEqual(['OPEN']); // settled by its webhook or the next request
    });

    it('past expiry with no webhook: the reconciler reads the outcome back (paid just before expiry → completed and synced; swept → expired), visible to admins until then', async () => {
      const summary = async () => (await root.get(api('/admin/billing/accounts')).expect(200)).body.summary as { checkoutsAwaitingOutcome: number };
      for (const who of ['hal', 'ivy'] as const) await buy(who, 'PREMIUM', 'monthly').expect(200);
      const [hal] = await attempts('hal');
      const [ivy] = await attempts('ivy');
      // hal paid moments before expires_at; neither webhook (session completed, subscription created) ever arrives.
      await paidElsewhere('hal');
      Object.assign(sessions.get(hal.stripeSessionId!)!, { status: 'complete', subscription: `sub_S2hal${run}` });
      sessions.get(ivy.stripeSessionId!)!.status = 'expired'; // Stripe's sweep; its webhook is lost too
      const before = (await summary()).checkoutsAwaitingOutcome;
      // Past expiry, but inside the settle margin: left alone (Stripe may still be sweeping).
      await prisma.checkoutAttempt.updateMany({ where: { userId: { in: [ids.hal, ids.ivy] }, status: 'OPEN' }, data: { expiresAt: new Date(Date.now() - 60_000) } });
      expect((await summary()).checkoutsAwaitingOutcome).toBe(before + 2);
      await app.get(BillingService).reconcileOpenCheckouts();
      expect((await attempts('hal')).map((a) => a.status)).toEqual(['OPEN']);
      // Past the margin: read back from Stripe and recorded.
      await prisma.checkoutAttempt.updateMany({ where: { userId: { in: [ids.hal, ids.ivy] }, status: 'OPEN' }, data: { expiresAt: new Date(Date.now() - 6 * 60_000) } });
      await app.get(BillingService).reconcileOpenCheckouts();
      expect((await attempts('hal')).map((a) => a.status)).toEqual(['COMPLETED']);
      expect((await attempts('ivy')).map((a) => a.status)).toEqual(['EXPIRED']);
      expect((await prisma.billingAccount.findUniqueOrThrow({ where: { userId: ids.hal } })).stripeSubscriptionId).toBe(`sub_S2hal${run}`);
      expect((await summary()).checkoutsAwaitingOutcome).toBe(before);
    });

    it('no subscription: an ordinary same-plan retry still gets its own session back; another account’s refusal never touches it', async () => {
      const a = await buy('abe', 'PREMIUM', 'monthly').expect(200);
      await buy('ace', 'PREMIUM', 'monthly').expect(200);
      await paidElsewhere('ace');
      await buy('ace', 'PREMIUM', 'monthly').expect(409);
      expect(openAtStripe('ace')).toHaveLength(0);
      const created = fake.createCheckout.mock.calls.length;
      const again = await buy('abe', 'PREMIUM', 'monthly').expect(200);
      expect(again.body.url).toBe(a.body.url);
      expect(fake.createCheckout.mock.calls.length).toBe(created);
      expect(openAtStripe('abe')).toHaveLength(1);
      expect((await attempts('abe')).map((x) => x.status)).toEqual(['OPEN']);
    });

    it('Task 28: a session still open at a replaced price is closed, and the same plan gets a new session at the current price', async () => {
      const old = await buy('abe', 'PREMIUM', 'monthly').expect(200);
      const [attempt] = await attempts('abe'); // left open by the test above
      await prisma.checkoutAttempt.update({ where: { id: attempt!.id }, data: { priceId: 'price_s2_old_premium_monthly' } });
      const next = await buy('abe', 'PREMIUM', 'monthly').expect(200);
      expect(next.body.url).not.toBe(old.body.url);
      expect((await attempts('abe')).map((x) => [x.status, x.priceId])).toEqual([['EXPIRED', 'price_s2_old_premium_monthly'], ['OPEN', 'price_s2_premium_monthly']]);
      expect(openAtStripe('abe').map((s) => s.price)).toEqual(['price_s2_premium_monthly']);
    });
  });
});
