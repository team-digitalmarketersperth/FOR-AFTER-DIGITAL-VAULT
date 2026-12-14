import { ConfigModule } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import session from 'express-session';
import { parse } from 'dotenv';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import Stripe from 'stripe';
import request from 'supertest';
import { AuthModule } from '../src/auth/auth.module.js';
import { BillingModule } from '../src/billing/billing.module.js';
import { RENEWAL_GRACE_MS } from '../src/billing/billing.service.js';
import { StripeGateway } from '../src/billing/stripe-gateway.js';
import { configureApp } from '../src/config/app.setup.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RecipientsModule } from '../src/recipients/recipients.module.js';
import { RedisModule } from '../src/redis/redis.module.js';
import { verifyEmail } from './verify-email.js';

/**
 * S2-002 integration against the REAL Stripe sandbox (opt-in: STRIPE_SANDBOX_INTEGRATION=1, sandbox key in .env,
 * Stripe CLI on PATH; run through scripts/phase24/isolated-env.mjs so only the isolated DB and Redis are used).
 * Stripe test clocks drive real renewals, failures, retries and dunning cancellation. Stripe itself delivers every
 * event to this in-process app through `stripe listen` (real Stripe signatures, Stripe's own order and concurrency).
 * Replays are used only where a test needs them: duplicates, late/out-of-order events and a missing subscription,
 * signed with the same listener secret. The app's Date is moved to the clock's time only around access checks (a
 * real signature is timestamped in real time). Synthetic customers only; the clock is deleted at the end, which
 * deletes its customers and subscriptions. Never runs in ordinary e2e runs. This is not deployed-demo evidence.
 */
const RUN = process.env.STRIPE_SANDBOX_INTEGRATION === '1';
const SANDBOX = 'acct_1UQk4nKIvQF9DeZB';
const PREMIUM_MONTHLY = 'price_1UmTlHKIvQF9DeZB6DNMe5Zg';
const DAY = 86_400;

describe.skipIf(!RUN)('S2-002 renewal grace against real Stripe test clocks and real webhook delivery (isolated app)', () => {
  const key = RUN ? parse(readFileSync('.env')).STRIPE_SECRET_KEY : '';
  const stripe = RUN ? new Stripe(key) : (undefined as unknown as Stripe); // skipped: no client (an empty key throws)
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let listener: ChildProcess | undefined;
  let listenLog = '';
  let whsec = '';
  let clockId = '';
  const run = Date.now();
  const password = 'StrongPassword123!';
  const api = (p: string) => `/api/v1${p}`;

  const advance = async (to: number) => {
    await stripe.testHelpers.testClocks.advance(clockId, { frozen_time: to });
    for (;;) {
      const c = await stripe.testHelpers.testClocks.retrieve(clockId);
      if (c.status === 'ready') return;
      if (c.status === 'internal_failure') throw new Error('test clock failed');
      await new Promise((r) => setTimeout(r, 2000));
    }
  };
  /** Runs fn with the app's Date at the clock time `s`, then back to real time (deliveries need real timestamps). */
  const at = async <T>(s: number, fn: () => Promise<T>) => {
    vi.setSystemTime(new Date(s * 1000));
    try {
      return await fn();
    } finally {
      vi.setSystemTime(vi.getRealSystemTime());
    }
  };
  /** Every real event Stripe recorded for this customer, oldest first. */
  const eventsFor = async (customer: string) => {
    const all: Stripe.Event[] = [];
    for await (const e of stripe.events.list({ limit: 100, created: { gte: Math.floor(run / 1000) - 60 } })) {
      if ((e.data.object as { customer?: unknown }).customer === customer) all.push(e);
    }
    return all.sort((a, b) => a.created - b.created);
  };
  /** The app's answers to Stripe's deliveries, from the listener's log (`<--  [503] POST … [evt_…]`). */
  const answered = (id: string) => [...listenLog.matchAll(new RegExp(`\\[(\\d{3})\\] POST [^\\n]*\\[${id}\\]`, 'g'))].map((m) => Number(m[1]));
  /** Deliveries the app answered non-2xx and that this run re-sent, as Stripe's automatic retries would. */
  const retried: string[] = [];
  /**
   * Waits until Stripe has delivered (and the app recorded) every event it holds for these customers. `stripe listen`
   * never retries; an event the app answered non-2xx is re-sent once here (Stripe retries for up to 3 days), and that
   * retry must then succeed. An event never delivered at all fails the test.
   */
  const settle = async (...customers: string[]) => {
    const deadline = Date.now() + 180_000;
    for (;;) {
      const events = (await Promise.all(customers.map(eventsFor))).flat();
      const seen = new Set((await prisma.stripeEvent.findMany({ where: { id: { in: events.map((e) => e.id) } }, select: { id: true } })).map((r) => r.id));
      const missing = events.filter((e) => !seen.has(e.id));
      if (!missing.length) return events;
      for (const e of missing) {
        const codes = answered(e.id);
        if (codes.length && codes.every((c) => c >= 300) && !retried.includes(e.id)) {
          retried.push(e.id);
          process.stderr.write(`[stripe-sandbox] ${e.type} ${e.id} answered ${codes.join(',')}; re-sent as Stripe's retry would\n`);
          await replay(e).expect(200);
        }
      }
      if (Date.now() > deadline) {
        throw new Error(`not recorded: ${missing.map((e) => `${e.type}:${e.id} answered [${answered(e.id).join(',') || 'never delivered'}]`).join(', ')}`);
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
  };
  /** A replay (duplicate, late or synthetic event), signed with the listener's secret at real time. */
  const replay = (event: object) => {
    const payload = JSON.stringify(event);
    const header = Stripe.webhooks.generateTestHeaderString({ payload, secret: whsec });
    return request(app.getHttpServer()).post(api('/webhooks/stripe')).set('Stripe-Signature', header).set('Content-Type', 'application/json').send(payload);
  };
  const account = (userId: string) => prisma.billingAccount.findUniqueOrThrow({ where: { userId } });
  /** The protected API: a gated write (then removed) and a read. */
  const access = async (email: string) => {
    const agent = request.agent(app.getHttpServer());
    await agent.post(api('/auth/login')).send({ email, password }).expect(200);
    const state = (await agent.get(api('/billing')).expect(200)).body.state as string;
    const w = await agent.post(api('/recipients')).send({ firstName: 'Fictional', lastName: 'Person' });
    if (w.status === 201) await agent.delete(api(`/recipients/${w.body.id}`)).expect(204);
    await agent.get(api('/recipients')).expect(200);
    return { state, write: w.status };
  };

  const users = {} as Record<'rec' | 'exh', { email: string; id: string; customer: string; sub: string }>;

  beforeAll(async () => {
    expect((await stripe.accounts.retrieveCurrent()).id).toBe(SANDBOX);
    expect(process.env.DATABASE_URL).toMatch(/_p24|_test/); // isolated DB only, never the dev or demo database
    whsec = execFileSync('stripe', ['listen', '--print-secret', '--api-key', key], { encoding: 'utf8' }).trim();
    expect(whsec).toMatch(/^whsec_/);
    Object.assign(process.env, {
      BILLING_ENABLED: 'true',
      BILLING_ENFORCE_FROM: new Date(run - 60_000).toISOString(),
      STRIPE_SECRET_KEY: key,
      STRIPE_WEBHOOK_SECRET: whsec,
      STRIPE_PRICE_PREMIUM_MONTHLY: PREMIUM_MONTHLY,
      STRIPE_PRICE_PREMIUM_ANNUAL: '',
      STRIPE_PRICE_COMPLETE_MONTHLY: '',
      STRIPE_PRICE_COMPLETE_ANNUAL: '',
      STRIPE_PRICE_MONTHLY: '',
      STRIPE_PRICE_ANNUAL: '',
      THROTTLE_KEY_PREFIX: `for_after:test_stripe_sandbox:${run}:`,
    });
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, RedisModule, AuthModule, BillingModule, RecipientsModule],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
    configureApp(app, new session.MemoryStore(), new session.MemoryStore());
    await app.listen(0, '127.0.0.1');
    prisma = app.get(PrismaService);
    const { port } = app.getHttpServer().address() as AddressInfo;
    listener = spawn('stripe', ['listen', '--api-key', key, '--all-snapshot', '--forward-to', `http://127.0.0.1:${port}${api('/webhooks/stripe')}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    listener.stdout!.on('data', (d: Buffer) => (listenLog += d.toString()));
    await new Promise<void>((resolve, reject) => {
      listener!.stderr!.on('data', (d: Buffer) => {
        listenLog += d.toString();
        if (listenLog.includes('Ready!')) resolve();
      });
      listener!.once('exit', (code) => reject(new Error(`stripe listen exited ${code}`)));
    });

    const t0 = Math.floor(Date.now() / 1000);
    clockId = (await stripe.testHelpers.testClocks.create({ frozen_time: t0, name: `for-after-s2-002-${run}` })).id;
    for (const n of ['rec', 'exh'] as const) {
      const email = `stripe.sandbox.${n}.${run}@example.test`;
      await request(app.getHttpServer()).post(api('/auth/register')).send({ email, password, firstName: n, lastName: 'Fictional' }).expect(202);
      await verifyEmail(email);
      const id = (await prisma.user.findUniqueOrThrow({ where: { email } })).id;
      // A customer can join a clock only at creation (or a new clock for an existing one, never backdated), so the
      // clock's customer stands in for the one ensureCustomer would create; the app links it exactly as it would.
      const customer = (await stripe.customers.create({ test_clock: clockId, metadata: { forAfterUserId: id, purpose: 's2-002-sandbox-integration' } })).id;
      await prisma.billingAccount.create({ data: { userId: id, stripeCustomerId: customer, livemode: false } });
      const pm = await stripe.paymentMethods.attach('pm_card_visa', { customer });
      await stripe.customers.update(customer, { invoice_settings: { default_payment_method: pm.id } });
      const sub = (await stripe.subscriptions.create({ customer, items: [{ price: PREMIUM_MONTHLY }], metadata: { purpose: 's2-002-sandbox-integration' } })).id;
      users[n] = { email, id, customer, sub };
    }
  }, 180_000);

  afterAll(async () => {
    vi.useRealTimers();
    for (const u of Object.values(users)) {
      const s = await stripe.subscriptions.retrieve(u.sub).catch(() => null);
      if (s && !['canceled', 'incomplete_expired'].includes(s.status)) await stripe.subscriptions.cancel(u.sub);
    }
    if (clockId) await stripe.testHelpers.testClocks.del(clockId); // removes the synthetic clock customers with it
    listener?.kill();
    await prisma?.user.deleteMany({ where: { email: { in: Object.values(users).map((u) => u.email) } } });
    await app?.close();
  }, 180_000);

  it('real delivery: paid renewal, failed renewal, fixed 7-day grace, exact expiry, late/duplicate/missing events, retry recovery, dunning cancellation', { timeout: 1_200_000 }, async () => {
    const { rec, exh } = users;
    // 1. First payment, delivered by Stripe.
    const initial = await settle(rec.customer, exh.customer);
    const first = await stripe.subscriptions.retrieve(rec.sub);
    const end1 = first.items.data[0]!.current_period_end;
    expect(await at(first.items.data[0]!.current_period_start + 60, () => access(rec.email))).toEqual({ state: 'paid_active', write: 201 });

    // 2. A paid renewal.
    let now = end1 + 2 * 3600;
    await advance(now);
    const renewed = await settle(rec.customer, exh.customer);
    const end2 = (await stripe.subscriptions.retrieve(rec.sub)).items.data[0]!.current_period_end;
    expect(await account(rec.id)).toMatchObject({ subscriptionStatus: 'active', currentPeriodEnd: new Date(end2 * 1000), graceEndsAt: null });

    // 3. The next renewal fails (declining card): grace is anchored on the end of paid coverage.
    for (const u of [rec, exh]) {
      const bad = await stripe.paymentMethods.attach('pm_card_chargeCustomerFail', { customer: u.customer });
      await stripe.customers.update(u.customer, { invoice_settings: { default_payment_method: bad.id } });
    }
    now = end2 + 2 * 3600;
    await advance(now);
    const all = await settle(rec.customer, exh.customer);
    const failed = all.filter((e) => !initial.concat(renewed).some((o) => o.id === e.id));
    expect(failed.map((e) => e.type)).toContain('invoice.payment_failed');
    const graceEnd = new Date(end2 * 1000 + RENEWAL_GRACE_MS);
    const failedState = async (u: typeof rec) => {
      const s = await stripe.subscriptions.retrieve(u.sub);
      expect(s.status).toBe('past_due');
      expect(s.items.data[0]!.current_period_end).toBeGreaterThan(end2); // Stripe advanced into the unpaid period
      expect(await account(u.id)).toMatchObject({ subscriptionStatus: 'past_due', currentPeriodEnd: new Date(end2 * 1000), graceEndsAt: graceEnd });
    };
    for (const u of [rec, exh]) await failedState(u);
    expect(await at(now, () => access(exh.email))).toEqual({ state: 'payment_issue', write: 201 });

    // 3a. Duplicates (same ids, newest first): acknowledged as duplicates, nothing re-applied.
    for (const e of [...failed].reverse()) expect((await replay(e).expect(200)).body).toMatchObject({ received: true, duplicate: true });
    // 3b. Late, out-of-order events from the paid period (new ids, newest first): never move coverage or grace.
    for (const e of [...initial, ...renewed].reverse()) await replay({ ...e, id: `${e.id}_late_${run}` }).expect(200);
    for (const u of [rec, exh]) await failedState(u);
    // 3c. An event naming a subscription Stripe does not have: refused (Stripe would retry), nothing stored moves.
    const held = await account(exh.id);
    const ghost = failed.find((e) => e.type === 'invoice.payment_failed' && (e.data.object as { customer?: string }).customer === exh.customer)!;
    const ghostObject = { ...(ghost.data.object as object), subscription: `sub_missing_${run}`, parent: null };
    expect((await replay({ ...ghost, id: `${ghost.id}_ghost_${run}`, data: { object: ghostObject } })).status).toBeGreaterThanOrEqual(400);
    expect(await account(exh.id)).toMatchObject({ currentPeriodEnd: held.currentPeriodEnd, graceEndsAt: held.graceEndsAt, syncedAt: held.syncedAt });
    // 3d. ID-only invoice event (no subscription reference at all): acknowledged and ignored.
    const idOnly = { ...ghost, id: `${ghost.id}_idonly_${run}`, data: { object: { id: (ghost.data.object as { id: string }).id, object: 'invoice', customer: exh.customer } } };
    expect((await replay(idOnly).expect(200)).body).toMatchObject({ received: true, ignored: true });

    // 4. Stripe retries until 1 s before grace ends: the window never moves.
    const g = graceEnd.getTime() / 1000;
    await advance(g - 1);
    await settle(rec.customer, exh.customer);
    expect((await account(exh.id)).graceEndsAt).toEqual(graceEnd);
    expect((await stripe.invoices.list({ subscription: exh.sub, status: 'open', limit: 1 })).data[0]!.attempt_count).toBeGreaterThan(1);
    expect(await at(g - 1, () => access(exh.email))).toEqual({ state: 'payment_issue', write: 201 });

    // 5. Exactly at grace end: read, download and delete only (writes 402, reads 200).
    expect(await at(g, () => access(exh.email))).toEqual({ state: 'access_ended', write: 402 });

    // 6. Invoices unreadable at Stripe: the event is refused (Stripe would retry it) and nothing stored moves.
    const gateway = app.get(StripeGateway);
    const before = await account(exh.id);
    const spy = vi.spyOn(gateway, 'paidInvoices').mockRejectedValueOnce(new Error('Stripe unavailable (injected)'));
    await replay({ ...ghost, id: `${ghost.id}_unreadable_${run}` }).expect(500);
    spy.mockRestore();
    expect(await account(exh.id)).toMatchObject({ currentPeriodEnd: before.currentPeriodEnd, graceEndsAt: before.graceEndsAt, syncedAt: before.syncedAt });

    // 7. Recovery for the other customer, still inside grace: a good card pays the open invoice (delivered by Stripe).
    const good = await stripe.paymentMethods.attach('pm_card_visa', { customer: rec.customer });
    await stripe.customers.update(rec.customer, { invoice_settings: { default_payment_method: good.id } });
    const open = (await stripe.invoices.list({ subscription: rec.sub, status: 'open', limit: 1 })).data[0]!;
    await stripe.invoices.pay(open.id!);
    await settle(rec.customer);
    const end3 = (await stripe.subscriptions.retrieve(rec.sub)).items.data[0]!.current_period_end;
    expect(end3).toBeGreaterThan(end2);
    expect(await account(rec.id)).toMatchObject({ subscriptionStatus: 'active', currentPeriodEnd: new Date(end3 * 1000), graceEndsAt: null });
    expect(await at(g + DAY, () => access(rec.email))).toEqual({ state: 'paid_active', write: 201 }); // from payment now

    // 8. Retries exhausted for the first customer: Stripe cancels (payment_failed). Grace stays where it was.
    let cancelled: Stripe.Subscription | null = null;
    for (const days of [7, 14, 21]) {
      now = end2 + days * DAY + 3600;
      await advance(now);
      await settle(exh.customer);
      cancelled = await stripe.subscriptions.retrieve(exh.sub);
      if (cancelled.status === 'canceled') break;
    }
    expect(cancelled!.status).toBe('canceled');
    expect(cancelled!.cancellation_details?.reason).toBe('payment_failed');
    expect(await account(exh.id)).toMatchObject({ subscriptionStatus: 'canceled', currentPeriodEnd: new Date(end2 * 1000), graceEndsAt: graceEnd });
    expect(await at(now, () => access(exh.email))).toEqual({ state: 'access_ended', write: 402 });
    process.stderr.write(`[stripe-sandbox] deliveries re-sent after a non-2xx answer: ${retried.length}\n`);
  });
});
