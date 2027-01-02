import { Logger } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import argon2 from 'argon2';
import session from 'express-session';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import request from 'supertest';
import { AuthModule } from '../src/auth/auth.module.js';
import { AFTER_DEATH_POLICY_VERSION } from '../src/billing/billing-access.js';
import { BillingModule } from '../src/billing/billing.module.js';
import { StripeGateway } from '../src/billing/stripe-gateway.js';
import { configureApp } from '../src/config/app.setup.js';
import { EmailProvider } from '../src/email/email-provider.js';
import { MediaModule } from '../src/media/media.module.js';
import { MalwareScanner } from '../src/media/scanner/malware-scanner.service.js';
import { MediaStorage } from '../src/media/storage/media-storage.service.js';
import { MemoryVaultModule } from '../src/memory-vault/memory-vault.module.js';
import { MessagesModule } from '../src/messages/messages.module.js';
import { MyStoryModule } from '../src/my-story/my-story.module.js';
import { MyWishesModule } from '../src/my-wishes/my-wishes.module.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RecipientsModule } from '../src/recipients/recipients.module.js';
import { RedisModule } from '../src/redis/redis.module.js';
import { SmsSender } from '../src/sms/sms-sender.js';
import { SmsVerification } from '../src/sms/sms-verification.js';
import { UsersModule } from '../src/users/users.module.js';
import { FakeEmailProvider } from './fake-email.js';
import { FakeMalwareScanner } from './fake-malware-scanner.js';
import { FakeMediaStorage } from './fake-media-storage.js';
import { verifyEmail } from './verify-email.js';

// Task 22: an unpaid Customer has no storage and cannot create, edit or upload, whether plans are on sale or not. Only a
// verified subscription or an active trial changes that; opening, cancelling or failing a Checkout never does, and
// nothing saved is removed. BILLING_REQUIRE_PLAN is left empty throughout, so the fail-closed default itself is tested.
// Real HTTP, PostgreSQL and Stripe signature check; the Stripe API is a fake (nothing reaches Stripe).
const WHSEC = 'whsec_test_fictional_secret_for_unpaid';
const DAY = 86_400_000;
const PREMIUM = 'price_unpaid_premium_month';
const PORTAL_URL = 'https://billing.stripe.example/p/unpaid';

describe('Unpaid customers get no default access (e2e, PostgreSQL, Stripe faked)', () => {
  type Agent = ReturnType<typeof request.agent>;
  type Name = 'fresh' | 'saved' | 'trial';
  const names: Name[] = ['fresh', 'saved', 'trial'];
  const run = Date.now();
  const password = 'StrongPassword123!';
  const email = (n: Name) => `unpaid.${n}.${run}@example.test`;
  const unclaimed = `unpaid.unclaimed.${run}@example.test`; // on the sales list, but nobody has confirmed it
  const api = (p: string) => `/api/v1${p}`;
  const ENV = {
    BILLING_ENABLED: 'true',
    BILLING_REQUIRE_PLAN: '',
    FRONTEND_URL: 'http://localhost:3000',
    BILLING_ENFORCE_FROM: new Date(run - 60_000).toISOString(),
    STRIPE_SECRET_KEY: 'sk_test_fictional_not_a_real_key',
    STRIPE_WEBHOOK_SECRET: WHSEC,
    STRIPE_PRICE_PREMIUM_MONTHLY: PREMIUM,
    STRIPE_PRICE_PREMIUM_ANNUAL: '',
    STRIPE_PRICE_COMPLETE_MONTHLY: '',
    STRIPE_PRICE_COMPLETE_ANNUAL: '',
    STRIPE_PRICE_MONTHLY: '',
    STRIPE_PRICE_ANNUAL: '',
    STORAGE_LIMIT_BYTES: '7000000000', // distinctive: a leaked fallback cannot look like a plan's allowance
  };
  const ids = {} as Record<Name, string>;
  const saved = {} as { recipient: string; memory: string; photo: string };
  let prisma: PrismaService;
  let onSale: NestExpressApplication;
  let salesOff: NestExpressApplication;
  let noStripe: NestExpressApplication;
  let qaOnly: NestExpressApplication;
  let on: Record<Name, Agent>;
  let off: Record<Name, Agent>;

  const sessions = new Map<string, Stripe.Checkout.Session>();
  let subscription: Stripe.Subscription;
  const cus = `cus_unpaid_${run}`;
  const fake = {
    createCustomer: vi.fn(async () => ({ id: cus, livemode: false }) as Stripe.Customer),
    createCheckout: vi.fn(async (input: { idempotencyKey: string; expiresAt: Date }) => {
      const s = { id: `cs_${input.idempotencyKey}`, status: 'open', url: 'https://checkout.stripe.example/c/unpaid', expires_at: Math.floor(input.expiresAt.getTime() / 1000) } as Stripe.Checkout.Session;
      sessions.set(s.id, s);
      return s;
    }),
    retrieveCheckout: vi.fn(async (id: string) => sessions.get(id)!),
    expireCheckout: vi.fn(async (id: string) => Object.assign(sessions.get(id)!, { status: 'expired' })),
    retrievePrice: vi.fn(async (id: string) => ({ id, active: true, livemode: false, type: 'recurring', currency: 'aud', unit_amount: 599, recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } }) as Stripe.Price),
    retrieveSubscription: vi.fn(async () => subscription),
    listSubscriptions: vi.fn(async () => (subscription ? [subscription] : [])),
    createPortal: vi.fn(async (_customer: string, _returnUrl: string) => ({ url: PORTAL_URL }) as Stripe.BillingPortal.Session),
    paidInvoices: vi.fn(async (): Promise<Stripe.Invoice[]> => []),
  };

  const boot = async (overrides: Record<string, string> = {}) => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, RedisModule, AuthModule, BillingModule, UsersModule, MediaModule, RecipientsModule, MessagesModule, MemoryVaultModule, MyStoryModule, MyWishesModule],
    })
      .overrideProvider(ConfigService)
      .useValue(new ConfigService({ ...process.env, ...ENV, ...overrides }))
      .overrideProvider(StripeGateway)
      .useFactory({ factory: (config: ConfigService) => Object.assign(new StripeGateway(config), fake), inject: [ConfigService] })
      .overrideProvider(MediaStorage)
      .useValue(new FakeMediaStorage())
      .overrideProvider(MalwareScanner)
      .useValue(new FakeMalwareScanner())
      .overrideProvider(EmailProvider)
      .useValue(new FakeEmailProvider())
      .overrideProvider(SmsSender)
      .useValue({ name: 'fake', send: () => Promise.resolve() })
      .overrideProvider(SmsVerification)
      .useValue({ name: 'fake', send: vi.fn(), check: vi.fn() })
      .overrideGuard(ThrottlerGuard)
      .useValue({ canActivate: () => true })
      .compile();
    const app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
    configureApp(app, new session.MemoryStore(), new session.MemoryStore());
    return app.init();
  };
  const signIn = async (app: NestExpressApplication) => {
    const agents = {} as Record<Name, Agent>;
    for (const n of names) {
      agents[n] = request.agent(app.getHttpServer());
      await agents[n].post(api('/auth/login')).send({ email: email(n), password }).expect(200);
    }
    return agents;
  };
  const send = (type: string, object: object, app = onSale) => {
    const payload = JSON.stringify({ id: `evt_${randomUUID().replace(/-/g, '')}`, object: 'event', type, livemode: false, created: Math.floor(Date.now() / 1000), data: { object } });
    return request(app.getHttpServer())
      .post(api('/webhooks/stripe'))
      .set('Stripe-Signature', Stripe.webhooks.generateTestHeaderString({ payload, secret: WHSEC }))
      .set('Content-Type', 'application/json')
      .send(payload)
      .expect(200);
  };
  const subscribe = (status: string, type = 'customer.subscription.updated') => {
    subscription = {
      id: `sub_unpaid_${run}`,
      object: 'subscription',
      customer: cus,
      status,
      livemode: false,
      cancel_at_period_end: false,
      items: { data: [{ price: { id: PREMIUM }, quantity: 1, current_period_end: Math.floor((Date.now() + 30 * DAY) / 1000) }] },
    } as unknown as Stripe.Subscription;
    return send(type, { id: subscription.id, customer: cus });
  };
  const storage = async (a: Agent) => (await a.get(api('/users/me/storage')).expect(200)).body;
  const billing = async (a: Agent) => (await a.get(api('/billing')).expect(200)).body;
  const photo = { kind: 'PHOTO', mimeType: 'image/jpeg', sizeBytes: 1, originalFileName: 'x.jpg' };

  /** No allowance, and every content area refuses direct API writes before touching anything. */
  const expectNoAccess = async (a: Agent, state: string) => {
    expect(await billing(a)).toMatchObject({ enforced: true, hasAccess: false, state, productTier: { tier: null, exemption: null } });
    expect(await storage(a)).toMatchObject({ allowanceApplies: false, limitBytes: 0, remainingBytes: 0 });
    const id = randomUUID();
    const writes: ['post' | 'put' | 'patch', string, object][] = [
      ['post', '/recipients', { firstName: 'New' }],
      ['patch', `/recipients/${id}`, { firstName: 'Changed' }],
      ['post', `/recipients/${id}/photo/upload-url`, photo],
      ['post', '/messages', { title: 'New', textContent: 'x' }],
      ['post', `/messages/${id}/media/upload-url`, photo],
      ['post', `/messages/${id}/media/${id}/complete`, {}],
      ['post', '/memory-vault', { title: 'New', category: 'OTHER' }],
      ['post', `/memory-vault/${id}/media/upload-url`, photo],
      ['put', '/my-story/prompts/childhood.home/response', { textContent: 'x' }],
      ['post', '/my-story/prompts/childhood.home/response/media/upload-url', photo],
      ['put', '/my-wishes/prompts/ceremony.style/response', { textContent: 'x' }],
      ['post', '/my-wishes/prompts/ceremony.style/response/media/upload-url', photo],
    ];
    const refused: [string, number][] = [];
    for (const [method, path, body] of writes) refused.push([`${method} ${path}`, (await a[method](api(path)).send(body)).status]);
    expect(refused).toEqual(writes.map(([method, path]) => [`${method} ${path}`, 402]));
  };

  beforeAll(async () => {
    onSale = await boot();
    salesOff = await boot({ BILLING_ENABLED: 'false', BILLING_ENFORCE_FROM: '' });
    noStripe = await boot({ BILLING_ENABLED: 'false', BILLING_ENFORCE_FROM: '', STRIPE_SECRET_KEY: '' });
    qaOnly = await boot({ BILLING_SALES_ALLOWLIST: `${email('trial')},${unclaimed}` });
    prisma = onSale.get(PrismaService);
    // fresh: the real registration and email confirmation. saved: an older account with content. trial: a trial in progress.
    await request(onSale.getHttpServer()).post(api('/auth/register')).send({ email: email('fresh'), password, firstName: 'Fresh', lastName: 'Test' }).expect(202);
    await verifyEmail(email('fresh'));
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    for (const n of ['saved', 'trial'] as const) {
      await prisma.user.create({ data: { email: email(n), passwordHash, firstName: n, lastName: 'Test', role: 'CUSTOMER', emailVerifiedAt: new Date(), ...(n === 'saved' && { createdAt: new Date('2025-01-01') }) } });
    }
    for (const n of names) ids[n] = (await prisma.user.findUniqueOrThrow({ where: { email: email(n) } })).id;
    await prisma.customerTrial.create({ data: { userId: ids.trial, startedAt: new Date(run), endsAt: new Date(run + 7 * DAY) } });
    saved.recipient = (await prisma.recipient.create({ data: { ownerUserId: ids.saved, firstName: 'Kept' } })).id;
    saved.memory = (await prisma.memoryVaultItem.create({ data: { ownerUserId: ids.saved, title: 'Kept memory', category: 'OTHER' } })).id;
    saved.photo = (
      await prisma.memoryVaultMediaAsset.create({
        data: { ownerUserId: ids.saved, memoryVaultItemId: saved.memory, kind: 'PHOTO', status: 'READY', storageKey: `test/unpaid/${run}.jpg`, providerFileId: `fake_${run}`, originalFileName: 'kept.jpg', mimeType: 'image/jpeg', sizeBytes: 1200, uploadedAt: new Date() },
      })
    ).id;
    on = await signIn(onSale);
    off = await signIn(salesOff);
  });

  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { email: { in: names.map(email) } } });
    await onSale?.close();
    await salesOff?.close();
    await noStripe?.close();
    await qaOnly?.close();
  });

  it('a new account has nothing until it pays: opening, cancelling and failing a Checkout all leave it at zero', async () => {
    await expectNoAccess(on.fresh, 'trial_available');
    await on.fresh.post(api('/billing/checkout')).send({ tier: 'PREMIUM', interval: 'monthly', afterDeathPolicyVersion: AFTER_DEATH_POLICY_VERSION }).expect(200);
    await expectNoAccess(on.fresh, 'trial_available'); // open, then the customer presses back: Stripe tells us nothing
    const [open] = [...sessions.values()];
    open!.status = 'expired';
    await send('checkout.session.expired', { id: open!.id, customer: cus });
    await expectNoAccess(on.fresh, 'trial_available');
    await subscribe('incomplete', 'customer.subscription.created'); // first payment pending or declined
    await expectNoAccess(on.fresh, 'payment_pending');
    await subscribe('incomplete_expired');
    await expectNoAccess(on.fresh, 'access_ended');
    expect(await prisma.customerTrial.count({ where: { userId: ids.fresh } })).toBe(0); // no trial started on its own
    expect(await prisma.recipient.count({ where: { ownerUserId: ids.fresh } })).toBe(0);
  });

  it('a verified paid subscription gets exactly its plan, and keeps it when sales are switched off', async () => {
    await subscribe('active');
    for (const a of [on.fresh, off.fresh]) {
      expect(await billing(a)).toMatchObject({ state: 'paid_active', hasAccess: true, productTier: { tier: 'PREMIUM' } });
      expect(await storage(a)).toMatchObject({ allowanceApplies: true, limitBytes: 2_000_000_000 });
      await a.post(api('/recipients')).send({ firstName: 'Allowed' }).expect(201);
    }
  });

  it('sales off: a subscriber still manages their own subscription in the portal, and nobody else’s', async () => {
    const portal = api('/billing/portal');
    fake.createPortal.mockClear();
    expect(await billing(off.fresh)).toMatchObject({ enabled: false, canManageSubscription: true, checkoutOptions: [] });
    // Anything the client sends is ignored: the stored customer, the fixed return URL.
    const opened = await off.fresh.post(portal).send({ customer: 'cus_someone_else', configuration: 'bpc_x', return_url: 'https://evil.example' }).expect(200);
    expect(opened.body).toEqual({ url: PORTAL_URL });
    expect(opened.headers['cache-control']).toBe('no-store');
    expect(fake.createPortal.mock.calls).toEqual([[cus, 'http://localhost:3000/settings/plan']]);
    // Signed out, or signed in without a subscription (even naming the subscriber's customer): Stripe is never asked.
    await request(salesOff.getHttpServer()).post(portal).expect(401);
    expect(await billing(off.saved)).toMatchObject({ canManageSubscription: false });
    await off.saved.post(portal).send({ customer: cus }).expect(404);
    expect(fake.createPortal).toHaveBeenCalledTimes(1);
    // A suspended or deceased owner's open session is refused before anything reaches Stripe.
    for (const status of ['SUSPENDED', 'PASSED'] as const) {
      const other = (await signIn(salesOff)).fresh;
      await prisma.user.update({ where: { id: ids.fresh }, data: { status } });
      await other.post(portal).expect(401);
      await prisma.user.update({ where: { id: ids.fresh }, data: { status: 'ACTIVE' } });
    }
    expect(fake.createPortal).toHaveBeenCalledTimes(1);
    off = await signIn(salesOff);
    // Managing is not buying: a subscriber gets no Checkout or trial either.
    await off.fresh.post(api('/billing/checkout')).send({ tier: 'PREMIUM', interval: 'monthly', afterDeathPolicyVersion: AFTER_DEATH_POLICY_VERSION }).expect(503);
    await off.fresh.post(api('/billing/trial')).expect(404);
  });

  it('the portal fails safely: Stripe error, a record from the other Stripe mode, Stripe not configured', async () => {
    const refused = async (a: Agent, button: boolean) => {
      expect((await billing(a)).canManageSubscription).toBe(button);
      const res = await a.post(api('/billing/portal')).expect(503);
      expect(res.body.message).toMatch(/^Billing management isn’t available right now\. Your subscription hasn’t changed\./);
      expect(JSON.stringify(res.body)).not.toMatch(/cus_|sub_|stripe\.example/);
    };
    fake.createPortal.mockRejectedValueOnce(Object.assign(new Error(`No such customer: '${cus}'`), { type: 'StripePermissionError', statusCode: 403 }));
    const logged = vi.spyOn(Logger.prototype, 'error');
    await refused(off.fresh, true);
    const lines = logged.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('billing_portal_'));
    logged.mockRestore();
    // Enough to tell a permission fault from an outage; never Stripe's text.
    expect(lines).toEqual([`billing_portal_failed user ${ids.fresh} type StripePermissionError status 403 code none`]);
    fake.createPortal.mockClear();
    await prisma.billingAccount.update({ where: { userId: ids.fresh }, data: { livemode: true } });
    await refused(off.fresh, false);
    await prisma.billingAccount.update({ where: { userId: ids.fresh }, data: { livemode: false } });
    await refused((await signIn(noStripe)).fresh, false);
    expect(fake.createPortal).not.toHaveBeenCalled();
  });

  it('an older unpaid account keeps everything it saved, readable and deletable, but cannot write; sales on or off', async () => {
    for (const a of [on.saved, off.saved]) {
      await expectNoAccess(a, 'trial_available');
      expect((await storage(a)).usedBytes).toBe(1200);
      expect((await a.get(api(`/recipients/${saved.recipient}`)).expect(200)).body.firstName).toBe('Kept');
      await a.get(api(`/memory-vault/${saved.memory}/media/${saved.photo}/access-url`)).expect(200);
    }
    expect(await prisma.memoryVaultMediaAsset.count({ where: { id: saved.photo, deletedAt: null, status: 'READY' } })).toBe(1);
    await off.saved.delete(api(`/recipients/${saved.recipient}`)).expect(204);
  });

  it('sales off: nobody can start a trial or a Checkout, and Stripe is not called', async () => {
    const calls = fake.createCheckout.mock.calls.length + fake.createCustomer.mock.calls.length;
    expect(await billing(off.saved)).toMatchObject({ enabled: false, trialEligible: false, checkoutOptions: [] });
    await off.saved.post(api('/billing/trial')).expect(404);
    await off.saved.post(api('/billing/checkout')).send({ tier: 'PREMIUM', interval: 'monthly', afterDeathPolicyVersion: AFTER_DEATH_POLICY_VERSION }).expect(503);
    expect(fake.createCheckout.mock.calls.length + fake.createCustomer.mock.calls.length).toBe(calls);
    expect(await prisma.customerTrial.count({ where: { userId: ids.saved } })).toBe(0);
  });

  it('an authorised trial keeps its 100 MB and write access until it ends, then has none', async () => {
    for (const a of [on.trial, off.trial]) {
      expect(await billing(a)).toMatchObject({ state: 'trial_active', hasAccess: true });
      expect(await storage(a)).toMatchObject({ allowanceApplies: true, limitBytes: 100_000_000 });
    }
    await off.trial.post(api('/recipients')).send({ firstName: 'Within the trial' }).expect(201);
    await prisma.customerTrial.update({ where: { userId: ids.trial }, data: { endsAt: new Date(Date.now() - 1000) } });
    await expectNoAccess(on.trial, 'trial_expired'); // same signed-in sessions: nothing about access is cached
    await expectNoAccess(off.trial, 'trial_expired');
  });

  describe('BILLING_SALES_ALLOWLIST: sales open for named accounts only', () => {
    const body = { tier: 'PREMIUM', interval: 'monthly', afterDeathPolicyVersion: AFTER_DEATH_POLICY_VERSION };
    let qa: Record<Name, Agent>;
    beforeAll(async () => {
      qa = await signIn(qaOnly);
    });
    const stripeCalls = () => fake.createCheckout.mock.calls.length + fake.createCustomer.mock.calls.length;

    it('a signed-in customer who is not listed is refused by the server, whatever address the request claims', async () => {
      const calls = stripeCalls();
      const listed = email('trial');
      expect(await billing(qa.saved)).toMatchObject({ enabled: false, trialEligible: false, checkoutOptions: [], plans: [] });
      await qa.saved.post(api('/billing/checkout')).send(body).expect(503);
      await qa.saved.post(api('/billing/trial')).expect(404);
      // The account comes from the session only.
      await qa.saved.post(api(`/billing/checkout?email=${listed}`)).set('X-User-Email', listed).send(body).expect(503);
      await qa.saved.post(api(`/billing/trial?email=${listed}`)).set('X-User-Email', listed).send({ email: listed, userId: ids.trial }).expect(404);
      for (const extra of [{ email: listed }, { userId: ids.trial }]) await qa.saved.post(api('/billing/checkout')).send({ ...body, ...extra }).expect(400);
      // Asking to change to a listed address is not enough: it counts only once that inbox has confirmed it.
      await qa.saved.post(api('/auth/change-email')).send({ newEmail: unclaimed, currentPassword: password }).expect(202);
      expect(await prisma.authToken.count({ where: { userId: ids.saved, newEmail: unclaimed } })).toBe(1);
      await qa.saved.post(api('/billing/checkout')).send(body).expect(503);
      await qa.saved.post(api('/billing/trial')).expect(404);
      expect(stripeCalls()).toBe(calls);
      expect(await prisma.customerTrial.count({ where: { userId: ids.saved } })).toBe(0);
      expect(await prisma.checkoutAttempt.count({ where: { userId: ids.saved } })).toBe(0);
    });

    it('the listed account can buy', async () => {
      fake.createCustomer.mockResolvedValueOnce({ id: `${cus}_qa`, livemode: false } as Stripe.Customer);
      fake.listSubscriptions.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      expect(await billing(qa.trial)).toMatchObject({ enabled: true, checkoutOptions: [{ tier: 'PREMIUM', interval: 'monthly' }] });
      await qa.trial.post(api('/billing/checkout')).send(body).expect(200);
    });

    it('webhooks, paid access and the portal of an unlisted subscriber do not depend on the list', async () => {
      await subscribe('active');
      subscription = { ...subscription, cancel_at_period_end: true } as Stripe.Subscription;
      const before = await prisma.stripeEvent.count();
      await send('customer.subscription.updated', { id: subscription.id, customer: cus }, qaOnly);
      expect(await prisma.stripeEvent.count()).toBe(before + 1);
      expect(await billing(qa.fresh)).toMatchObject({ enabled: false, state: 'cancellation_scheduled', hasAccess: true, canManageSubscription: true, productTier: { tier: 'PREMIUM' } });
      await qa.fresh.post(api('/recipients')).send({ firstName: 'Still allowed' }).expect(201);
      await qa.fresh.post(api('/billing/portal')).expect(200);
    });
  });
});
