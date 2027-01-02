import { ConfigModule } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import session from 'express-session';
import request from 'supertest';
import { FakeEmailProvider } from './fake-email.js';
import { verifyEmail } from './verify-email.js';
import { reasonSql } from '../src/announcements/announcement-audience.service.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { REGISTRATION_RECEIVED } from '../src/auth/auth.service.js';
import { CommunicationsModule } from '../src/communications/communications.module.js';
import { emailHash, signUnsubscribe } from '../src/communications/communications.service.js';
import { configureApp } from '../src/config/app.setup.js';
import { EmailProvider } from '../src/email/email-provider.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RedisModule } from '../src/redis/redis.module.js';
import { RedisService } from '../src/redis/redis.service.js';

// Marketing consent given on the sign-up form, through its whole life: recorded once with its evidence, kept across
// sign-ins, withdrawn, given again, and never granted for (or back to) someone who did not choose it.
// Real HTTP, guards, PostgreSQL and Redis; fake email. Fictional people only.
describe('Marketing consent at registration (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const inbox = new FakeEmailProvider();
  const run = Date.now();
  const password = 'StrongPassword123!';
  const PREFS = '/api/v1/users/me/communication-preferences';
  // What the sign-up form sends when the box is ticked.
  const TICKED = { productNews: true, productNewsWording: 'product-news-v2' };
  const used: string[] = [];
  const at = (n: string) => {
    const email = `consent.${n}.${run}@example.test`;
    used.push(email);
    return email;
  };
  const http = () => request(app.getHttpServer());
  const post = (p: string, body: object) => http().post(`/api/v1${p}`).send(body);
  const register = (email: string, extra: object = {}) =>
    post('/auth/register', { email, password, firstName: 'Fictional', lastName: 'Test', ...extra });
  const signIn = async (email: string, pw = password) => {
    const agent = request.agent(app.getHttpServer());
    await agent.post('/api/v1/auth/login').send({ email, password: pw }).expect(200);
    return agent;
  };
  const row = (email: string) => prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true, marketingConsentAt: true } });
  const history = async (email: string) =>
    (
      await prisma.auditLog.findMany({
        where: { subjectId: (await row(email)).id, eventType: { in: ['MARKETING_CONSENT_GRANTED', 'MARKETING_CONSENT_WITHDRAWN'] } },
        orderBy: { createdAt: 'asc' },
      })
    ).map((e) => `${e.eventType.replace('MARKETING_CONSENT_', '')} ${(e.metadata as { source: string }).source}`);
  const wordings = async (email: string) =>
    (
      await prisma.auditLog.findMany({
        where: { subjectId: (await row(email)).id, eventType: { in: ['MARKETING_CONSENT_GRANTED', 'MARKETING_CONSENT_WITHDRAWN'] } },
        orderBy: { createdAt: 'asc' },
      })
    ).map((e) => (e.metadata as { wording?: string }).wording);
  /** The one rule every marketing audience and send uses. */
  const audience = async (email: string) =>
    (await prisma.$queryRaw<{ reason: string }[]>(Prisma.sql`SELECT ${reasonSql()} AS reason FROM "User" u WHERE u.email = ${email}`))[0]!.reason;
  const settle = () => new Promise((r) => setTimeout(r, 300));
  const resetThrottle = async () => {
    const redis = app.get(RedisService).client;
    for (const key of await redis.keys(`${process.env.THROTTLE_KEY_PREFIX}*`)) await redis.del(key);
  };

  beforeAll(async () => {
    const ref = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, RedisModule, AuthModule, CommunicationsModule],
    })
      .overrideProvider(EmailProvider)
      .useValue(inbox)
      .compile();
    app = ref.createNestApplication<NestExpressApplication>();
    configureApp(app, new session.MemoryStore());
    await app.init();
    prisma = app.get(PrismaService);
  });
  beforeEach(() => resetThrottle());
  afterAll(async () => {
    await prisma?.emailSuppression.deleteMany({ where: { emailHash: { in: used.map(emailHash) } } });
    await prisma?.user.deleteMany({ where: { email: { in: used } } });
    await app?.close();
  });

  it('ticked: on from the first sign-in, recorded once with its evidence, and only mailable once the address is verified', async () => {
    const email = at('yes');
    expect((await register(email, TICKED).expect(202)).body).toEqual({ message: REGISTRATION_RECEIVED });
    expect(await audience(email)).toBe('email_not_verified');
    await verifyEmail(email);
    expect(await audience(email)).toBe('pass');
    const first = (await (await signIn(email)).get(PREFS).expect(200)).body;
    expect(first).toEqual({ productNews: true, since: (await row(email)).marketingConsentAt!.toISOString() });
    // Another device, later: the same saved choice, not a new one.
    expect((await (await signIn(email)).get(PREFS).expect(200)).body).toEqual(first);
    const [audit, ...more] = await prisma.auditLog.findMany({ where: { subjectId: (await row(email)).id, eventType: 'MARKETING_CONSENT_GRANTED' } });
    expect(more).toEqual([]);
    expect(audit).toMatchObject({ actorType: 'CUSTOMER', metadata: { source: 'registration', wording: 'product-news-v2' } });
    expect(JSON.stringify(audit)).not.toContain('@');
  });

  it.each([
    ['absent', {}],
    ['unticked', { productNews: false }],
  ])('%s: the account is created, the preference is off, nothing is recorded', async (name, extra) => {
    const email = at(name);
    await register(email, extra).expect(202);
    await verifyEmail(email);
    expect((await (await signIn(email)).get(PREFS).expect(200)).body).toEqual({ productNews: false, since: null });
    expect(await history(email)).toEqual([]);
    expect(await audience(email)).toBe('no_consent');
  });

  it('only a real boolean counts, and signed-out requests never reach the preference', async () => {
    const email = at('invalid');
    for (const productNews of ['true', 1, 'on']) await register(email, { productNews }).expect(400);
    await register(email, { marketingConsentAt: new Date().toISOString() }).expect(400);
    expect(await prisma.user.count({ where: { email } })).toBe(0);
    await http().get(PREFS).expect(401);
    await http().put(PREFS).send({ productNews: true }).expect(401);
  });

  it('withdrawing stays withdrawn through sign-in and a repeated sign-up; service email still goes out; opting in again is explicit', async () => {
    const email = at('life');
    await register(email, TICKED).expect(202);
    await verifyEmail(email);
    const agent = await signIn(email);
    await agent.put(PREFS).send({ productNews: false }).expect(200);
    await register(email, TICKED).expect(202); // anyone can send this: it must not opt them back in
    await agent.patch('/api/v1/users/me').send({ firstName: 'New', lastName: 'Name' }).expect(200);
    expect((await (await signIn(email)).get(PREFS).expect(200)).body).toEqual({ productNews: false, since: null });
    expect(await audience(email)).toBe('no_consent');

    await agent.put(PREFS).send({ productNews: true }).expect(200);
    expect(await audience(email)).toBe('pass');
    const token = signUnsubscribe((await row(email)).id, emailHash(email), process.env.SESSION_SECRET!);
    await post('/communications/unsubscribe', { token }).expect(200);
    await resetThrottle();
    await register(email, TICKED).expect(202);
    expect((await (await signIn(email)).get(PREFS).expect(200)).body.productNews).toBe(false);
    expect(await audience(email)).toBe('suppressed');

    // Unsubscribed and suppressed, yet password reset still arrives.
    await post('/auth/forgot-password', { email }).expect(202);
    await settle();
    expect(inbox.to(email, 'reset-password')).toHaveLength(1);

    await agent.put(PREFS).send({ productNews: true }).expect(200);
    expect(await audience(email)).toBe('pass');
    expect(await history(email)).toEqual([
      'GRANTED registration',
      'WITHDRAWN account_settings',
      'GRANTED account_settings',
      'WITHDRAWN unsubscribe_link',
      'GRANTED account_settings',
    ]);
  });

  it('an unticked repeat of a sign-up does not change an existing choice', async () => {
    const email = at('keep');
    await register(email, TICKED).expect(202);
    await verifyEmail(email);
    const before = await row(email);
    await register(email, { productNews: false }).expect(202);
    expect(await row(email)).toEqual(before);
  });

  it('simultaneous sign-ups and simultaneous switches each record one consent', async () => {
    const email = at('race');
    await Promise.all(Array.from({ length: 4 }, () => register(email, TICKED).expect(202)));
    expect(await history(email)).toEqual(['GRANTED registration']);
    await verifyEmail(email);
    const agent = await signIn(email);
    await Promise.all(Array.from({ length: 4 }, () => agent.put(PREFS).send({ productNews: false }).expect(200)));
    expect(await history(email)).toEqual(['GRANTED registration', 'WITHDRAWN account_settings']);
  });

  it('records the wording the page showed: v1 when a page names no version, the named version otherwise, never an unknown one', async () => {
    const email = at('wording');
    await register(email).expect(202); // the sign-up form before the box existed
    await verifyEmail(email);
    const agent = await signIn(email);
    const set = (body: object) => agent.put(PREFS).send(body);
    await set({ productNews: true }).expect(200); // Account settings before v2, or a cached copy of it
    // Already on: seeing the newer wording does not upgrade the older consent.
    const since = (await row(email)).marketingConsentAt;
    await set(TICKED).expect(200);
    expect((await row(email)).marketingConsentAt).toEqual(since);
    expect(await wordings(email)).toEqual(['product-news-v1']);
    await set({ productNews: false }).expect(200);
    await set({ productNews: true, productNewsWording: null }).expect(200);
    await set({ productNews: false, productNewsWording: 'product-news-v2' }).expect(200);
    await resetThrottle();
    await set(TICKED).expect(200);
    const token = signUnsubscribe((await row(email)).id, emailHash(email), process.env.SESSION_SECRET!);
    await post('/communications/unsubscribe', { token }).expect(200);
    // The unsubscribe link shows no consent wording, so its row names none.
    const recorded = ['product-news-v1', 'product-news-v1', 'product-news-v1', 'product-news-v2', 'product-news-v2', undefined];
    expect(await wordings(email)).toEqual(recorded);

    for (const productNewsWording of ['product-news-v3', 'Send me everything', '', 2, ['product-news-v2']]) {
      await set({ productNews: true, productNewsWording }).expect(400);
    }
    expect((await row(email)).marketingConsentAt).toBeNull();
    expect(await wordings(email)).toEqual(recorded);
  });

  it('a ticked sign-up must name the wording the form showed; v1 never had a sign-up form', async () => {
    const email = at('signup-wording');
    for (const extra of [{}, { productNewsWording: null }, { productNewsWording: 'product-news-v1' }, { productNewsWording: 'product-news-v9' }]) {
      await register(email, { productNews: true, ...extra }).expect(400);
    }
    expect(await prisma.user.count({ where: { email } })).toBe(0);
    await resetThrottle();
    await register(email, { productNews: false, productNewsWording: 'product-news-v2' }).expect(202);
    expect((await row(email)).marketingConsentAt).toBeNull();
    expect(await history(email)).toEqual([]);
  });

  it('old and new pages switching on together record one consent, under the wording of one of them', async () => {
    const email = at('mixed-race');
    await register(email).expect(202);
    await verifyEmail(email);
    const agent = await signIn(email);
    await Promise.all([{ productNews: true }, TICKED, { productNews: true }, TICKED].map((b) => agent.put(PREFS).send(b).expect(200)));
    const recorded = await wordings(email);
    expect(recorded).toHaveLength(1);
    expect(['product-news-v1', 'product-news-v2']).toContain(recorded[0]);
  });

  it.each(['UNSUBSCRIBED', 'HARD_BOUNCE', 'COMPLAINT'] as const)('an address already on the never-email list (%s) is not opted back in by a sign-up', async (reason) => {
    const email = at(`listed-${reason.toLowerCase()}`);
    await prisma.emailSuppression.create({ data: { emailHash: emailHash(email), reason } });
    await register(email, TICKED).expect(202);
    expect((await row(email)).marketingConsentAt).toBeNull();
    expect(await history(email)).toEqual([]);
    expect(await prisma.emailSuppression.findUnique({ where: { emailHash: emailHash(email) } })).toMatchObject({ reason });
  });

  it('claiming an unverified account by password reset drops a tick someone else may have made; a later reset keeps the choice', async () => {
    const email = at('claimed');
    await register(email, TICKED).expect(202);
    const reset = async (newPassword: string) => {
      await post('/auth/forgot-password', { email }).expect(202);
      await settle();
      const token = /token=([A-Za-z0-9_-]{43})/.exec(inbox.to(email, 'reset-password').at(-1)!.text)![1];
      await post('/auth/reset-password', { token, newPassword }).expect(200);
    };
    await reset('Recovered-Password-789');
    const agent = await signIn(email, 'Recovered-Password-789');
    expect((await agent.get(PREFS).expect(200)).body.productNews).toBe(false);
    expect(await history(email)).toEqual(['GRANTED registration', 'WITHDRAWN unverified_registration_claimed']);

    await agent.put(PREFS).send({ productNews: true }).expect(200);
    await reset('Recovered-Password-790');
    expect((await (await signIn(email, 'Recovered-Password-790')).get(PREFS).expect(200)).body.productNews).toBe(true);
  });
});
