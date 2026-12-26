import { ConfigModule } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import argon2 from 'argon2';
import session from 'express-session';
import request from 'supertest';
import { AttentionModule } from '../src/attention/attention.module.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { BillingModule } from '../src/billing/billing.module.js';
import { configureApp } from '../src/config/app.setup.js';
import { MediaModule } from '../src/media/media.module.js';
import { MediaStorage } from '../src/media/storage/media-storage.service.js';
import { MessageReleaseModule } from '../src/message-release/message-release.module.js';
import { MessageReleaseService } from '../src/message-release/message-release.service.js';
import { MessageSchedulesModule } from '../src/message-schedules/message-schedules.module.js';
import { MessagesModule } from '../src/messages/messages.module.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RecipientsModule } from '../src/recipients/recipients.module.js';
import { RedisModule } from '../src/redis/redis.module.js';
import { UsersModule } from '../src/users/users.module.js';

// Readiness S2-005: a held release recovers through the supported correction, also for a Customer whose plan has ended
// (who cannot unschedule-edit-reschedule: those writes need a plan). Real HTTP, sessions, billing enforcement and
// PostgreSQL; the release is the worker's own call. Fictional accounts; no payment.
describe('Blocked release correction (e2e, PostgreSQL, billing enforced)', () => {
  const DAY = 86_400_000;
  const run = Date.now();
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let releases: MessageReleaseService;
  const password = 'StrongPassword123!';
  const api = (p: string) => `/api/v1${p}`;
  const names = ['lapsed', 'other'] as const;
  type Name = (typeof names)[number];
  const ids = {} as Record<Name, string>;
  const agents = {} as Record<Name, ReturnType<typeof request.agent>>;

  beforeAll(async () => {
    Object.assign(process.env, {
      BILLING_ENABLED: 'true',
      BILLING_ENFORCE_FROM: new Date(run - 60_000).toISOString(),
      STRIPE_SECRET_KEY: '',
      STRIPE_WEBHOOK_SECRET: '',
      THROTTLE_KEY_PREFIX: `for_after:test_blocked_correction:${run}:`,
    });
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }), PrismaModule, RedisModule, AuthModule, BillingModule, UsersModule,
        RecipientsModule, MessagesModule, MessageSchedulesModule, MessageReleaseModule, AttentionModule, MediaModule,
      ],
    })
      .overrideProvider(MediaStorage)
      .useValue({})
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app, new session.MemoryStore());
    await app.init();
    prisma = app.get(PrismaService);
    releases = app.get(MessageReleaseService);
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    for (const n of names) {
      const email = `blocked.${n}.${run}@example.test`;
      ids[n] = (await prisma.user.create({ data: { email, passwordHash, firstName: n, role: 'CUSTOMER', emailVerifiedAt: new Date() }, select: { id: true } })).id;
      // In trial now; "lapsed" loses it below, after scheduling.
      await prisma.customerTrial.create({ data: { userId: ids[n], startedAt: new Date(run - DAY), endsAt: new Date(run + 10 * DAY) } });
      // "other" has a paid plan (a fictional row in the test DB, not payment evidence): the trial allows one Person.
      if (n === 'other') {
        await prisma.billingAccount.create({
          data: { userId: ids[n], stripeCustomerId: `cus_fictional_blocked_${run}`, livemode: false, plan: 'monthly', tier: 'COMPLETE', subscriptionStatus: 'active', currentPeriodEnd: new Date(run + 30 * DAY) },
        });
      }
      agents[n] = request.agent(app.getHttpServer());
      await agents[n].post(api('/auth/login')).send({ email, password }).expect(200);
    }
  });

  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
    await app?.close();
  });

  const person = async (n: Name, firstName: string, birthday?: string) =>
    (await agents[n].post(api('/recipients')).send({ firstName, ...(birthday && { birthday }) }).expect(201)).body.id as string;
  /** A scheduled one-time message for `firstName`, whose only recipient is then removed and whose time has come. */
  const blockedMessage = async (n: Name) => {
    const a = agents[n];
    const gone = await person(n, 'Jenny');
    const id = (await a.post(api('/messages')).send({ title: 'For Jenny', textContent: 'Words.', recipientIds: [gone] }).expect(201)).body.id as string;
    await a.post(api(`/messages/${id}/schedule`)).send({ triggerType: 'FIXED_DATE', scheduledFor: new Date(Date.now() + DAY).toISOString() }).expect(201);
    await a.delete(api(`/recipients/${gone}`)).expect(204);
    // Its time comes (as if the day passed), and the worker's release call holds it.
    await prisma.messageSchedule.update({ where: { messageId: id }, data: { scheduledFor: new Date(Date.now() - 1000) } });
    expect(await releases.release(id)).toMatchObject({ result: 'blocked' });
    expect(await prisma.messageSchedule.findUniqueOrThrow({ where: { messageId: id }, select: { releaseBlockedReason: true } })).toEqual({ releaseBlockedReason: 'NO_LIVE_RECIPIENTS' });
    return id;
  };
  const revision = async (id: string) => (await prisma.message.findUniqueOrThrow({ where: { id }, select: { revision: true } })).revision;
  const attentionKeys = async (n: Name) =>
    ((await agents[n].get(api('/users/me/attention')).expect(200)).body as { items: { key: string }[] }).items.map((i) => i.key);

  it('a Customer whose plan has ended: the usual fix is refused (402), the correction works; with access again the held release goes out once', async () => {
    const id = await blockedMessage('lapsed');
    const sofia = await person('lapsed', 'Sofia');
    // The trial ends.
    await prisma.customerTrial.update({ where: { userId: ids.lapsed }, data: { endsAt: new Date(Date.now() - 1000) } });
    const a = agents.lapsed;
    expect(await attentionKeys('lapsed')).toContain('MESSAGES_NO_RECIPIENTS');
    // The usual way needs a plan: rescheduling and (after unscheduling) editing are writes.
    expect((await a.patch(api(`/messages/${id}/schedule`)).send({ scheduledFor: new Date(Date.now() + DAY).toISOString() })).status).toBe(402);

    // The correction: open without a plan; stale or foreign input is refused and changes nothing.
    const base = await revision(id);
    expect((await a.put(api(`/messages/${id}/schedule/recipients`)).send({ recipientIds: [sofia], baseRevision: base + 1 })).body.code).toBe('STALE_EDIT');
    const foreign = await person('other', 'Not yours');
    expect((await a.put(api(`/messages/${id}/schedule/recipients`)).send({ recipientIds: [foreign], baseRevision: base })).status).toBe(400);
    expect((await agents.other.put(api(`/messages/${id}/schedule/recipients`)).send({ recipientIds: [foreign], baseRevision: base })).status).toBe(404);
    const fixed = await a.put(api(`/messages/${id}/schedule/recipients`)).send({ recipientIds: [sofia], baseRevision: base }).expect(200);
    expect(fixed.body).toMatchObject({ triggerType: 'FIXED_DATE', releaseBlockedAt: null, releaseBlockedReason: null });
    expect(await revision(id)).toBe(base + 1);
    expect(await attentionKeys('lapsed')).not.toContain('MESSAGES_NO_RECIPIENTS');
    // Once corrected, it is no longer "no one left": a second correction is refused.
    expect((await a.put(api(`/messages/${id}/schedule/recipients`)).send({ recipientIds: [sofia], baseRevision: base + 1 })).status).toBe(409);

    // With access again, the held release goes out, to Sofia only, exactly once.
    const trial = (endsAt: Date) => prisma.customerTrial.update({ where: { userId: ids.lapsed }, data: { endsAt } });
    await trial(new Date(Date.now() + DAY));
    expect(await releases.release(id)).toMatchObject({ result: 'released' });
    expect(await releases.release(id)).toMatchObject({ result: 'already_released' });
    const grants = await prisma.recipientMessageAccessGrant.findMany({ where: { messageId: id }, select: { recipientId: true } });
    expect(grants).toEqual([{ recipientId: sofia }]);

    // Task 24: a message that comes due after the trial, with no plan, is held and not sent.
    const later = (await a.post(api('/messages')).send({ title: 'Later', textContent: 'Words.', recipientIds: [sofia] }).expect(201)).body.id as string;
    await a.post(api(`/messages/${later}/schedule`)).send({ triggerType: 'FIXED_DATE', scheduledFor: new Date(Date.now() + DAY).toISOString() }).expect(201);
    await prisma.messageSchedule.update({ where: { messageId: later }, data: { scheduledFor: new Date(Date.now() - 1000) } });
    await trial(new Date(Date.now() - 1000));
    expect(await releases.release(later)).toEqual({ result: 'blocked', reason: 'paid coverage ended' });
    expect(await prisma.recipientMessageAccessGrant.count({ where: { messageId: later } })).toBe(0);
  });

  it('a recurring birthday message: a chosen person without a birthday is refused and nothing changes', async () => {
    const a = agents.other;
    const gone = await person('other', 'Mia', '1990-05-01');
    const id = (await a.post(api('/messages')).send({ title: 'Happy birthday', textContent: 'Words.', recipientIds: [gone] }).expect(201)).body.id as string;
    await a.post(api(`/messages/${id}/schedule`)).send({ triggerType: 'BIRTHDAY', timezone: 'Australia/Perth', localTime: '09:00', lastYear: new Date().getUTCFullYear() + 10 }).expect(201);
    await a.delete(api(`/recipients/${gone}`)).expect(204);
    const noBirthday = await person('other', 'Ava');
    const base = await revision(id);
    expect((await a.put(api(`/messages/${id}/schedule/recipients`)).send({ recipientIds: [noBirthday], baseRevision: base })).status).toBe(409);
    expect(await revision(id)).toBe(base);
    expect(await prisma.messageRecipient.count({ where: { messageId: id, recipientId: noBirthday } })).toBe(0);
    // With a birthday: corrected, and the next birthday is planned for the new person.
    // Ava gets her birthday; then she can be chosen.
    await a.patch(api(`/recipients/${noBirthday}`)).send({ birthday: '1992-07-15', baseRevision: 1 }).expect(200);
    await a.put(api(`/messages/${id}/schedule/recipients`)).send({ recipientIds: [noBirthday], baseRevision: base }).expect(200);
    const occurrences = await prisma.messageRecipientRelease.findMany({ where: { messageId: id, releasedAt: null }, select: { recipientId: true } });
    expect(occurrences).toEqual([{ recipientId: noBirthday }]);
  });

  // Task 24. Dates are moved in the test database; no Stripe, no payment.
  const plan = (data: object) => prisma.billingAccount.update({ where: { userId: ids.other }, data });
  const scheduled = async (recipientId: string, body: object) => {
    const id = (await agents.other.post(api('/messages')).send({ title: 'Later', textContent: 'Words.', recipientIds: [recipientId] }).expect(201)).body.id as string;
    await agents.other.post(api(`/messages/${id}/schedule`)).send(body).expect(201);
    return id;
  };
  const inADay = () => new Date(Date.now() + DAY).toISOString();
  const due = (messageId: string) => prisma.messageSchedule.update({ where: { messageId }, data: { scheduledFor: new Date(Date.now() - 1000) } });
  const active = { subscriptionStatus: 'active', cancelAtPeriodEnd: false, currentPeriodEnd: new Date(run + 30 * DAY) };

  it('Task 24: after cancelling, messages still go out and can be moved until the paid period ends; then nothing does', async () => {
    const a = agents.other;
    // The running trial would give access of its own.
    await prisma.customerTrial.update({ where: { userId: ids.other }, data: { endsAt: new Date(run - DAY / 2) } });
    const to = await person('other', 'Noah');
    const [early, late] = [await scheduled(to, { triggerType: 'FIXED_DATE', scheduledFor: inADay() }), await scheduled(to, { triggerType: 'FIXED_DATE', scheduledFor: inADay() })];
    await plan({ cancelAtPeriodEnd: true });
    // Moved within the remaining paid period; a past date is refused as always.
    await a.patch(api(`/messages/${early}/schedule`)).send({ scheduledFor: new Date(Date.now() + 2 * DAY).toISOString() }).expect(200);
    await a.patch(api(`/messages/${early}/schedule`)).send({ scheduledFor: new Date(Date.now() - DAY).toISOString() }).expect(400);
    await due(early);
    expect(await releases.release(early)).toMatchObject({ result: 'released' });

    // The paid period ends. A job already queued for the other message finds that out in PostgreSQL.
    await plan({ currentPeriodEnd: new Date(Date.now() - 1000) });
    await due(late);
    expect(await releases.release(late)).toEqual({ result: 'blocked', reason: 'paid coverage ended' });
    expect(await prisma.recipientMessageAccessGrant.count({ where: { messageId: late } })).toBe(0);
    // Read-only: kept and readable, not changeable.
    expect((await a.get(api(`/messages/${late}/schedule`)).expect(200)).body).toMatchObject({ releaseBlockedReason: 'PLAN_ENDED' });
    await a.patch(api(`/messages/${late}/schedule`)).send({ scheduledFor: inADay() }).expect(402);

    // A new purchase never sends it late by itself; a new time does.
    await plan(active);
    expect(await releases.release(late)).toMatchObject({ result: 'blocked' });
    expect((await a.patch(api(`/messages/${late}/schedule`)).send({ scheduledFor: inADay() }).expect(200)).body).toMatchObject({ releaseBlockedReason: null });
    await due(late);
    expect(await releases.release(late)).toMatchObject({ result: 'released' });
  });

  it('Task 24: a renewal Stripe has not reported yet waits without being held, then goes out', async () => {
    const id = await scheduled(await person('other', 'Zoe'), { triggerType: 'FIXED_DATE', scheduledFor: inADay() });
    await due(id);
    await plan({ ...active, currentPeriodEnd: new Date(Date.now() - 1000) });
    expect(await releases.release(id)).toEqual({ result: 'blocked', reason: 'subscription not settled' });
    expect(await prisma.messageSchedule.findUniqueOrThrow({ where: { messageId: id } })).toMatchObject({ releaseBlockedAt: null });
    await plan(active);
    expect(await releases.release(id)).toMatchObject({ result: 'released' });
  });

  it('Task 24: a yearly message skips a year that falls after paid coverage, and the next year stays planned', async () => {
    const id = await scheduled(await person('other', 'Leo', '1990-05-01'), { triggerType: 'BIRTHDAY', timezone: 'Australia/Perth', localTime: '09:00', lastYear: new Date().getUTCFullYear() + 10 });
    const pending = () => prisma.messageRecipientRelease.findMany({ where: { messageId: id }, select: { id: true, occurrenceYear: true, releasedAt: true } });
    const [first] = await pending();
    await prisma.messageRecipientRelease.update({ where: { id: first.id }, data: { dueAt: new Date(Date.now() - 1000) } });
    await plan({ subscriptionStatus: 'canceled', currentPeriodEnd: new Date(Date.now() - 1000) });
    expect(await releases.releaseOccurrence(first.id)).toMatchObject({ result: 'blocked' });
    expect(await pending()).toEqual([{ id: expect.not.stringMatching(first.id), occurrenceYear: first.occurrenceYear + 1, releasedAt: null }]);
    expect(await prisma.messageRelease.count({ where: { messageId: id } })).toBe(0);
    await plan(active);
  });
});
