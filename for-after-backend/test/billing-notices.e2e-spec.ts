import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import type { Job } from 'bullmq';
import { readFileSync } from 'node:fs';
import { FakeEmailProvider } from './fake-email.js';
import { BillingNoticeQueue, billingNoticeJobId, type BillingNoticeJobData } from '../src/billing-notices/billing-notice-queue.service.js';
import { BillingNoticeProcessor } from '../src/billing-notices/billing-notice.processor.js';
import { DeadLetterService } from '../src/dead-letters/dead-letter.service.js';
import { EmailProvider, EmailSendError } from '../src/email/email-provider.js';
import { EmailConfig } from '../src/email/email.module.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

/**
 * Step 3 billing emails against real PostgreSQL (and queue Redis for enqueueing): planning from stored billing state,
 * send-time re-checks, deduplication, concurrent workers, provider failures. Stripe is not called: the account row is
 * what BillingService.sync stores, set directly here. Synthetic users only.
 */
describe('Billing notices (e2e)', () => {
  let mod: TestingModule;
  let prisma: PrismaService;
  let queue: BillingNoticeQueue;
  let worker: BillingNoticeProcessor;
  const inbox = new FakeEmailProvider();
  const run = Date.now();
  const DAY = 86_400_000;
  const APP = 'http://app.test';
  const STAFF = `staff.${run}@example.test`;
  let n = 0;

  beforeAll(async () => {
    vi.stubEnv('OPS_ALERT_EMAIL', STAFF);
    mod = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule],
      providers: [
        BillingNoticeQueue,
        BillingNoticeProcessor,
        { provide: EmailProvider, useValue: inbox },
        { provide: EmailConfig, useValue: { settings: { appBaseUrl: APP } } },
        { provide: DeadLetterService, useValue: { watch: () => undefined } },
      ],
    }).compile(); // not init(): no BullMQ worker or timer; jobs are run by hand below
    prisma = mod.get(PrismaService);
    queue = mod.get(BillingNoticeQueue);
    worker = mod.get(BillingNoticeProcessor);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma.user.deleteMany({ where: { email: { contains: `.${run}@example.test` } } });
    await queue.queue.obliterate({ force: true }).catch(() => undefined);
    await queue.onModuleDestroy();
    await mod.close();
  });

  const job = (noticeId: string, attemptsMade = 0) =>
    ({ data: { noticeId }, attemptsMade, opts: { attempts: 3 }, moveToDelayed: vi.fn(async () => undefined) }) as unknown as Job<BillingNoticeJobData>;

  /** A synthetic customer whose renewal due `paidEnd` failed (stored as BillingService.sync would). */
  const customer = async (paidEnd: Date, status = 'past_due', grace: Date | null = new Date(paidEnd.getTime() + 7 * DAY)) => {
    const email = `bn${(n += 1)}.${run}@example.test`;
    const user = await prisma.user.create({
      data: {
        email,
        firstName: 'Synthetic',
        passwordHash: 'x',
        role: 'CUSTOMER',
        billingAccount: {
          create: { stripeCustomerId: `cus_bn${run}${n}`, livemode: false, subscriptionStatus: status, plan: 'monthly', currentPeriodEnd: paidEnd, graceEndsAt: grace, syncedAt: new Date() },
        },
      },
      select: { id: true, billingAccount: { select: { id: true } } },
    });
    return { email, userId: user.id, accountId: user.billingAccount!.id };
  };
  const notices = (accountId: string) =>
    prisma.billingNotice.findMany({ where: { billingAccountId: accountId }, orderBy: { dueAt: 'asc' } });
  const notice = async (accountId: string, kind: string) => (await notices(accountId)).find((r) => r.kind === kind)!;

  it('plans once per failed renewal; the failure notice is sent once with a safe link and no card or amount details', async () => {
    const now = new Date();
    const c = await customer(new Date(now.getTime() - DAY / 2));
    await queue.planGrace(now);
    await queue.planGrace(new Date(now.getTime() + 60_000)); // repeated failure / next pass: same rows
    const rows = await notices(c.accountId);
    expect(rows.map((r) => r.kind)).toEqual(['PAYMENT_FAILED', 'GRACE_REMINDER', 'GRACE_ENDED']);

    const failed = rows[0];
    expect(await worker.process(job(failed.id), now)).toBe('sent');
    expect(await worker.process(job(failed.id), now)).toBe('already_sent');
    const mail = inbox.to(c.email, 'billing-notice');
    expect(mail).toHaveLength(1);
    expect(mail[0].subject).toBe('We couldn’t process your For After payment');
    expect(mail[0].text).toContain(`${APP}/settings/plan`);
    expect(mail[0].text).toMatch(/\(UTC\)/);
    expect(mail[0].text + mail[0].html).not.toMatch(/stripe\.com|card|\$|A\$|\d{4} \d{4}/i);
  });

  it('enqueueing is idempotent: one job per row however often the reconciler runs', async () => {
    const now = new Date();
    const c = await customer(new Date(now.getTime() - DAY / 2));
    await queue.planGrace(now);
    const failed = await notice(c.accountId, 'PAYMENT_FAILED');
    await queue.enqueueDue(now);
    await queue.enqueueDue(now);
    const jobs = await queue.queue.getJobs(['waiting', 'delayed', 'active']);
    expect(jobs.filter((j) => j.id === billingNoticeJobId(failed.id))).toHaveLength(1);
    // Rows not yet due are never queued.
    const reminder = await notice(c.accountId, 'GRACE_REMINDER');
    expect(jobs.some((j) => j.id === billingNoticeJobId(reminder.id))).toBe(false);
  });

  it('two workers on the same notice send once (lease)', async () => {
    const now = new Date();
    const c = await customer(new Date(now.getTime() - DAY / 2));
    await queue.planGrace(now);
    const failed = await notice(c.accountId, 'PAYMENT_FAILED');
    const results = await Promise.allSettled([worker.process(job(failed.id), now, 't1'), worker.process(job(failed.id), now, 't2')]);
    expect(inbox.to(c.email, 'billing-notice')).toHaveLength(1);
    // The loser either saw SENT or deferred to the lease holder (DelayedError); never a second send.
    expect(results.filter((r) => r.status === 'fulfilled' && r.value === 'sent')).toHaveLength(1);
  });

  it('recovery before the reminder: reminder suppressed, one recovery notice planned and sent', async () => {
    const start = new Date();
    const paidEnd = new Date(start.getTime() - DAY / 2);
    const c = await customer(paidEnd);
    await queue.planGrace(start);
    await worker.process(job((await notice(c.accountId, 'PAYMENT_FAILED')).id), start);
    // Paid on retry: sync stores the new period and clears the grace.
    await prisma.billingAccount.update({ where: { id: c.accountId }, data: { subscriptionStatus: 'active', currentPeriodEnd: new Date(paidEnd.getTime() + 30 * DAY), graceEndsAt: null } });
    const at5 = new Date(paidEnd.getTime() + 5.1 * DAY);
    expect(await worker.process(job((await notice(c.accountId, 'GRACE_REMINDER')).id), at5)).toBe('suppressed');
    expect((await notice(c.accountId, 'GRACE_REMINDER')).suppressedReason).toBe('recovered');

    const soon = new Date(start.getTime() + 60_000);
    expect(await queue.planRecoveries(soon)).toBe(1);
    expect(await queue.planRecoveries(soon)).toBe(0); // deduplicated
    const recovered = await notice(c.accountId, 'PAYMENT_RECOVERED');
    expect(await worker.process(job(recovered.id), soon)).toBe('sent');
    expect(inbox.to(c.email, 'billing-notice').map((m) => m.subject)).toEqual([
      'We couldn’t process your For After payment',
      'Your For After payment went through',
    ]);
    // A late grace-ended job after recovery: suppressed too.
    expect(await worker.process(job((await notice(c.accountId, 'GRACE_ENDED')).id), new Date(paidEnd.getTime() + 7.1 * DAY))).toBe('suppressed');
  });

  it('a recovery with no failure notice ever sent (recovered before it went out) sends nothing at all', async () => {
    const start = new Date();
    const paidEnd = new Date(start.getTime() - DAY / 2);
    const c = await customer(paidEnd);
    await queue.planGrace(start);
    await prisma.billingAccount.update({ where: { id: c.accountId }, data: { subscriptionStatus: 'active', currentPeriodEnd: new Date(paidEnd.getTime() + 30 * DAY), graceEndsAt: null } });
    expect(await worker.process(job((await notice(c.accountId, 'PAYMENT_FAILED')).id), start)).toBe('suppressed');
    expect(await queue.planRecoveries(start)).toBe(0);
    expect(inbox.to(c.email)).toHaveLength(0);
  });

  it('cancelled for non-payment (late processing): failure and reminder suppressed, cancellation sent, grace-ended suppressed', async () => {
    const paidEnd = new Date(Date.now() - 6 * DAY);
    const c = await customer(paidEnd, 'canceled');
    const now = new Date();
    await queue.planGrace(now);
    expect((await notices(c.accountId)).map((r) => r.kind)).not.toContain('CANCELLED_NONPAYMENT');
    // Recorded by BillingService.sync at the transition (covered in billing.e2e-spec); stored here as it would be.
    await prisma.billingNotice.create({ data: { billingAccountId: c.accountId, kind: 'CANCELLED_NONPAYMENT', periodEnd: paidEnd, dueAt: now } });
    expect(await worker.process(job((await notice(c.accountId, 'PAYMENT_FAILED')).id), now)).toBe('suppressed');
    expect(await worker.process(job((await notice(c.accountId, 'CANCELLED_NONPAYMENT')).id), now)).toBe('sent');
    expect(await worker.process(job((await notice(c.accountId, 'GRACE_REMINDER')).id), now)).toBe('suppressed');
    const end = new Date(paidEnd.getTime() + 7.01 * DAY);
    expect(await worker.process(job((await notice(c.accountId, 'GRACE_ENDED')).id), end)).toBe('suppressed');
    expect(inbox.to(c.email).map((m) => m.subject)).toEqual(['Your For After subscription has ended']);
  });

  it('grace ends unpaid: grace-ended notice once; a first purchase never paid gets nothing', async () => {
    const paidEnd = new Date(Date.now() - 7.2 * DAY);
    const c = await customer(paidEnd);
    await queue.planGrace(new Date());
    const ended = await notice(c.accountId, 'GRACE_ENDED');
    expect(await worker.process(job(ended.id), new Date())).toBe('sent');
    expect(inbox.to(c.email)[0].subject).toBe('Your For After paid features are paused');

    const never = await customer(new Date(Date.now() + 30 * DAY), 'incomplete', null);
    await queue.planGrace(new Date());
    expect(await notices(never.accountId)).toEqual([]);
  });

  it('provider errors: retryable keeps it PENDING for the retry; ambiguous timeout retried (may duplicate); permanent → FAILED', async () => {
    const now = new Date();
    const c = await customer(new Date(now.getTime() - DAY / 2));
    await queue.planGrace(now);
    const id = (await notice(c.accountId, 'PAYMENT_FAILED')).id;
    inbox.failNextFor(c.email, 1, 'rate_limit_exceeded', true);
    await expect(worker.process(job(id, 0), now)).rejects.toThrow('email_send_failed: rate_limit_exceeded');
    let row = await prisma.billingNotice.findUniqueOrThrow({ where: { id } });
    expect([row.status, row.attemptCount, row.claimedAt]).toEqual(['PENDING', 1, null]);

    inbox.failuresFor.set(c.email, [Object.assign(new EmailSendError('timeout', true), { mayHaveBeenAccepted: true })]);
    await expect(worker.process(job(id, 1), now)).rejects.toThrow('timeout');
    row = await prisma.billingNotice.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe('PENDING');
    expect(await worker.process(job(id, 2), now)).toBe('sent');
    expect(inbox.to(c.email)).toHaveLength(1);

    const d = await customer(new Date(now.getTime() - DAY / 2));
    await queue.planGrace(now);
    const id2 = (await notice(d.accountId, 'PAYMENT_FAILED')).id;
    inbox.failNextFor(d.email, 1, 'invalid_recipient', false);
    await expect(worker.process(job(id2, 0), now)).rejects.toThrow('invalid_recipient');
    expect((await prisma.billingNotice.findUniqueOrThrow({ where: { id: id2 } })).status).toBe('FAILED');
  });

  it('a crashed sender (claim left behind) blocks a second send until its lease expires, then retries with a duplicate warning', async () => {
    const now = new Date();
    const c = await customer(new Date(now.getTime() - DAY / 2));
    await queue.planGrace(now);
    const id = (await notice(c.accountId, 'PAYMENT_FAILED')).id;
    await prisma.billingNotice.update({ where: { id }, data: { claimedAt: now } });
    const waiting = job(id);
    await expect(worker.process(waiting, new Date(now.getTime() + 1000), 'tok')).rejects.toThrow();
    expect(waiting.moveToDelayed).toHaveBeenCalled();
    expect(inbox.to(c.email)).toHaveLength(0);
    expect(await worker.process(job(id), new Date(now.getTime() + 6 * 60_000))).toBe('sent');
  });

  it('a deleted or disabled account is never emailed', async () => {
    const now = new Date();
    const c = await customer(new Date(now.getTime() - DAY / 2));
    await queue.planGrace(now);
    await prisma.user.update({ where: { id: c.userId }, data: { deletedAt: now } });
    expect(await worker.process(job((await notice(c.accountId, 'PAYMENT_FAILED')).id), now)).toBe('suppressed');
    expect(inbox.to(c.email)).toHaveLength(0);
  });

  it('Task 24: renewal reminders go out once each, 3 days and 1 day before, across restarts and concurrent workers', async () => {
    const renewal = new Date(Date.now() + 3 * DAY - 60_000);
    const c = await customer(renewal, 'active', null);
    await prisma.billingAccount.update({ where: { id: c.accountId }, data: { tier: 'PREMIUM' } });
    const sent = () => inbox.sent.filter((m) => m.to === c.email);
    await Promise.all([queue.planRenewals(new Date()), queue.planRenewals(new Date())]);
    await queue.planRenewals(new Date());
    expect((await notices(c.accountId)).map((r) => r.kind)).toEqual(['RENEWAL_REMINDER_3_DAYS']);
    const three = await notice(c.accountId, 'RENEWAL_REMINDER_3_DAYS');
    await Promise.all([worker.process(job(three.id)), worker.process(job(three.id))]);
    expect(await worker.process(job(three.id))).toBe('already_sent');
    expect(sent()).toHaveLength(1);
    expect(sent()[0].subject).toMatch(/renews on/);
    expect(sent()[0].text).toMatch(/For After Premium plan, billed monthly, renews automatically on/);
    expect(sent()[0].text).toMatch(/no cancellation fee/);
    // Two days later.
    const later = new Date(renewal.getTime() - DAY + 1000);
    await queue.planRenewals(later);
    const one = await notice(c.accountId, 'RENEWAL_REMINDER_1_DAY');
    expect(await worker.process(job(one.id), later)).toBe('sent');
    expect(await notices(c.accountId)).toHaveLength(2);
    // It renewed: the next period has its own reminders, not before their time.
    await prisma.billingAccount.update({ where: { id: c.accountId }, data: { currentPeriodEnd: new Date(renewal.getTime() + 30 * DAY) } });
    await queue.planRenewals(new Date(renewal.getTime() + DAY));
    expect(await notices(c.accountId)).toHaveLength(2);
    await queue.planRenewals(new Date(renewal.getTime() + 28 * DAY));
    expect(await notices(c.accountId)).toHaveLength(3);
  });

  it('Task 24: after a verified death the renewal reminder goes to staff once, never to the customer’s address', async () => {
    const now = new Date();
    const c = await customer(new Date(now.getTime() + 2 * DAY), 'active', null);
    await prisma.user.update({ where: { id: c.userId }, data: { status: 'PASSED' } });
    await queue.planRenewals(now);
    const row = await notice(c.accountId, 'RENEWAL_REMINDER_3_DAYS');
    expect(await worker.process(job(row.id), now)).toBe('sent');
    expect(await worker.process(job(row.id), now)).toBe('already_sent');
    expect(inbox.to(c.email)).toHaveLength(0);
    const mail = inbox.to(STAFF, 'ops-alert').filter((m) => m.text.includes(c.userId));
    expect(mail).toHaveLength(1);
    expect(mail[0].text).toMatch(/verified death[\s\S]*renews on/);
    expect(mail[0].text + mail[0].html).not.toContain(c.email);
  });

  it('Task 24: a cancelled renewal is never reminded; undoing the cancellation brings the reminder back', async () => {
    const c = await customer(new Date(Date.now() + 2 * DAY), 'active', null);
    const cancel = (on: boolean) => prisma.billingAccount.update({ where: { id: c.accountId }, data: { cancelAtPeriodEnd: on } });
    await cancel(true);
    await queue.planRenewals(new Date());
    expect(await notices(c.accountId)).toEqual([]);
    await cancel(false);
    await queue.planRenewals(new Date());
    const n3 = await notice(c.accountId, 'RENEWAL_REMINDER_3_DAYS');
    // Cancelled after it was queued, before it was sent.
    await cancel(true);
    expect(await worker.process(job(n3.id))).toBe('suppressed');
    expect(inbox.sent.filter((m) => m.to === c.email)).toEqual([]);
  });

  it('price increase (Task 24): only those renewing at the old price, once, with both amounts; no email when it is under 30 days', async () => {
    const now = new Date();
    const from = new Date(Math.floor(now.getTime() / DAY) * DAY + 40 * DAY); // midnight UTC, as parsePriceIncrease gives
    const sql = readFileSync('docs/price-increase-check.sql', 'utf8').replace('2000-01-01', from.toISOString().slice(0, 10));
    const old = `price_old${run}`;
    const [a, cancelled, other] = [await customer(new Date(now.getTime() + 9 * DAY), 'active', null), await customer(new Date(now.getTime() + 9 * DAY), 'active', null), await customer(new Date(now.getTime() + 9 * DAY), 'active', null)];
    const set = (id: string, data: object) => prisma.billingAccount.update({ where: { id }, data });
    await set(a.accountId, { stripePriceId: old, tier: 'PREMIUM' });
    await set(cancelled.accountId, { stripePriceId: old, cancelAtPeriodEnd: true });
    await set(other.accountId, { stripePriceId: `price_new${run}` });
    Object.assign(queue.noticeSettings, { priceIncrease: { priceId: old, fromCents: 599, toCents: 659, from } });
    try {
      expect(await queue.planPriceIncreases(now)).toBe(1);
      expect(await queue.planPriceIncreases(now)).toBe(0);
      const row = await notice(a.accountId, 'PRICE_INCREASE');
      expect(await worker.process(job(row.id), now)).toBe('sent');
      expect(await worker.process(job(row.id), now)).toBe('already_sent');
      const [mail] = inbox.to(a.email, 'billing-notice');
      expect(mail.text).toContain('from A$5.99 a month to A$6.59 a month');
      expect(inbox.to(cancelled.email, 'billing-notice')).toHaveLength(0);
      // The check run before anyone is moved: only a customer told at least 30 days ahead.
      const verdict = async () =>
        (await prisma.$queryRawUnsafe<{ verdict: string }[]>(sql.replace('price_REPLACE', old).trim().replace(/;$/, ''))).map((r) => r.verdict).sort();
      expect(await verdict()).toEqual(['DO NOT MOVE: no notice sent', expect.stringMatching(/^may move/)]);
      await prisma.billingNotice.update({ where: { id: row.id }, data: { sentAt: new Date(from.getTime() - 29 * DAY) } });
      expect(await verdict()).toContain('DO NOT MOVE: less than 30 days');
      await prisma.user.update({ where: { id: a.userId }, data: { status: 'PASSED' } });
      expect(await verdict()).toContain('DO NOT MOVE: verified death, the customer was not told');
      await prisma.user.update({ where: { id: a.userId }, data: { status: 'ACTIVE' } });
      // A notice that could not be sent in time is dropped, not sent late.
      await prisma.billingNotice.update({ where: { id: row.id }, data: { status: 'PENDING', claimedAt: null } });
      expect(await worker.process(job(row.id), new Date(now.getTime() + 11 * DAY))).toBe('suppressed');
    } finally {
      Object.assign(queue.noticeSettings, { priceIncrease: null });
    }
  });

  it('retention notices (Task 24): off by default; when on, sent once, and never after a new purchase', async () => {
    const now = new Date();
    const ended = await customer(new Date(now.getTime() - 60 * DAY - 60_000), 'canceled', null);
    const back = await customer(new Date(now.getTime() - 60 * DAY - 60_000), 'canceled', null);
    expect(await queue.planRetentions(now)).toBe(0);
    Object.assign(queue.noticeSettings, { retention: true });
    try {
      expect(await queue.planRetentions(now)).toBeGreaterThanOrEqual(2);
      await queue.planRetentions(now);
      expect(await notices(ended.accountId)).toHaveLength(1);
      expect(await worker.process(job((await notice(ended.accountId, 'RETENTION_30_DAYS')).id), now)).toBe('sent');
      await prisma.billingAccount.update({ where: { id: back.accountId }, data: { subscriptionStatus: 'active', currentPeriodEnd: new Date(now.getTime() + 30 * DAY) } });
      expect(await worker.process(job((await notice(back.accountId, 'RETENTION_30_DAYS')).id), now)).toBe('suppressed');
      expect(inbox.to(back.email, 'billing-notice')).toHaveLength(0);
    } finally {
      Object.assign(queue.noticeSettings, { retention: false });
    }
  });
});
