import { createHash } from 'node:crypto';
import { ConfigModule } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import session from 'express-session';
import request from 'supertest';
import { FakeEmailProvider } from './fake-email.js';
import { verifyEmail } from './verify-email.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { INVALID_CREDENTIALS, REGISTRATION_RECEIVED } from '../src/auth/auth.service.js';
import { configureApp } from '../src/config/app.setup.js';
import { EmailProvider } from '../src/email/email-provider.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RedisModule } from '../src/redis/redis.module.js';
import { RedisService } from '../src/redis/redis.service.js';

// PROD-006 (Step 1): registration never reveals whether an address has an
// account, never gives a session before the address is verified, and the
// "you already have an account" notice cannot be used to flood an inbox.
// Real HTTP, guards, PostgreSQL and Redis; fake email. Fictional people only.
describe('Registration does not enumerate accounts (PROD-006, e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const inbox = new FakeEmailProvider();
  const run = Date.now();
  const at = (n: string) => `reg.${n}.${run}@example.test`;
  const password = 'StrongPassword123!';
  const api = (p: string) => `/api/v1${p}`;
  const http = () => request(app.getHttpServer());
  const register = (email: string, pw = password) =>
    http().post(api('/auth/register')).send({ email, password: pw, firstName: 'Fictional', lastName: 'Test' });
  const login = (email: string, pw = password) => http().post(api('/auth/login')).send({ email, password: pw });
  const settle = () => new Promise((r) => setTimeout(r, 300));
  const resetThrottle = async () => {
    const redis = app.get(RedisService).client;
    for (const key of await redis.keys(`${process.env.THROTTLE_KEY_PREFIX}*`)) await redis.del(key);
  };
  const created: string[] = [];

  beforeAll(async () => {
    const ref = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, RedisModule, AuthModule],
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
    await prisma?.user.deleteMany({ where: { email: { in: created } } });
    // This file's once-a-day notice markers (keyed by the email's SHA-256).
    const redis = app?.get(RedisService).client;
    for (const email of created)
      await redis?.del(`for_after:account_exists_notice:${createHash('sha256').update(email).digest('hex')}`);
    await app?.close();
  });

  it('a new and an existing address get the same 202 body; neither gets a session', async () => {
    const OLD = at('old');
    const NEW = at('new');
    created.push(OLD, NEW);
    await register(OLD).expect(202);
    await verifyEmail(OLD);
    const existing = await register(OLD, 'Another-Password-456').expect(202);
    const fresh = await register(NEW).expect(202);
    expect(existing.body).toEqual({ message: REGISTRATION_RECEIVED });
    expect(fresh.body).toEqual(existing.body);
    expect(existing.headers['set-cookie']).toBeUndefined();
    expect(fresh.headers['set-cookie']).toBeUndefined();
    await settle();
    // The new address is asked to verify; the existing one is told, by email only, that it already has an account.
    expect(inbox.to(NEW, 'verify-email')).toHaveLength(1);
    expect(inbox.to(OLD, 'account-exists')).toHaveLength(1);
    expect(inbox.to(OLD, 'account-exists')[0].text).toContain('/reset-password?token=');
    // The duplicate registration changed nothing: the owner's password still works, the attacker's does not.
    await login(OLD).expect(200);
    await login(OLD, 'Another-Password-456').expect(401);
  });

  it('the notice is sent at most once a day per account, however often the address is registered', async () => {
    const AMY = at('amy');
    created.push(AMY);
    await register(AMY).expect(202);
    await verifyEmail(AMY);
    for (let i = 0; i < 4; i++) {
      await resetThrottle();
      await register(AMY).expect(202);
    }
    await settle();
    expect(inbox.to(AMY, 'account-exists')).toHaveLength(1);
  });

  it('concurrent registrations of one new address: one account, all answers identical, at most one notice', async () => {
    const RACE = at('race');
    created.push(RACE);
    const results = await Promise.all(Array.from({ length: 4 }, () => register(RACE)));
    expect(results.map((r) => r.status)).toEqual([202, 202, 202, 202]);
    expect(new Set(results.map((r) => JSON.stringify(r.body))).size).toBe(1);
    await settle();
    expect(await prisma.user.count({ where: { email: RACE } })).toBe(1);
    expect(inbox.to(RACE, 'verify-email')).toHaveLength(1);
    expect(inbox.to(RACE, 'account-exists').length).toBeLessThanOrEqual(1);
  });

  it('an unverified account: the right password gets the same 401 as a wrong one, no cookie, and a fresh link', async () => {
    const UNV = at('unverified');
    created.push(UNV);
    await register(UNV).expect(202);
    await settle();
    const wrong = await login(UNV, 'Wrong-Password-000').expect(401);
    const right = await login(UNV).expect(401);
    const unknown = await login(at('nobody')).expect(401);
    expect(right.body).toEqual(wrong.body);
    expect(right.body).toEqual(unknown.body);
    expect(right.body.message).toBe(INVALID_CREDENTIALS);
    expect(right.headers['set-cookie']).toBeUndefined();
    await settle();
    expect(inbox.to(UNV, 'verify-email')).toHaveLength(2);
  });

  it('recovery is preserved: a password reset proves the address, so the account can then sign in', async () => {
    const REC = at('recover');
    created.push(REC);
    await register(REC).expect(202);
    await http().post(api('/auth/forgot-password')).send({ email: REC }).expect(202);
    await settle();
    const token = /token=([A-Za-z0-9_-]{43})/.exec(inbox.to(REC, 'reset-password').at(-1)!.text)![1];
    await http().post(api('/auth/reset-password')).send({ token, newPassword: 'Recovered-Password-789' }).expect(200);
    await login(REC, 'Recovered-Password-789').expect(200);
    // The earlier verification link was voided by the reset (it can no longer be replayed).
    const verify = /token=([A-Za-z0-9_-]{43})/.exec(inbox.to(REC, 'verify-email')[0].text)![1];
    await http().post(api('/auth/verify-email')).send({ token: verify }).expect(400);
  });

  it('an admin address gets the same 202 and no notice (admins are not self-registered)', async () => {
    const ADM = at('admin');
    created.push(ADM);
    await register(ADM).expect(202);
    await verifyEmail(ADM);
    await prisma.user.update({ where: { email: ADM }, data: { role: 'ADMIN' } });
    const res = await register(ADM).expect(202);
    expect(res.body).toEqual({ message: REGISTRATION_RECEIVED });
    await settle();
    expect(inbox.to(ADM, 'account-exists')).toHaveLength(0);
  });
});
