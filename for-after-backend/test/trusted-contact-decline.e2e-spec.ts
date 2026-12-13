import { ConfigModule } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import session from 'express-session';
import request from 'supertest';
import { FakeEmailProvider } from './fake-email.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { configureApp } from '../src/config/app.setup.js';
import { EmailProvider } from '../src/email/email-provider.js';
import type { OtpDeliveryInput } from '../src/otp-auth/otp-auth.service.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RedisModule } from '../src/redis/redis.module.js';
import { SmsSender } from '../src/sms/sms-sender.js';
import { SmsVerification } from '../src/sms/sms-verification.js';
import { TrustedContactAuthModule } from '../src/trusted-contact-auth/trusted-contact-auth.module.js';
import {
  TRUSTED_CONTACT_OTP_REQUESTED,
  TrustedContactOtpDelivery,
} from '../src/trusted-contact-auth/trusted-contact-auth.service.js';
import { ACCOUNT_NOT_FOUND } from '../src/trusted-contact-portal/trusted-contact-portal.service.js';
import { TrustedContactPortalModule } from '../src/trusted-contact-portal/trusted-contact-portal.module.js';
import { TrustedContactsModule } from '../src/trusted-contacts/trusted-contacts.module.js';
import { verifyEmail } from './verify-email.js';

// PROD-001 regression (Production Readiness Step 1): a Trusted Contact who
// DECLINED keeps no sign-in, portal or reporting authority for that
// relationship (docs/trusted-contact-auth.md §10), while their other
// relationships keep working. Real HTTP, guards (ThrottlerGuard included),
// PostgreSQL and Redis; fake email, OTP delivery and SMS. Override: only the
// Trusted Contact OTP per-IP limits are raised (every request comes from
// loopback); per-email limits and the route throttles stay at production
// values. Fictional people only; the Customers (and so every row) are deleted.
describe('Declined Trusted Contact has no authority (PROD-001, e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let deathQueue: Queue;
  const run = Date.now();
  const at = (n: string) => `decl.${n}.${run}@example.test`;
  const ANN = at('ann'); // Customer: Dora and Eve
  const BEN = at('ben'); // Customer: Dora and Gus
  const DORA = at('dora'); // linked to Ann and Ben; declines Ann only
  const EVE = at('eve'); // linked to Ann only; declines
  const GUS = at('gus'); // linked to Ben; declines, then a resend fails
  const password = 'StrongPassword123!';
  const deathQueueName = `test-decl-death-${run}`;
  const inbox = new FakeEmailProvider();
  const otps: OtpDeliveryInput[] = [];
  const api = (p: string) => `/api/v1${p}`;
  const http = () => request(app.getHttpServer());
  type Agent = ReturnType<typeof request.agent>;
  const owners: Record<string, Agent> = {};
  const tc: Record<string, string> = {}; // `${owner}:${contact}` → TrustedContact id
  // Session cookies established BEFORE the declines.
  const early: Record<string, Agent> = {};
  let eveEarly: { challengeId: string; code: string };

  const codeFor = (email: string) => otps.findLast((o) => o.email === email)?.code;
  const requestOtp = async (email: string) => {
    const before = otps.length;
    const res = await http().post(api('/trusted-contact-auth/request-otp')).send({ email }).expect(202);
    return { ...(res.body as { challengeId: string; message: string }), delivered: otps.slice(before).some((o) => o.email === email) };
  };
  const verifyOtp = (agent: Agent, challengeId: string, code: string) =>
    agent.post(api('/trusted-contact-auth/verify-otp')).send({ challengeId, code });
  const signIn = async (email: string) => {
    const { challengeId } = await requestOtp(email);
    const agent = request.agent(app.getHttpServer());
    await verifyOtp(agent, challengeId, codeFor(email)!).expect(200);
    return agent;
  };
  const token = (email: string) =>
    /token=([A-Za-z0-9_-]{43})/.exec(inbox.to(email, 'trusted-contact-invitation').at(-1)!.text)![1];
  const decline = (email: string) =>
    http().post(api('/trusted-contact/invitation/decline')).send({ token: token(email) }).expect(200);
  const report = (agent: Agent, id: string) =>
    agent
      .post(api(`/trusted-contact/accounts/${id}/death-reports`))
      .send({ confirmReport: true, note: 'Fictional PROD-001 regression.' });
  const accountIds = async (agent: Agent) =>
    ((await agent.get(api('/trusted-contact/accounts')).expect(200)).body as { trustedContactId: string }[]).map(
      (a) => a.trustedContactId,
    );
  // Everything a refused operation must not create for this Customer.
  const sideEffects = async (email: string) => ({
    cases: await prisma.deathVerificationCase.count({ where: { owner: { email } } }),
    reports: await prisma.deathReport.count({ where: { deathVerificationCase: { owner: { email } } } }),
    evidence: await prisma.deathVerificationEvidence.count({ where: { deathVerificationCase: { owner: { email } } } }),
  });
  const NONE = { cases: 0, reports: 0, evidence: 0 };
  const queuedJobs = async () =>
    Object.values(await deathQueue.getJobCounts()).reduce((a, b) => a + b, 0);

  beforeAll(async () => {
    Object.assign(process.env, {
      DEATH_VERIFICATION_QUEUE_NAME: deathQueueName,
      TRUSTED_CONTACT_OTP_IP_REQUEST_LIMIT: '10000',
      TRUSTED_CONTACT_OTP_VERIFY_IP_LIMIT: '10000',
    });
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        PrismaModule,
        RedisModule,
        AuthModule,
        TrustedContactsModule,
        TrustedContactAuthModule,
        TrustedContactPortalModule,
      ],
    })
      .overrideProvider(EmailProvider)
      .useValue(inbox)
      .overrideProvider(SmsSender)
      .useValue({ name: 'fake', send: vi.fn() })
      .overrideProvider(SmsVerification)
      .useValue({ name: 'fake', send: vi.fn(), check: vi.fn() })
      .overrideProvider(TrustedContactOtpDelivery)
      .useValue({ sendOtp: async (i: OtpDeliveryInput) => void otps.push(i) })
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app, new session.MemoryStore());
    await app.init();
    prisma = app.get(PrismaService);
    deathQueue = new Queue(deathQueueName, { connection: { url: process.env.REDIS_URL! } });

    for (const [email, contacts] of [
      [ANN, ['dora', 'eve']],
      [BEN, ['dora', 'gus']],
    ] as const) {
      await http().post(api('/auth/register')).send({ email, password, firstName: 'Fictional', lastName: 'Owner' }).expect(202).then(() => verifyEmail(email));
      const agent = request.agent(app.getHttpServer());
      await agent.post(api('/auth/login')).send({ email, password }).expect(200);
      owners[email] = agent;
      for (const name of contacts) {
        tc[`${email}:${name}`] = (
          await agent.post(api('/trusted-contacts')).send({ firstName: name, email: at(name) }).expect(201)
        ).body.id;
      }
    }
    // Sessions and a code issued while every relationship still authorized.
    early.dora = await signIn(DORA);
    early.eve = await signIn(EVE);
    eveEarly = { challengeId: (await requestOtp(EVE)).challengeId, code: codeFor(EVE)! };

    // Dora's newest invitation email is Ben's; decline Ann's (the first one).
    const doraAnn = /token=([A-Za-z0-9_-]{43})/.exec(inbox.to(DORA, 'trusted-contact-invitation')[0].text)![1];
    await http().post(api('/trusted-contact/invitation/decline')).send({ token: doraAnn }).expect(200);
    await decline(EVE);
    await decline(GUS);
    // Ben resends to Gus but the email fails: the new link is CANCELLED.
    inbox.failNextFor(GUS, 1, 'provider_down', false);
    await owners[BEN].post(api(`/trusted-contacts/${tc[`${BEN}:gus`]}/invitation`)).send({}).expect(503);
  });

  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { email: { in: [ANN, BEN] } } });
    await deathQueue?.obliterate({ force: true });
    await deathQueue?.close();
    await app?.close();
  });

  it('the Customer sees DECLINED; the invitation rows are the documented states', async () => {
    const view = await owners[ANN].get(api(`/trusted-contacts/${tc[`${ANN}:dora`]}`)).expect(200);
    expect(view.body.invitation.status).toBe('DECLINED');
    const gus = await prisma.trustedContactInvitation.findMany({
      where: { trustedContactId: tc[`${BEN}:gus`] },
      orderBy: { createdAt: 'asc' },
      select: { status: true },
    });
    expect(gus.map((g) => g.status)).toEqual(['DECLINED', 'CANCELLED']);
  });

  it('a decliner with no other relationship: no code, same 202 body as an unknown email', async () => {
    const declined = await requestOtp(EVE);
    const unknown = await requestOtp(at('nobody'));
    expect(declined.delivered).toBe(false);
    expect(declined.message).toBe(TRUSTED_CONTACT_OTP_REQUESTED);
    expect(Object.keys(declined).sort()).toEqual(Object.keys(unknown).sort());
    expect(declined.message).toBe(unknown.message);
  });

  it('a code issued before the decline no longer signs in', async () => {
    const res = await verifyOtp(request.agent(app.getHttpServer()), eveEarly.challengeId, eveEarly.code).expect(401);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('a session from before the decline keeps no authority: empty list, 404 like a foreign id', async () => {
    const eveAnn = tc[`${ANN}:eve`];
    expect(await accountIds(early.eve)).toEqual([]);
    const foreign = await early.eve.get(api(`/trusted-contact/accounts/${randomUUID()}/death-verification`)).expect(404);
    for (const res of [
      await early.eve.get(api(`/trusted-contact/accounts/${eveAnn}/death-verification`)),
      await report(early.eve, eveAnn),
      await early.eve
        .post(api(`/trusted-contact/accounts/${eveAnn}/death-verification/evidence/upload-url`))
        .send({ originalFileName: 'x.pdf', mimeType: 'application/pdf', sizeBytes: 10 }),
      await early.eve.get(api(`/trusted-contact/accounts/${eveAnn}/death-verification/evidence`)),
    ]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual(foreign.body);
      expect(res.body.message).toBe(ACCOUNT_NOT_FOUND);
    }
    expect(await sideEffects(ANN)).toEqual(NONE);
  });

  it('a person linked to two Customers loses only the declined one (old session and a new sign-in)', async () => {
    const fresh = await signIn(DORA); // still eligible through Ben
    for (const agent of [early.dora, fresh]) {
      expect(await accountIds(agent)).toEqual([tc[`${BEN}:dora`]]);
      await agent.get(api(`/trusted-contact/accounts/${tc[`${ANN}:dora`]}/death-verification`)).expect(404);
      expect((await report(agent, tc[`${ANN}:dora`])).status).toBe(404);
      await agent.get(api(`/trusted-contact/accounts/${tc[`${BEN}:dora`]}/death-verification`)).expect(200);
    }
    expect(await sideEffects(ANN)).toEqual(NONE);
    expect(await queuedJobs()).toBe(0);
  });

  it('a failed resend does not restore a decliner', async () => {
    expect((await requestOtp(GUS)).delivered).toBe(false);
  });

  it('confirmation sizing ignores decliners (failed resend included): the other contact alone suffices', async () => {
    const res = await report(early.dora, tc[`${BEN}:dora`]).expect(201);
    const kase = await prisma.deathVerificationCase.findUniqueOrThrow({
      where: { id: res.body.caseId },
      select: { requiredConfirmations: true, _count: { select: { reports: true } } },
    });
    expect(kase).toEqual({ requiredConfirmations: 1, _count: { reports: 1 } });
    // One case, one report, one safeguard job for Ben; still nothing for Ann.
    expect(await sideEffects(BEN)).toEqual({ cases: 1, reports: 1, evidence: 0 });
    expect(await sideEffects(ANN)).toEqual(NONE);
  });

  it('the Customer re-invites and the contact accepts: that relationship authorizes again', async () => {
    await owners[ANN].post(api(`/trusted-contacts/${tc[`${ANN}:eve`]}/invitation`)).send({}).expect(200);
    await http().post(api('/trusted-contact/invitation/accept')).send({ token: token(EVE) }).expect(200);
    const agent = await signIn(EVE);
    expect(await accountIds(agent)).toEqual([tc[`${ANN}:eve`]]);
    await agent.get(api(`/trusted-contact/accounts/${tc[`${ANN}:eve`]}/death-verification`)).expect(200);
  });
});
