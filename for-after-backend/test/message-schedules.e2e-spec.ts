import { ConfigModule } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import session from 'express-session';
import request from 'supertest';
import { adminSignIn } from './admin-sign-in.js';
import { scheduleMessage } from './schedule-message.js';
import { AFTER_DEATH_UNAVAILABLE } from '../src/message-schedules/message-schedules.service.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { configureApp } from '../src/config/app.setup.js';
import { MessageSchedulesModule } from '../src/message-schedules/message-schedules.module.js';
import { MessagesModule } from '../src/messages/messages.module.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RecipientsModule } from '../src/recipients/recipients.module.js';
import { verifyEmail } from './verify-email.js';
import { revisionOf } from './revision.js';

// Real HTTP, validation, guards and PostgreSQL (DATABASE_URL from .env).
// Sessions use MemoryStore; the Step 12 release queue uses the local Redis
// (REDIS_URL, test queue name). Fictional data only; the
// test users are removed afterwards (cascade removes everything they own).
describe('Message schedules (e2e, PostgreSQL)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const run = Date.now();
  const emails = ['lisa', 'john', 'admin'].map(
    (name) => `sched.${name}.${run}@example.test`,
  );
  const password = 'StrongPassword123!';

  type Agent = ReturnType<typeof request.agent>;
  const signIn = async (email: string) => {
    const agent = request.agent(app.getHttpServer());
    await agent
      .post('/api/v1/auth/login')
      .send({ email, password })
      .expect(200);
    return agent;
  };
  const addRecipient = async (agent: Agent, firstName: string) =>
    (await agent.post('/api/v1/recipients').send({ firstName }).expect(201))
      .body.id as string;
  const addMessage = async (agent: Agent, recipientId: string) =>
    (
      await agent
        .post('/api/v1/messages')
        .send({
          title: 'Fictional message',
          textContent: 'Fictional text.',
          recipientIds: [recipientId],
        })
        .expect(201)
    ).body.id as string;
  const scheduleUrl = (messageId: string) =>
    `/api/v1/messages/${messageId}/schedule`;
  const statusOf = async (agent: Agent, messageId: string) =>
    (await agent.get(`/api/v1/messages/${messageId}`).expect(200)).body
      .status as string;

  // 60 days ahead, written as Perth-style local time with an explicit offset.
  const futureUtc = new Date(Date.now() + 60 * 86_400_000);
  futureUtc.setUTCMilliseconds(0);
  const futureWithOffset =
    new Date(futureUtc.getTime() + 8 * 3_600_000).toISOString().slice(0, 19) +
    '+08:00';

  let lisa: Agent;
  let john: Agent;
  let sofiaId: string;
  let messageA: string;
  let messageB: string;
  let url: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        PrismaModule,
        AuthModule,
        RecipientsModule,
        MessagesModule,
        MessageSchedulesModule,
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app, new session.MemoryStore());
    await app.init();
    prisma = app.get(PrismaService);

    for (const email of emails) {
      await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .send({ email, password, firstName: 'Test', lastName: 'User' })
        .expect(202).then(() => verifyEmail(email));
    }
    lisa = await signIn(emails[0]);
    john = await signIn(emails[1]);
    sofiaId = await addRecipient(lisa, 'Sofia');
    messageA = await addMessage(lisa, sofiaId);
    messageB = await addMessage(john, await addRecipient(john, 'Michael'));
    url = scheduleUrl(messageA);
  });

  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { email: { in: emails } } });
    await app?.close();
  });

  it('requires a Customer session (401, admins included) and a UUID (400)', async () => {
    await request(app.getHttpServer())
      .post(url)
      .send({ triggerType: 'NOW' })
      .expect(401);
    await prisma.user.update({
      where: { email: emails[2] },
      data: { role: 'ADMIN' },
    });
    // Step 16: an admin session needs password + TOTP. Its own cookie is never
    // read on Customer routes, so it gets 401 like any other non-Customer.
    const { agent: admin } = await adminSignIn(app, emails[2], password);
    await admin.get(url).expect(401);
    await admin.post(url).send({ triggerType: 'NOW' }).expect(401);
    await lisa.get(scheduleUrl('not-a-uuid')).expect(400);
  });

  it('rejects invalid schedules (400) and leaves the message DRAFT', async () => {
    const past = new Date(Date.now() - 86_400_000).toISOString();
    for (const body of [
      { triggerType: 'FIXED_DATE' },
      { triggerType: 'FIXED_DATE', scheduledFor: past },
      { triggerType: 'FIXED_DATE', scheduledFor: '2030-12-25' },
      { triggerType: 'FIXED_DATE', scheduledFor: '2030-12-25T09:00:00' },
      {
        triggerType: 'FIXED_DATE',
        scheduledFor: futureWithOffset,
        afterDeathDays: 10,
      },
      { triggerType: 'ON_DEATH', scheduledFor: futureWithOffset },
      { triggerType: 'ON_DEATH', afterDeathDays: 5 },
      { triggerType: 'AFTER_DEATH' },
      { triggerType: 'AFTER_DEATH', afterDeathDays: -1 },
      {
        triggerType: 'AFTER_DEATH',
        afterDeathDays: 30,
        scheduledFor: futureWithOffset,
      },
      // Phase 16 triggers without (or with foreign) required fields.
      { triggerType: 'NOW', afterDeathDays: 1 },
      { triggerType: 'BIRTHDAY' },
      { triggerType: 'ANNIVERSARY' },
      { triggerType: 'CUSTOM_EVENT' },
      { triggerType: 'ANNUAL_AFTER_DEATH' },
      { triggerType: 'SOMEDAY' },
      { triggerType: 'NOW', status: 'SCHEDULED' },
    ]) {
      await lisa.post(url).send(body).expect(400);
    }
    expect(await statusOf(lisa, messageA)).toBe('DRAFT');
    await lisa.get(url).expect(404);
  });

  it('schedules a FIXED_DATE: 201, message SCHEDULED, instant stored in UTC', async () => {
    const created = await lisa
      .post(url)
      .send({ triggerType: 'FIXED_DATE', scheduledFor: futureWithOffset })
      .expect(201);
    expect(created.body).toMatchObject({
      triggerType: 'FIXED_DATE',
      scheduledFor: futureUtc.toISOString(),
      afterDeathDays: null,
    });
    for (const hidden of ['messageId', 'message', 'ownerUserId']) {
      expect(created.body).not.toHaveProperty(hidden);
    }
    expect(await statusOf(lisa, messageA)).toBe('SCHEDULED');

    const got = await lisa.get(url).expect(200);
    expect(got.body.scheduledFor).toBe(futureUtc.toISOString());

    // One schedule per message.
    await lisa.post(url).send({ triggerType: 'NOW' }).expect(409);
    // A scheduled message is locked for Step 5 edits; status stays server-only.
    await lisa
      .patch(`/api/v1/messages/${messageA}`)
      .send({ baseRevision: await revisionOf(`/api/v1/messages/${messageA}`), title: 'Changed' })
      .expect(409);
    await lisa
      .patch(`/api/v1/messages/${messageA}`)
      .send({ baseRevision: await revisionOf(`/api/v1/messages/${messageA}`), status: 'RELEASED' })
      .expect(400);
  });

  it('PATCH validates the merged state and drops stale fields', async () => {
    const now = await lisa.patch(url).send({ triggerType: 'ANNIVERSARY', timezone: 'Australia/Perth', localTime: '09:00', lastYear: new Date().getUTCFullYear() + 10, annualMonth: 6, annualDay: 1 }).expect(200);
    expect(now.body).toMatchObject({ triggerType: 'ANNIVERSARY', scheduledFor: null, afterDeathDays: null });
    await lisa.patch(url).send({ afterDeathDays: 5 }).expect(400);
    await lisa.patch(url).send({ triggerType: 'BIRTHDAY' }).expect(400);
    await lisa.patch(url).send({ triggerType: 'FIXED_DATE', scheduledFor: futureWithOffset }).expect(200);
    expect((await lisa.get(url).expect(200)).body).toMatchObject({ scheduledFor: futureUtc.toISOString(), annualMonth: null });
    expect(await statusOf(lisa, messageA)).toBe('SCHEDULED');
  });

  // After-death policy (docs/billing.md §7): a verified death stops everything unreleased, so these can never be sent.
  const afterDeath = [
    { triggerType: 'ON_DEATH' },
    { triggerType: 'AFTER_DEATH', afterDeathDays: 30 },
    { triggerType: 'ANNUAL_AFTER_DEATH', timezone: 'Australia/Perth', localTime: '09:00' },
  ];
  describe.each(afterDeath)('$triggerType is no longer available', (body) => {
    it('cannot be scheduled: clear 400, the message stays a draft', async () => {
      const id = await addMessage(lisa, sofiaId);
      const res = await lisa.post(scheduleUrl(id)).send(body).expect(400);
      expect(res.body.message).toBe(AFTER_DEATH_UNAVAILABLE);
      expect(await statusOf(lisa, id)).toBe('DRAFT');
      expect(await prisma.messageSchedule.count({ where: { messageId: id } })).toBe(0);
    });

    it('cannot replace a supported schedule, which stays as it was', async () => {
      const res = await lisa.patch(url).send(body).expect(400);
      expect(res.body.message).toBe(AFTER_DEATH_UNAVAILABLE);
      expect((await lisa.get(url).expect(200)).body).toMatchObject({ triggerType: 'FIXED_DATE', scheduledFor: futureUtc.toISOString() });
    });

    it('an existing one stays readable, and its owner can move it to a supported time', async () => {
      const id = await addMessage(lisa, sofiaId);
      await scheduleMessage(lisa, prisma, id, body);
      expect((await lisa.get(scheduleUrl(id)).expect(200)).body).toMatchObject(body);
      // Saving it unchanged is not a new after-death schedule; another after-death trigger is.
      await lisa.patch(scheduleUrl(id)).send({ triggerType: body.triggerType }).expect(200);
      const other = afterDeath.find((b) => b.triggerType !== body.triggerType)!;
      expect((await lisa.patch(scheduleUrl(id)).send(other).expect(400)).body.message).toBe(AFTER_DEATH_UNAVAILABLE);
      const moved = await lisa.patch(scheduleUrl(id)).send({ triggerType: 'FIXED_DATE', scheduledFor: futureWithOffset }).expect(200);
      expect(moved.body).toMatchObject({ triggerType: 'FIXED_DATE', scheduledFor: futureUtc.toISOString(), afterDeathDays: null, timezone: null });
    });

    it('an existing one can be unscheduled, and its message edited', async () => {
      const id = await addMessage(lisa, sofiaId);
      await scheduleMessage(lisa, prisma, id, body);
      await lisa.delete(scheduleUrl(id)).expect(204);
      await lisa
        .patch(`/api/v1/messages/${id}`)
        .send({ baseRevision: await revisionOf(`/api/v1/messages/${id}`), title: 'Edited later' })
        .expect(200);
      await lisa.post(scheduleUrl(id)).send(body).expect(400);
    });
  });

  it('an existing after-death schedule with no one left keeps its other corrections', async () => {
    const gone = await addRecipient(lisa, 'Gone soon');
    const id = await addMessage(lisa, gone);
    await scheduleMessage(lisa, prisma, id, { triggerType: 'ON_DEATH' });
    await lisa.delete(`/api/v1/recipients/${gone}`).expect(204);
    const res = await lisa
      .put(`${scheduleUrl(id)}/recipients`)
      .send({ recipientIds: [sofiaId], baseRevision: await revisionOf(`/api/v1/messages/${id}`) })
      .expect(200);
    expect(res.body.triggerType).toBe('ON_DEATH');
  });

  it('isolates users: John gets a plain 404 for Lisa’s message schedule', async () => {
    const responses = [
      await john.get(url).expect(404),
      await john.post(url).send({ triggerType: 'NOW' }).expect(404),
      await john.patch(url).send({ triggerType: 'NOW' }).expect(404),
      await john.delete(url).expect(404),
    ];
    for (const res of responses) {
      expect(JSON.stringify(res.body)).not.toMatch(/owner|belongs|lisa|Sofia/i);
    }
    // Lisa cannot touch John's message either.
    await lisa
      .post(scheduleUrl(messageB))
      .send({ triggerType: 'NOW' })
      .expect(404);
    const row = await prisma.messageSchedule.findUnique({
      where: { messageId: messageA },
    });
    expect(row?.triggerType).toBe('FIXED_DATE');
  });

  it('unschedules: 204, schedule gone, message DRAFT again (not CANCELLED)', async () => {
    await lisa.delete(url).expect(204);
    await lisa.get(url).expect(404);
    await lisa.delete(url).expect(404);
    await lisa.patch(url).send({ triggerType: 'NOW' }).expect(404);
    expect(await statusOf(lisa, messageA)).toBe('DRAFT');
    expect(
      await prisma.messageSchedule.count({ where: { messageId: messageA } }),
    ).toBe(0);
    // Editable again through Step 5.
    await lisa
      .patch(`/api/v1/messages/${messageA}`)
      .send({ baseRevision: await revisionOf(`/api/v1/messages/${messageA}`), title: 'Edited after unscheduling' })
      .expect(200);
  });

  it('refuses a message with no live recipient, and RELEASED/CANCELLED/deleted messages', async () => {
    const lonelyRecipient = await addRecipient(lisa, 'Gone');
    const lonely = await addMessage(lisa, lonelyRecipient);
    await lisa.delete(`/api/v1/recipients/${lonelyRecipient}`).expect(204);
    await lisa
      .post(scheduleUrl(lonely))
      .send({ triggerType: 'NOW' })
      .expect(400);
    expect(await statusOf(lisa, lonely)).toBe('DRAFT');

    for (const status of ['RELEASED', 'CANCELLED'] as const) {
      const id = await addMessage(lisa, sofiaId);
      await prisma.message.update({ where: { id }, data: { status } });
      await lisa
        .post(scheduleUrl(id))
        .send({ triggerType: 'NOW' })
        .expect(409);
      await lisa.delete(scheduleUrl(id)).expect(409);
      expect(await statusOf(lisa, id)).toBe(status);
    }

    const deleted = await addMessage(lisa, sofiaId);
    await lisa.delete(`/api/v1/messages/${deleted}`).expect(204);
    await lisa
      .post(scheduleUrl(deleted))
      .send({ triggerType: 'NOW' })
      .expect(404);
  });

  it('the database itself refuses a schedule whose fields contradict its trigger', async () => {
    await expect(
      prisma.messageSchedule.create({
        data: {
          messageId: messageA,
          triggerType: 'ON_DEATH',
          afterDeathDays: 3,
        },
      }),
    ).rejects.toThrow();
    await expect(
      prisma.messageSchedule.create({
        data: { messageId: messageA, triggerType: 'BIRTHDAY' },
      }),
    ).rejects.toThrow();
  });
});
