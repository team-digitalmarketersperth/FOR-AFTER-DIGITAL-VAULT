import { ConfigModule, ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import session from 'express-session';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import request from 'supertest';
import { AdminModule } from '../src/admin/admin.module.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { BillingModule } from '../src/billing/billing.module.js';
import { BillingService } from '../src/billing/billing.service.js';
import { StripeGateway } from '../src/billing/stripe-gateway.js';
import { configureApp } from '../src/config/app.setup.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RedisModule } from '../src/redis/redis.module.js';

// Durable reconciliation: a webhook that never arrives (Stripe gave up, or never sent it) is corrected from Stripe's
// current state by BillingService.reconcileAccounts. Real PostgreSQL, two API processes, real webhook signatures; the
// Stripe API is a fake (nothing reaches Stripe, nothing is charged). Synthetic customers only. Exclusive suite: a
// reconciliation run scans every billing account in the database.
const WHSEC = 'whsec_test_fictional_secret_for_reconcile';
const DAY = 86_400_000;
const HOUR = 3_600_000;

describe('Stripe reconciliation (e2e, PostgreSQL, Stripe mocked)', () => {
  let app: NestExpressApplication;
  let other: NestExpressApplication;
  let prisma: PrismaService;
  const run = Date.now();
  const subs = new Map<string, Stripe.Subscription>();
  // Paid coverage per subscription (default: its own period, a paid renewal).
  const paidUntil = new Map<string, Date>();
  let outage = false;
  const down = () => {
    if (outage) throw new Error('Stripe unavailable (fake)');
  };
  const fake = {
    retrieveSubscription: vi.fn(async (id: string) => {
      down();
      const s = subs.get(id);
      if (!s) throw new Error('No such subscription (fake)');
      return s;
    }),
    paidInvoices: vi.fn(async (id: string): Promise<Stripe.Invoice[]> => {
      down();
      const end = paidUntil.get(id)?.getTime() ?? Math.max(...(subs.get(id)?.items?.data ?? []).map((i) => (i.current_period_end ?? 0) * 1000));
      return [{ status: 'paid', lines: { data: [{ parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } }, period: { end: Math.floor(end / 1000) } }] } } as unknown as Stripe.Invoice];
    }),
    listSubscriptions: vi.fn(async (customer: string) => {
      down();
      return [...subs.values()].filter((s) => s.customer === customer).reverse();
    }),
  };
  const fakeSub = (id: string, customer: string, status: string, periodEnd: Date, reason: string | null = null) =>
    subs.set(id, {
      id,
      object: 'subscription',
      customer,
      status,
      livemode: false,
      cancel_at_period_end: false,
      cancellation_details: { reason },
      created: Math.floor(run / 1000),
      items: { data: [{ price: { id: 'price_monthly_test' }, current_period_end: Math.floor(periodEnd.getTime() / 1000) }] },
    } as unknown as Stripe.Subscription);

  const apiProcess = async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, RedisModule, AuthModule, BillingModule, AdminModule],
    })
      .overrideProvider(StripeGateway)
      .useFactory({ factory: (config: ConfigService) => Object.assign(new StripeGateway(config), fake), inject: [ConfigService] })
      .compile();
    const instance = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
    configureApp(instance, new session.MemoryStore(), new session.MemoryStore());
    return instance.init();
  };
  const send = (event: object, via = app) => {
    const payload = JSON.stringify(event);
    const header = Stripe.webhooks.generateTestHeaderString({ payload, secret: WHSEC });
    return request(via.getHttpServer()).post('/api/v1/webhooks/stripe').set('Stripe-Signature', header).set('Content-Type', 'application/json').send(payload);
  };
  const event = (type: string, object: object) => ({
    id: `evt_${randomUUID().replace(/-/g, '')}`,
    object: 'event',
    type,
    livemode: false,
    created: Math.floor(Date.now() / 1000),
    data: { object },
  });

  let n = 0;
  const mine: string[] = [];
  const account = async (subscriptionId: string | null = null) => {
    n += 1;
    const { id } = await prisma.user.create({
      data: { email: `reconcile.fx.${run}.${n}@example.test`, passwordHash: 'x', role: 'CUSTOMER', emailVerifiedAt: new Date() },
      select: { id: true },
    });
    const customer = `cus_rec${n}${run}`;
    const row = await prisma.billingAccount.create({ data: { userId: id, stripeCustomerId: customer, livemode: false, stripeSubscriptionId: subscriptionId } });
    mine.push(row.id);
    return { id, customer, accountId: row.id };
  };
  const stored = (userId: string) => prisma.billingAccount.findUniqueOrThrow({ where: { userId } });
  const state = async (userId: string) => (await app.get(BillingService).status(userId)).state;
  const audits = (userId: string) => prisma.auditLog.count({ where: { eventType: 'SUBSCRIPTION_SYNCED', subjectId: userId } });
  // A clock for the reconciler only (claims, leases, backoff); access is computed at the real time.
  let clock = Date.now();
  const tick = (ms = 7 * HOUR) => new Date((clock += ms));
  const reconcile = (at = tick(), via = app) => via.get(BillingService).reconcileAccounts(at);

  beforeAll(async () => {
    Object.assign(process.env, {
      BILLING_ENABLED: 'true',
      BILLING_ENFORCE_FROM: new Date(run - 60_000).toISOString(),
      STRIPE_SECRET_KEY: 'sk_test_fictional_not_a_real_key',
      STRIPE_WEBHOOK_SECRET: WHSEC,
      STRIPE_PRICE_MONTHLY: 'price_monthly_test',
      STRIPE_PRICE_ANNUAL: 'price_annual_test',
      STRIPE_PRICE_PREMIUM_MONTHLY: '',
      STRIPE_PRICE_PREMIUM_ANNUAL: '',
    });
    app = await apiProcess();
    other = await apiProcess();
    prisma = app.get(PrismaService);
    // Accounts left by other suites are not this suite's: reconciled far ahead, so every run here claims only its own.
    await prisma.billingAccount.updateMany({ data: { reconciledAt: new Date(run + 3650 * DAY) } });
  });

  afterAll(async () => {
    for (const k of ['BILLING_ENABLED', 'BILLING_ENFORCE_FROM', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PRICE_MONTHLY', 'STRIPE_PRICE_ANNUAL', 'STRIPE_PRICE_PREMIUM_MONTHLY', 'STRIPE_PRICE_PREMIUM_ANNUAL'])
      delete process.env[k];
    await prisma?.user.deleteMany({ where: { email: { startsWith: `reconcile.fx.${run}.` } } });
    await prisma?.billingAccount.updateMany({ where: { reconciledAt: { gt: new Date(run + 3000 * DAY) } }, data: { reconciledAt: null } });
    await other?.close();
    await app?.close();
  });

  beforeEach(() => {
    outage = false;
    vi.clearAllMocks();
  });

  it('a missed cancellation: stale "active" over-grants until reconciliation ends access; a second run changes and audits nothing', async () => {
    const sub = `sub_cancel${run}`;
    const { id, customer } = await account();
    fakeSub(sub, customer, 'active', new Date(Date.now() + 20 * DAY));
    await send(event('customer.subscription.updated', { id: sub, customer })).expect(200);
    expect(await state(id)).toBe('paid_active');

    // Cancelled at once in the Dashboard; customer.subscription.deleted never arrives.
    fakeSub(sub, customer, 'canceled', new Date(Date.now() + 20 * DAY), 'cancellation_requested');
    expect(await state(id)).toBe('paid_active'); // the stale state grants access
    const before = await audits(id);
    await reconcile();
    expect(await stored(id)).toMatchObject({ subscriptionStatus: 'canceled', reconcileFailures: 0, reconcileFailingSince: null });
    expect(await state(id)).toBe('access_ended');
    expect(await audits(id)).toBe(before + 1);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { eventType: 'SUBSCRIPTION_SYNCED', subjectId: id }, orderBy: { createdAt: 'desc' } });
    expect(audit.metadata).toMatchObject({ stripeEvent: 'reconciliation', previousStatus: 'active', newStatus: 'canceled' });

    await reconcile();
    expect(await audits(id)).toBe(before + 1); // nothing missed: no write, no audit row
    expect((await stored(id)).reconciledAt?.getTime()).toBe(clock);
  });

  it('a missed failed renewal gains the approved grace from paid coverage; a missed recovery restores paid access, no grace left', async () => {
    const sub = `sub_renew${run}`;
    const { id, customer } = await account();
    const paidEnd = new Date(Date.now() - 2 * DAY);
    fakeSub(sub, customer, 'active', paidEnd);
    await send(event('customer.subscription.updated', { id: sub, customer })).expect(200);
    expect(await state(id)).toBe('access_ended'); // the period passed with no renewal recorded: no access, no grace

    // The renewal failed and Stripe keeps retrying; no event reached the app. Coverage still ends at paidEnd.
    fakeSub(sub, customer, 'past_due', new Date(paidEnd.getTime() + 30 * DAY));
    paidUntil.set(sub, paidEnd);
    await reconcile();
    const grace = await stored(id);
    expect(grace).toMatchObject({ subscriptionStatus: 'past_due' });
    expect(grace.currentPeriodEnd?.getTime()).toBe(Math.floor(paidEnd.getTime() / 1000) * 1000);
    expect(grace.graceEndsAt?.getTime()).toBe(Math.floor(paidEnd.getTime() / 1000) * 1000 + 7 * DAY);
    expect(await state(id)).toBe('payment_issue');

    // Another failed retry: grace is recomputed from the same coverage, never extended.
    await reconcile();
    expect((await stored(id)).graceEndsAt?.getTime()).toBe(grace.graceEndsAt?.getTime());

    // A later retry succeeds; invoice.paid never arrives. Paid coverage now reaches the new period end.
    const renewed = new Date(paidEnd.getTime() + 30 * DAY);
    fakeSub(sub, customer, 'active', renewed);
    paidUntil.delete(sub);
    await reconcile();
    expect(await stored(id)).toMatchObject({ subscriptionStatus: 'active', graceEndsAt: null });
    expect(await state(id)).toBe('paid_active');
  });

  it('a missed Checkout: an account with no stored subscription gets the one Stripe holds', async () => {
    const { id, customer } = await account(null);
    fakeSub(`sub_checkout${run}`, customer, 'active', new Date(Date.now() + 30 * DAY));
    expect(await state(id)).toBe('trial_available');
    await reconcile();
    expect(await stored(id)).toMatchObject({ stripeSubscriptionId: `sub_checkout${run}`, subscriptionStatus: 'active' });
    expect(await state(id)).toBe('paid_active');
  });

  it('a Stripe outage changes nothing stored, backs off, is shown to admins, and clears on the next successful read', async () => {
    const sub = `sub_outage${run}`;
    const { id, customer } = await account();
    const end = new Date(Date.now() + 10 * DAY);
    fakeSub(sub, customer, 'active', end);
    await send(event('customer.subscription.updated', { id: sub, customer })).expect(200);
    const kept = await stored(id);

    // Meanwhile Stripe says canceled; it cannot be read. Neither coverage granted nor confirmed coverage removed.
    fakeSub(sub, customer, 'canceled', end, 'cancellation_requested');
    outage = true;
    const at = tick();
    await reconcile(at);
    const failed = await stored(id);
    expect(failed).toMatchObject({ subscriptionStatus: 'active', syncedAt: kept.syncedAt, reconcileFailures: 1, reconciledAt: kept.reconciledAt });
    expect(failed.currentPeriodEnd?.getTime()).toBe(kept.currentPeriodEnd?.getTime());
    expect(failed.reconcileFailingSince?.getTime()).toBe(at.getTime());
    expect(failed.reconcileClaimedUntil?.getTime()).toBe(at.getTime() + 60_000); // 1 minute, then 2, 4 … 60
    expect(await state(id)).toBe('paid_active');
    // Inside the backoff it is not claimed again (no extra Stripe reads).
    fake.retrieveSubscription.mockClear();
    expect(await reconcile(new Date(at.getTime() + 30_000))).toBe(0);
    expect(fake.retrieveSubscription).not.toHaveBeenCalled();
    // Second failure: doubled backoff, still failing since the first one.
    await reconcile(new Date(at.getTime() + 61_000));
    expect(await stored(id)).toMatchObject({ reconcileFailures: 2, reconcileFailingSince: failed.reconcileFailingSince });
    expect((await stored(id)).reconcileClaimedUntil?.getTime()).toBe(at.getTime() + 61_000 + 120_000);

    // Shown to authorised operators: the admin billing list, alert=sync_failing (SUPER_ADMIN route; service call here).
    const listed = await app.get(BillingService).adminList({ alert: 'sync_failing', accountId: id, page: 1, limit: 20 } as never);
    expect(listed.items.map((i: { accountId: string; syncFailingSince: string | null }) => [i.accountId, i.syncFailingSince])).toEqual([[id, at.toISOString()]]);

    // Stripe back: corrected, failure cleared.
    outage = false;
    await reconcile(new Date(at.getTime() + 4 * 60_000));
    expect(await stored(id)).toMatchObject({ subscriptionStatus: 'canceled', reconcileFailures: 0, reconcileFailingSince: null, reconcileClaimedUntil: null });
    expect(await state(id)).toBe('access_ended');
    expect((await app.get(BillingService).adminList({ alert: 'sync_failing', accountId: id, page: 1, limit: 20 } as never)).items).toEqual([]);
  });

  it('a process that died mid-run: its claimed account returns when the lease lapses, and is then reconciled', async () => {
    const { id, customer, accountId } = await account(null);
    fakeSub(`sub_lease${run}`, customer, 'active', new Date(Date.now() + 30 * DAY));
    const at = tick();
    // Claimed (lease 10 minutes) by a process that then died before reading Stripe.
    await prisma.billingAccount.update({ where: { id: accountId }, data: { reconcileClaimedUntil: new Date(at.getTime() + 10 * 60_000) } });
    await reconcile(at); // other accounts are due too; this one is not claimed
    expect(await stored(id)).toMatchObject({ stripeSubscriptionId: null, reconciledAt: null });
    await reconcile(new Date(at.getTime() + 11 * 60_000));
    expect(await stored(id)).toMatchObject({ stripeSubscriptionId: `sub_lease${run}`, reconcileClaimedUntil: null });
  });

  it('two API processes reconciling at once read each account from Stripe exactly once', async () => {
    const customers: string[] = [];
    for (let i = 0; i < 4; i++) {
      const { customer } = await account(null);
      customers.push(customer);
    }
    fake.listSubscriptions.mockClear();
    const at = tick();
    const [a, b] = await Promise.all([reconcile(at, app), reconcile(at, other)]);
    // Every account of this suite is due (7 hours on), so both runs together claim all of them, each once.
    expect(a + b).toBe(mine.length);
    const reads = fake.listSubscriptions.mock.calls.map(([c]) => c).filter((c) => customers.includes(c));
    expect(reads.sort()).toEqual([...customers].sort());
  });

  it('a webhook and a reconciliation at the same time, plus a duplicate delivery to the other process: one state, one event', async () => {
    const sub = `sub_race${run}`;
    const { id, customer } = await account();
    fakeSub(sub, customer, 'active', new Date(Date.now() + 30 * DAY));
    await send(event('customer.subscription.updated', { id: sub, customer })).expect(200);

    fakeSub(sub, customer, 'past_due', new Date(Date.now() + 30 * DAY));
    const paid = new Date(Math.floor((Date.now() - DAY) / 1000) * 1000);
    paidUntil.set(sub, paid);
    const e = event('invoice.payment_failed', { id: `in_race${run}`, customer, subscription: sub });
    const [r1, , r2] = await Promise.all([send(e, app), reconcile(tick(), other), send(e, other)]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(await prisma.stripeEvent.count({ where: { id: e.id } })).toBe(1);
    const final = await stored(id);
    expect(final).toMatchObject({ subscriptionStatus: 'past_due' });
    expect(final.graceEndsAt?.getTime()).toBe(paid.getTime() + 7 * DAY);
    expect(await state(id)).toBe('payment_issue');
    await send(e).expect(200, { received: true, duplicate: true });
  });
});
