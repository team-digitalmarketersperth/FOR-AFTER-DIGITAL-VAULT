import { ConfigModule } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Queue } from 'bullmq';
import session from 'express-session';
import request from 'supertest';
import { FakeEmailProvider } from './fake-email.js';
import { verifyEmail } from './verify-email.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { configureApp } from '../src/config/app.setup.js';
import { DeathVerificationService } from '../src/death-verification/death-verification.service.js';
import { EmailProvider } from '../src/email/email-provider.js';
import type { OtpDeliveryInput } from '../src/otp-auth/otp-auth.service.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RedisModule } from '../src/redis/redis.module.js';
import { RedisService } from '../src/redis/redis.service.js';
import { SmsSender } from '../src/sms/sms-sender.js';
import { SmsVerification } from '../src/sms/sms-verification.js';
import { TrustedContactAuthModule } from '../src/trusted-contact-auth/trusted-contact-auth.module.js';
import { TrustedContactOtpDelivery } from '../src/trusted-contact-auth/trusted-contact-auth.service.js';
import { TrustedContactPortalModule } from '../src/trusted-contact-portal/trusted-contact-portal.module.js';
import { TrustedContactsModule } from '../src/trusted-contacts/trusted-contacts.module.js';
import { revisionOf } from './revision.js';

// Approved Trusted Contact consent rules (Step 1, section C): a decline
// persists for the Customer-contact relationship until that person accepts an
// invitation issued after it; resends, failed sends and address edits change
// nothing; old links, codes and sessions cannot bypass it; the admin sees a
// later decline and an unreachable requirement but nothing is decided for
// them. Real HTTP, PostgreSQL row locks and Redis; fake email, OTP delivery and
// SMS. Raised for this file only: the OTP per-IP limits (loopback) and the
// per-address request limit, so a code that is not sent means "no authority",
// never "rate-limited"; this file's route throttle counters are reset between
// steps (the invitation routes allow 10 a minute per IP).
// Fictional people only; the Customers (and so every row) are deleted.
describe('Trusted Contact consent rules (Step 1, e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let deathQueue: Queue;
  const run = Date.now();
  const at = (n: string) => `consent.${n}.${run}@example.test`;
  const mobileOf = (n: number) => `+614${n}${String(run).slice(-7)}`;
  const password = 'StrongPassword123!';
  const deathQueueName = `test-consent-death-${run}`;
  const inbox = new FakeEmailProvider();
  const otps: OtpDeliveryInput[] = [];
  const texts: { to: string; body: string }[] = [];
  const verifySend = vi.fn(async () => undefined);
  const api = (p: string) => `/api/v1${p}`;
  const http = () => request(app.getHttpServer());
  type Agent = ReturnType<typeof request.agent>;
  const customers: string[] = [];

  const customer = async (name: string) => {
    const email = at(name);
    customers.push(email);
    await http().post(api('/auth/register')).send({ email, password, firstName: name, lastName: 'Test' }).expect(202);
    await verifyEmail(email);
    const agent = request.agent(app.getHttpServer());
    await agent.post(api('/auth/login')).send({ email, password }).expect(200);
    return agent;
  };
  const addContact = async (owner: Agent, body: Record<string, string>) =>
    (await owner.post(api('/trusted-contacts')).send(body).expect(201)).body.id as string;
  const view = async (owner: Agent, id: string) => (await owner.get(api(`/trusted-contacts/${id}`)).expect(200)).body;
  const emailToken = (email: string) =>
    /token=([A-Za-z0-9_-]{43})/.exec(inbox.to(email, 'trusted-contact-invitation').at(-1)!.text)![1];
  const smsToken = (mobile: string) => /token=([A-Za-z0-9_-]{43})/.exec(texts.filter((t) => t.to === mobile).at(-1)!.body)![1];
  const answer = (token: string, a: 'accept' | 'decline') =>
    http().post(api(`/trusted-contact/invitation/${a}`)).send({ token });
  // Test-only clock: this file resends more than the real 3-per-hour cap, so
  // each send first moves the contact's earlier rows 2 hours back (order kept).
  const resend = async (owner: Agent, id: string, channel: 'EMAIL' | 'SMS' = 'EMAIL') => {
    await prisma.$executeRaw`UPDATE "TrustedContactInvitation" SET "createdAt" = "createdAt" - interval '2 hours'
      WHERE "trustedContactId" = ${id}::uuid`;
    return owner.post(api(`/trusted-contacts/${id}/invitation`)).send({ channel });
  };
  const delivered = async (email: string) => {
    const before = otps.length;
    const res = await http().post(api('/trusted-contact-auth/request-otp')).send({ email }).expect(202);
    return { challengeId: res.body.challengeId as string, sent: otps.slice(before).some((o) => o.email === email) };
  };
  const signIn = async (email: string) => {
    const { challengeId, sent } = await delivered(email);
    expect(sent).toBe(true);
    const agent = request.agent(app.getHttpServer());
    await agent
      .post(api('/trusted-contact-auth/verify-otp'))
      .send({ challengeId, code: otps.findLast((o) => o.email === email)!.code })
      .expect(200);
    return agent;
  };
  const accounts = async (agent: Agent) =>
    ((await agent.get(api('/trusted-contact/accounts')).expect(200)).body as { trustedContactId: string }[]).map(
      (a) => a.trustedContactId,
    );
  const report = (agent: Agent, id: string) =>
    agent.post(api(`/trusted-contact/accounts/${id}/death-reports`)).send({ confirmReport: true });
  const resetThrottle = async () => {
    const redis = app.get(RedisService).client;
    for (const key of await redis.keys(`${process.env.THROTTLE_KEY_PREFIX}*`)) await redis.del(key);
  };
  const declinedAt = async (id: string) =>
    (await prisma.trustedContact.findUniqueOrThrow({ where: { id }, select: { declinedAt: true } })).declinedAt;

  beforeAll(async () => {
    Object.assign(process.env, {
      DEATH_VERIFICATION_QUEUE_NAME: deathQueueName,
      TRUSTED_CONTACT_OTP_IP_REQUEST_LIMIT: '10000',
      TRUSTED_CONTACT_OTP_VERIFY_IP_LIMIT: '10000',
      TRUSTED_CONTACT_OTP_REQUEST_LIMIT: '10000',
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
      .useValue({ name: 'fake', send: async (m: { to: string; body: string }) => void texts.push(m) })
      .overrideProvider(SmsVerification)
      .useValue({ name: 'fake', send: verifySend, check: vi.fn(async () => false) })
      .overrideProvider(TrustedContactOtpDelivery)
      .useValue({ sendOtp: async (i: OtpDeliveryInput) => void otps.push(i) })
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app, new session.MemoryStore());
    await app.init();
    prisma = app.get(PrismaService);
    deathQueue = new Queue(deathQueueName, { connection: { url: process.env.REDIS_URL! } });
  });

  beforeEach(() => resetThrottle());

  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { email: { in: customers } } });
    await deathQueue?.obliterate({ force: true });
    await deathQueue?.close();
    await app?.close();
  });

  describe('an email-only contact', () => {
    let kim: Agent;
    let emma: string;
    let early: Agent;
    let firstLink: string;
    const EMMA = at('emma');

    beforeAll(async () => {
      kim = await customer('kim');
      emma = await addContact(kim, { firstName: 'Emma', email: EMMA });
      early = await signIn(EMMA); // a session from before the decline
      firstLink = emailToken(EMMA);
      await answer(firstLink, 'decline').expect(200);
    });

    it('a resend does not restore authority; the Customer sees "awaiting acceptance", not "not sent"', async () => {
      expect((await resend(kim, emma)).status).toBe(200);
      expect((await delivered(EMMA)).sent).toBe(false);
      expect(await accounts(early)).toEqual([]);
      const v = await view(kim, emma);
      expect(v.invitation.status).toBe('PENDING');
      expect(v.readiness).toMatchObject({ status: 'INVITATION_PENDING', reason: 'DECLINED', canAct: false });
      expect(v).not.toHaveProperty('declinedAt');
    });

    it('a failed resend is reported as a failed send, and the decline still stands', async () => {
      inbox.failNextFor(EMMA, 1, 'provider_down', false);
      expect((await resend(kim, emma)).status).toBe(503);
      const v = await view(kim, emma);
      expect(v.invitation.status).toBe('SEND_FAILED');
      expect(v.readiness).toMatchObject({ status: 'ACTION_NEEDED', reason: 'DECLINED', canAct: false });
      expect(await declinedAt(emma)).not.toBeNull();
    });

    it('editing the email does not clear the decline: the new address cannot sign in or report', async () => {
      const NEW = at('emma.new');
      await kim.patch(api(`/trusted-contacts/${emma}`)).send({ baseRevision: await revisionOf(`/trusted-contacts/${emma}`), email: NEW }).expect(200);
      expect((await delivered(NEW)).sent).toBe(false);
      expect((await view(kim, emma)).readiness).toMatchObject({ reason: 'DECLINED', canAct: false });
      // And back again: still declined.
      await kim.patch(api(`/trusted-contacts/${emma}`)).send({ baseRevision: await revisionOf(`/trusted-contacts/${emma}`), email: EMMA }).expect(200);
      expect((await delivered(EMMA)).sent).toBe(false);
      expect((await report(early, emma)).status).toBe(404);
      expect(await prisma.deathVerificationCase.count({ where: { owner: { email: at('kim') } } })).toBe(0);
    });

    it('old links cannot bypass it: the declined link and a superseded link accept nothing', async () => {
      expect((await resend(kim, emma)).status).toBe(200);
      const superseded = emailToken(EMMA);
      expect((await resend(kim, emma)).status).toBe(200); // cancels `superseded`
      expect((await answer(firstLink, 'accept').expect(200)).body.status).toBe('DECLINED');
      expect((await answer(superseded, 'accept').expect(200)).body.status).toBe('CANCELLED');
      expect(await declinedAt(emma)).not.toBeNull();
      expect((await delivered(EMMA)).sent).toBe(false);
    });

    it('only accepting a fresh valid invitation restores the relationship (old session included)', async () => {
      await answer(emailToken(EMMA), 'accept').expect(200);
      expect(await declinedAt(emma)).toBeNull();
      expect((await view(kim, emma)).readiness).toMatchObject({ status: 'READY', reason: null, canAct: true });
      expect(await accounts(await signIn(EMMA))).toEqual([emma]);
      expect(await accounts(early)).toEqual([emma]);
    });
  });

  describe('a mobile-only contact (SMS invitation and SMS sign-in)', () => {
    let leo: Agent;
    let mia: string;
    const MIA = mobileOf(1);
    const requestSms = (mobile: string) =>
      http().post(api('/trusted-contact-auth/request-sms-otp')).send({ mobile }).expect(202);
    const verifyCalledFor = async (mobile: string) => {
      verifySend.mockClear();
      await requestSms(mobile);
      await new Promise((r) => setImmediate(r));
      return verifySend.mock.calls.some((c) => (c as unknown[])[0] === mobile);
    };

    beforeAll(async () => {
      leo = await customer('leo');
      mia = await addContact(leo, { firstName: 'Mia', mobile: MIA });
    });

    it('before any answer the relationship is eligible (never-declined behaviour unchanged)', async () => {
      expect(await verifyCalledFor(MIA)).toBe(true);
    });

    it('declining by SMS ends sign-in; a resend or a new mobile does not restore it', async () => {
      expect((await resend(leo, mia, 'SMS')).status).toBe(200);
      await answer(smsToken(MIA), 'decline').expect(200);
      expect(await verifyCalledFor(MIA)).toBe(false);
      expect((await resend(leo, mia, 'SMS')).status).toBe(200);
      expect(await verifyCalledFor(MIA)).toBe(false);
      const NEW = mobileOf(2);
      await leo.patch(api(`/trusted-contacts/${mia}`)).send({ baseRevision: await revisionOf(`/trusted-contacts/${mia}`), mobile: NEW }).expect(200);
      expect(await verifyCalledFor(NEW)).toBe(false);
      expect((await view(leo, mia)).readiness).toMatchObject({ reason: 'DECLINED', canAct: false });
      // A fresh SMS invitation to the new number, accepted: eligible again.
      expect((await resend(leo, mia, 'SMS')).status).toBe(200);
      await answer(smsToken(NEW), 'accept').expect(200);
      expect(await verifyCalledFor(NEW)).toBe(true);
    });
  });

  describe('races (real transactions under the Customer lock)', () => {
    let nia: Agent;
    let ola: string;
    const OLA = at('ola');

    beforeAll(async () => {
      nia = await customer('nia');
      ola = await addContact(nia, { firstName: 'Ola', email: OLA });
    });

    // An accepted relationship cannot be re-invited (409), so each round moves
    // the contact to a fresh address first (never clears a decline).
    const freshAddress = async (n: string) => {
      const email = at(`ola.${n}`);
      await nia.patch(api(`/trusted-contacts/${ola}`)).send({ baseRevision: await revisionOf(`/trusted-contacts/${ola}`), email }).expect(200);
      return email;
    };

    it('accept and decline of one link at once: exactly one wins and the stored consent matches it', async () => {
      for (let i = 0; i < 4; i++) {
        await resetThrottle();
        const to = i ? await freshAddress(`a${i}`) : OLA;
        if (i) expect((await resend(nia, ola)).status).toBe(200);
        const token = emailToken(to);
        const [a, d] = await Promise.all([answer(token, 'accept'), answer(token, 'decline')]);
        expect([a.status, d.status]).toEqual([200, 200]);
        expect(a.body.status).toBe(d.body.status); // both report the single committed answer
        const row = await prisma.trustedContactInvitation.findFirstOrThrow({
          where: { trustedContactId: ola },
          orderBy: { createdAt: 'desc' },
          select: { status: true },
        });
        expect(row.status).toBe(a.body.status);
        expect((await declinedAt(ola)) !== null).toBe(row.status === 'DECLINED');
      }
    });

    it('a resend racing the acceptance of the current link after a decline: never "accepted but still declined"', async () => {
      for (let i = 0; i < 4; i++) {
        await resetThrottle();
        const to = await freshAddress(`b${i}`);
        expect((await resend(nia, ola)).status).toBe(200);
        await answer(emailToken(to), 'decline').expect(200);
        expect((await resend(nia, ola)).status).toBe(200);
        const token = emailToken(to);
        const [acc, again] = await Promise.all([answer(token, 'accept'), resend(nia, ola)]);
        const accepted = acc.body.status === 'ACCEPTED';
        // Either order is valid; the second request sees the first one's commit.
        expect(again.status).toBe(accepted ? 409 : 200);
        expect(await declinedAt(ola)).toEqual(accepted ? null : expect.any(Date));
        expect((await delivered(to)).sent).toBe(accepted);
      }
    });
  });

  describe('death reports, the snapshot and the admin review', () => {
    let sam: Agent;
    let tom: string;
    let uma: string;
    let caseId: string;
    const TOM = at('tom');
    const UMA = at('uma');
    const admin = () => app.get(DeathVerificationService, { strict: false }).getForAdmin(caseId);

    beforeAll(async () => {
      sam = await customer('sam');
      tom = await addContact(sam, { firstName: 'Tom', email: TOM });
      uma = await addContact(sam, { firstName: 'Uma', email: UMA });
    });

    it('a decline racing a report commits wholly before or after it', async () => {
      const tomAgent = await signIn(TOM);
      const [rep] = await Promise.all([report(tomAgent, tom), answer(emailToken(TOM), 'decline')]);
      const reports = await prisma.deathReport.count({ where: { reportedByTrustedContactId: tom } });
      if (rep.status === 201) {
        caseId = rep.body.caseId;
        expect(reports).toBe(1);
      } else {
        expect(rep.status).toBe(404);
        expect(reports).toBe(0);
        expect(await prisma.deathVerificationCase.count({ where: { owner: { email: at('sam') } } })).toBe(0);
        // Deterministic from here: Tom accepts a fresh invitation and reports, then declines.
        expect((await resend(sam, tom)).status).toBe(200);
        await answer(emailToken(TOM), 'accept').expect(200);
        caseId = (await report(await signIn(TOM), tom).expect(201)).body.caseId;
        // An accepted contact gets no new link; a new address can be invited, and declined.
        await sam.patch(api(`/trusted-contacts/${tom}`)).send({ baseRevision: await revisionOf(`/trusted-contacts/${tom}`), email: at('tom.2') }).expect(200);
        expect((await resend(sam, tom)).status).toBe(200);
        await answer(emailToken(at('tom.2')), 'decline').expect(200);
      }
      expect(await declinedAt(tom)).not.toBeNull();
    });

    it('a later decline keeps the report counted and is flagged to the admin; nothing is decided', async () => {
      const kase = await admin();
      expect(kase.requiredConfirmations).toBe(2);
      expect(kase.receivedConfirmations).toBe(1);
      expect(kase.reports).toHaveLength(1);
      expect(kase.reports[0].reporterNowDeclined).toBe(true);
      expect(kase.reports[0].reporterDeclineTiming).toBe('AFTER_REPORT'); // Readiness F: recorded by respond()
      // Uma has not declined: the requirement can still be met.
      expect([kase.remainingEligibleReporters, kase.confirmationRequirementReachable]).toEqual([1, true]);
    });

    it('when the last other eligible person declines: unreachable is surfaced, the snapshot and status are kept', async () => {
      const before = await admin();
      await answer(emailToken(UMA), 'decline').expect(200);
      const kase = await admin();
      expect(kase.status).toBe(before.status);
      expect(kase.requiredConfirmations).toBe(2); // never lowered
      expect([kase.remainingEligibleReporters, kase.confirmationRequirementReachable]).toEqual([0, false]);
      // Re-accepting a fresh invitation makes it reachable again.
      expect((await resend(sam, uma)).status).toBe(200);
      await answer(emailToken(UMA), 'accept').expect(200);
      expect((await admin()).confirmationRequirementReachable).toBe(true);
    });
  });
});
