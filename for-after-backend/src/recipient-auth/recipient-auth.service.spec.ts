import { HttpException, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Request } from 'express';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { RedisService } from '../redis/redis.service.js';
import {
  INVALID_CODE,
  OTP_REQUESTED,
  RECIPIENT_SESSION_COOKIE,
  RecipientAuthService,
  SMS_OTP_REQUESTED,
  SMS_UNAVAILABLE,
} from './recipient-auth.service.js';
import { SmsVerificationError } from '../sms/sms-verification.js';
import type { EmailMessage, EmailProvider } from '../email/email-provider.js';
import {
  otpDeliveryFactory,
  type OtpDeliveryInput,
} from './recipient-otp-delivery.js';
import {
  readRecipientSessionId,
  RecipientSessionAuthGuard,
} from './recipient-session.guard.js';
import { SESSION_COOKIE } from '../config/app.setup.js';
import { fakeRedis } from '../../test/fake-redis.js';

const PEPPER = 'test-pepper-not-a-secret-000000000000';
const SOFIA = 'sofia@example.com';
const MAX = '+61400000123';
// The fake provider's only approved code; real codes live in Twilio.
const SMS_CODE = '123456';

const configOf = (env: Record<string, string | undefined>) =>
  new ConfigService({
    RECIPIENT_OTP_PEPPER: PEPPER,
    NODE_ENV: 'test',
    ...env,
  });

const setup = (
  env: Record<string, string | undefined> = {},
  { grants = 1 } = {},
) => {
  const redis = fakeRedis();
  const sent: OtpDeliveryInput[] = [];
  const delivery = {
    sendOtp: vi.fn(async (input: OtpDeliveryInput) => {
      sent.push(input);
    }),
  };
  const count = vi.fn().mockResolvedValue(grants);
  const prisma = { recipientMessageAccessGrant: { count } };
  const sms = {
    name: 'fake',
    send: vi.fn(async (_to: string) => undefined),
    check: vi.fn(async (_to: string, code: string) => code === SMS_CODE),
  };
  const service = new RecipientAuthService(
    prisma as unknown as PrismaService,
    { client: redis.client } as unknown as RedisService,
    delivery,
    configOf(env),
    sms,
  );
  const flush = () => new Promise((r) => setImmediate(r));
  // Request a code and return what the fake delivery captured.
  const request = async (email = SOFIA, ip = '1.1.1.1') => {
    const res = await service.requestOtp(email, ip);
    await flush();
    return { ...res, code: sent.at(-1)?.code };
  };
  return { service, redis, sent, delivery, count, request, sms, flush };
};

const wrongCode = (code: string) =>
  String((Number(code) + 1) % 1_000_000).padStart(6, '0');

describe('RecipientAuthService: request OTP', () => {
  it('returns the same generic body for known, unknown and grant-less emails', async () => {
    const known = setup();
    const unknown = setup({}, { grants: 0 });
    const a = await known.request();
    const b = await unknown.request('nobody@example.com');
    expect(a.message).toBe(OTP_REQUESTED);
    expect(Object.keys(a).sort()).toEqual(['challengeId', 'code', 'message']);
    expect(b.message).toBe(OTP_REQUESTED);
    expect(b.challengeId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.challengeId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Only the eligible email is actually sent a code.
    expect(known.sent).toHaveLength(1);
    expect(unknown.sent).toHaveLength(0);
  });

  it('checks eligibility against release grants for the given (normalized) email', async () => {
    const { count, request } = setup();
    await request(SOFIA);
    expect(count).toHaveBeenCalledWith({
      where: {
        recipientEmailNormalized: SOFIA,
        message: { status: { in: ['RELEASED', 'SCHEDULED'] }, deletedAt: null },
      },
      take: 1,
    });
  });

  it('sends a 6-digit code with the configured TTL', async () => {
    const { sent, request } = setup({ RECIPIENT_OTP_TTL_SECONDS: '120' });
    await request();
    expect(sent[0]).toEqual({
      email: SOFIA,
      code: expect.stringMatching(/^\d{6}$/),
      expiresInSeconds: 120,
    });
  });

  it('codes and ids come from node:crypto, never Math.random', () => {
    const source = readFileSync(
      new URL('../otp-auth/otp-auth.service.ts', import.meta.url),
      'utf8',
    );
    expect(source).toMatch(/randomInt\(0, 1_000_000\)/);
    expect(source).toMatch(/randomBytes\(32\)/);
    expect(source).not.toMatch(/Math\.random/);
  });

  it('stores only an HMAC of the code, with a Redis TTL', async () => {
    const { redis, request } = setup({ RECIPIENT_OTP_TTL_SECONDS: '120' });
    const { challengeId, code } = await request();
    const key = `for_after:recipient_otp:${challengeId}`;
    const stored = redis.store.get(key) as Record<string, string>;
    expect(JSON.stringify([...redis.store])).not.toContain(`"${code}"`);
    expect(stored.otpHash).toBe(
      crypto
        .createHmac('sha256', PEPPER)
        .update(`${challengeId}:${code}`)
        .digest('hex'),
    );
    expect(redis.ttl.get(key)).toBe(120_000);
  });

  it('challenge ids are random and unique', async () => {
    const { request } = setup();
    const ids = new Set<string>();
    for (let i = 0; i < 5; i++) ids.add((await request()).challengeId);
    expect(ids.size).toBe(5);
  });

  it('rate-limits per email (429) without revealing anything else', async () => {
    const { request } = setup({ RECIPIENT_OTP_REQUEST_LIMIT: '2' });
    await request(SOFIA, '1.1.1.1');
    await request(SOFIA, '2.2.2.2');
    const err = await request(SOFIA, '3.3.3.3').catch((e: unknown) => e);
    expect((err as HttpException).getStatus()).toBe(429);
    // A different email is unaffected.
    await expect(request('other@example.com', '4.4.4.4')).resolves.toBeTruthy();
  });

  it('rate-limits per IP across emails', async () => {
    const { request } = setup({ RECIPIENT_OTP_IP_REQUEST_LIMIT: '2' });
    await request('a@example.com');
    await request('b@example.com');
    await expect(request('c@example.com')).rejects.toBeInstanceOf(
      HttpException,
    );
  });

  it('rate-limit keys hold no email address', async () => {
    const { redis, request } = setup();
    await request();
    const rateKeys = [...redis.store.keys()].filter((k) =>
      k.includes('recipient_rl'),
    );
    expect(rateKeys).toHaveLength(2);
    expect(rateKeys.join()).not.toMatch(/@|1\.1\.1\.1/);
  });

  it('a delivery failure does not fail or change the response', async () => {
    const { service, delivery } = setup();
    delivery.sendOtp.mockRejectedValue(new Error('provider down'));
    await expect(service.requestOtp(SOFIA, 'ip')).resolves.toMatchObject({
      message: OTP_REQUESTED,
    });
  });
});

describe('RecipientAuthService: verify OTP', () => {
  it('a correct code creates a session and consumes the challenge', async () => {
    const { service, redis, request } = setup();
    const { challengeId, code } = await request();
    const { sessionId, principal } = await service.verifyOtp(
      challengeId,
      code!,
    );
    expect(principal).toEqual({ emailNormalized: SOFIA });
    expect(sessionId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(redis.store.has(`for_after:recipient_otp:${challengeId}`)).toBe(
      false,
    );
    // Reuse is rejected.
    await expect(service.verifyOtp(challengeId, code!)).rejects.toThrow(
      INVALID_CODE,
    );
  });

  it('a wrong code is rejected with the generic message', async () => {
    const { service, request } = setup();
    const { challengeId, code } = await request();
    await expect(
      service.verifyOtp(challengeId, wrongCode(code!)),
    ).rejects.toThrow(new UnauthorizedException(INVALID_CODE));
    // Still usable after one miss.
    await expect(service.verifyOtp(challengeId, code!)).resolves.toBeTruthy();
  });

  it('an expired challenge is rejected and leaves no stray key', async () => {
    const { service, redis, request } = setup({
      RECIPIENT_OTP_TTL_SECONDS: '60',
    });
    const { challengeId, code } = await request();
    redis.advance(60_001);
    await expect(service.verifyOtp(challengeId, code!)).rejects.toThrow(
      INVALID_CODE,
    );
    expect(redis.store.has(`for_after:recipient_otp:${challengeId}`)).toBe(
      false,
    );
  });

  it('unknown challenge ids are rejected the same way', async () => {
    const { service } = setup();
    await expect(service.verifyOtp('x'.repeat(43), '123456')).rejects.toThrow(
      INVALID_CODE,
    );
  });

  it('after max attempts the challenge is unusable, even with the right code', async () => {
    const { service, request } = setup({ RECIPIENT_OTP_MAX_ATTEMPTS: '3' });
    const { challengeId, code } = await request();
    for (let i = 0; i < 3; i++) {
      await expect(
        service.verifyOtp(challengeId, wrongCode(code!)),
      ).rejects.toThrow(INVALID_CODE);
    }
    await expect(service.verifyOtp(challengeId, code!)).rejects.toThrow(
      INVALID_CODE,
    );
  });

  it('access is re-checked at verify time (no grants → no session)', async () => {
    const { service, count, request } = setup();
    const { challengeId, code } = await request();
    count.mockResolvedValue(0);
    await expect(service.verifyOtp(challengeId, code!)).rejects.toThrow(
      INVALID_CODE,
    );
  });

  it('a code for one challenge does not work on another', async () => {
    const { service, request } = setup();
    const first = await request();
    const second = await request();
    if (first.code === second.code) return; // 1 in a million
    await expect(
      service.verifyOtp(second.challengeId, first.code!),
    ).rejects.toThrow(INVALID_CODE);
  });

  it('verification is rate-limited per IP', async () => {
    const { service } = setup({ RECIPIENT_OTP_VERIFY_IP_LIMIT: '2' });
    const id = 'x'.repeat(43);
    for (let i = 0; i < 2; i++) {
      await expect(service.verifyOtp(id, '000000', 'ip')).rejects.toThrow(
        INVALID_CODE,
      );
    }
    const err = await service
      .verifyOtp(id, '000000', 'ip')
      .catch((e: unknown) => e);
    expect((err as HttpException).getStatus()).toBe(429);
  });
});

// PROD-005: wrong email codes are counted per address across all its
// challenges (defaults: 10 an hour, 30 a day), on the fake Redis clock.
describe('RecipientAuthService: cross-challenge code guessing (PROD-005)', () => {
  const HOUR = 3_600_000;
  const status = (p: Promise<unknown>) =>
    p.then(
      () => 200,
      (e: HttpException) => e.getStatus(),
    );
  // Spends n wrong guesses for SOFIA, each challenge used up to 5 times.
  const fail = async (s: ReturnType<typeof setup>, n: number, ip = '9.9.9.9') => {
    const out: number[] = [];
    while (out.length < n) {
      const { challengeId, code } = await s.request(SOFIA, ip);
      for (let i = 0; i < 5 && out.length < n; i++) {
        out.push(await status(s.service.verifyOtp(challengeId, wrongCode(code!), ip)));
      }
    }
    return out;
  };

  it('10 wrong codes in an hour across challenges, then 429 even for the right code on a fresh challenge', async () => {
    const s = setup();
    expect(await fail(s, 10)).toEqual(Array(10).fill(401));
    const fresh = await s.request(SOFIA, '9.9.9.8');
    expect(await status(s.service.verifyOtp(fresh.challengeId, fresh.code!))).toBe(429);
    s.redis.advance(HOUR);
    const later = await s.request(SOFIA, '9.9.9.7');
    expect(await status(s.service.verifyOtp(later.challengeId, later.code!))).toBe(200);
  });

  it('30 a day: three full hours of guessing, then refused until the day window ends', async () => {
    const s = setup();
    for (let h = 0; h < 3; h++) {
      expect(await fail(s, 10, `10.0.0.${h}`)).toEqual(Array(10).fill(401));
      s.redis.advance(HOUR);
    }
    const blocked = await s.request(SOFIA, '10.0.1.1');
    expect(await status(s.service.verifyOtp(blocked.challengeId, blocked.code!, '10.0.1.1'))).toBe(429);
    s.redis.advance(21 * HOUR);
    const ok = await s.request(SOFIA, '10.0.1.2');
    expect(await status(s.service.verifyOtp(ok.challengeId, ok.code!, '10.0.1.2'))).toBe(200);
  });

  it('concurrent wrong codes on several live challenges cannot exceed the window', async () => {
    const s = setup();
    const challenges = [await s.request(), await s.request(), await s.request()];
    const results = await Promise.all(
      challenges.flatMap(({ challengeId, code }) =>
        Array.from({ length: 5 }, (_, i) => status(s.service.verifyOtp(challengeId, wrongCode(code!), `11.0.0.${i}`))),
      ),
    );
    expect(results.filter((r) => r === 401)).toHaveLength(10);
    expect(results.filter((r) => r === 429)).toHaveLength(5);
  });

  it('a right code costs nothing: 9 misses, a sign-in, then exactly one more miss before the limit', async () => {
    const s = setup();
    await fail(s, 9);
    const ok = await s.request();
    expect(await status(s.service.verifyOtp(ok.challengeId, ok.code!))).toBe(200);
    expect(await fail(s, 1)).toEqual([401]);
    const next = await s.request();
    expect(await status(s.service.verifyOtp(next.challengeId, wrongCode(next.code!)))).toBe(429);
  });

  it('resend: an older live code still works (documented), but used and expired codes never do', async () => {
    const s = setup();
    const first = await s.request();
    const second = await s.request();
    expect(await status(s.service.verifyOtp(first.challengeId, first.code!))).toBe(200);
    expect(await status(s.service.verifyOtp(first.challengeId, first.code!))).toBe(401); // used
    s.redis.advance(600_001);
    expect(await status(s.service.verifyOtp(second.challengeId, second.code!))).toBe(401); // expired
  });

  it('an address with no access is limited identically (same 429: no enumeration)', async () => {
    const known = setup();
    const unknown = setup({}, { grants: 0 });
    await fail(known, 10);
    await fail(unknown, 10);
    const a = await known.request();
    const b = await unknown.request();
    const ea = (await known.service.verifyOtp(a.challengeId, '000000').catch((e: HttpException) => e)) as HttpException;
    const eb = (await unknown.service.verifyOtp(b.challengeId, '000000').catch((e: HttpException) => e)) as HttpException;
    expect([ea.getStatus(), ea.message]).toEqual([eb.getStatus(), eb.message]);
    expect(ea.getStatus()).toBe(429);
  });

  it('a refused verify keeps the challenge: once the window ends, its right code still works', async () => {
    const s = setup({ RECIPIENT_OTP_TTL_SECONDS: String(2 * 3600) });
    await fail(s, 10);
    const c = await s.request(SOFIA, '9.9.9.1');
    expect(await status(s.service.verifyOtp(c.challengeId, c.code!))).toBe(429);
    s.redis.advance(HOUR);
    expect(await status(s.service.verifyOtp(c.challengeId, c.code!))).toBe(200);
  });

  it('the daily window counts comparisons, not refused requests: hammering a blocked hour costs nothing extra', async () => {
    const s = setup({ RECIPIENT_OTP_REQUEST_LIMIT: '100' }); // the request cap is not under test here
    expect(await fail(s, 10, '12.0.0.1')).toEqual(Array(10).fill(401));
    // 40 more requests in the same hour are refused without comparing a code.
    for (let i = 0; i < 8; i++) {
      const c = await s.request(SOFIA, `12.0.1.${i}`);
      for (let j = 0; j < 5; j++) expect(await status(s.service.verifyOtp(c.challengeId, wrongCode(c.code!), `12.0.1.${i}`))).toBe(429);
    }
    s.redis.advance(HOUR);
    // Still 20 comparisons left today (10 an hour).
    expect(await fail(s, 10, '12.0.2.1')).toEqual(Array(10).fill(401));
    s.redis.advance(HOUR);
    expect(await fail(s, 10, '12.0.3.1')).toEqual(Array(10).fill(401));
    s.redis.advance(HOUR);
    const c = await s.request(SOFIA, '12.0.4.1');
    expect(await status(s.service.verifyOtp(c.challengeId, c.code!, '12.0.4.1'))).toBe(429);
  });

  it('a refund never goes below zero when its window ends between reservation and refund', async () => {
    const s = setup({ RECIPIENT_OTP_TTL_SECONDS: String(3 * 86_400) }); // the code must outlive the jump
    const refund = s.redis.client.eval.getMockImplementation()!;
    s.redis.client.eval.mockImplementationOnce(async (...a: Parameters<typeof refund>) => {
      s.redis.advance(24 * HOUR); // both windows end right before the refund
      return refund(...a);
    });
    const ok = await s.request(SOFIA, '13.0.0.1');
    expect(await status(s.service.verifyOtp(ok.challengeId, ok.code!, '13.0.0.1'))).toBe(200);
    expect([...s.redis.store.entries()].filter(([k, v]) => k.includes('verify-email') && Number(v) < 0)).toEqual([]);
    // No bonus guess: exactly 10 wrong codes this hour.
    expect(await fail(s, 11, '13.0.1.1')).toEqual([...Array(10).fill(401), 429]);
  });

  it('Readiness F: a right code’s late refund never decrements a window another verify opened after its own ended', async () => {
    const s = setup({ RECIPIENT_OTP_TTL_SECONDS: String(3 * 86_400), RECIPIENT_OTP_REQUEST_LIMIT: '100' });
    const ok = await s.request(SOFIA, '13.1.0.1');
    const refund = s.redis.client.eval.getMockImplementation()!;
    s.redis.client.eval.mockImplementationOnce(async (...a: Parameters<typeof refund>) => {
      s.redis.advance(24 * HOUR); // the old request stalls past both windows...
      expect(await fail(s, 1, '13.1.1.1')).toEqual([401]); // ...while a wrong code opens fresh ones (1 each)
      return refund(...a);
    });
    expect(await status(s.service.verifyOtp(ok.challengeId, ok.code!, '13.1.0.1'))).toBe(200);
    // The fresh windows keep their 1: exactly 9 more wrong codes this hour, then 429.
    expect(await fail(s, 10, '13.1.2.1')).toEqual([...Array(9).fill(401), 429]);
  });

  // Near the limit, concurrent right codes can be refused (429) by each other's
  // in-flight reservations: protection errs that way, never the other.
  it('concurrent right codes refund only their own reservations: 7 misses, 3 sign-ins at once, then exactly 3 more misses', async () => {
    const s = setup({ RECIPIENT_OTP_REQUEST_LIMIT: '100' }); // the request cap is not under test here
    await fail(s, 7, '14.0.0.1');
    const ok = [await s.request(SOFIA, '14.0.1.1'), await s.request(SOFIA, '14.0.1.2'), await s.request(SOFIA, '14.0.1.3')];
    const res = await Promise.all(ok.map((c, i) => status(s.service.verifyOtp(c.challengeId, c.code!, `14.0.1.${i + 1}`))));
    expect(res).toEqual([200, 200, 200]);
    expect(await fail(s, 4, '14.0.2.1')).toEqual([401, 401, 401, 429]);
  });

  it('Redis failing during verify fails closed: no session', async () => {
    const s = setup();
    const c = await s.request();
    const multi = s.redis.client.multi;
    let calls = 0;
    (s.redis.client as { multi: unknown }).multi = () => {
      // The verify-ip window and the challenge read pass; the address window cannot be counted.
      if (++calls > 2) throw new Error('ECONNREFUSED');
      return multi();
    };
    await expect(s.service.verifyOtp(c.challengeId, c.code!)).rejects.toThrow('ECONNREFUSED');
    expect([...s.redis.store.keys()].some((k) => k.includes('_sess:'))).toBe(false);
  });
});

describe('RecipientAuthService: sessions and config', () => {
  it('sessions live in Redis under a hashed key, with the configured TTL', async () => {
    const { service, redis } = setup({ RECIPIENT_SESSION_TTL_SECONDS: '300' });
    const id = await service.createSession({ emailNormalized: SOFIA });
    const keys = [...redis.store.keys()];
    expect(keys.join()).not.toContain(id);
    expect(redis.client.set.mock.calls[0][2]).toEqual({
      expiration: { type: 'EX', value: 300 },
    });
    const stored = JSON.parse(redis.store.get(keys[0]) as string);
    expect(Object.keys(stored).sort()).toEqual([
      'authenticatedAt',
      'emailNormalized',
    ]);
    expect(await service.getSession(id)).toEqual({ emailNormalized: SOFIA });
    redis.advance(300_001);
    expect(await service.getSession(id)).toBeNull();
  });

  it('destroySession removes the session', async () => {
    const { service } = setup();
    const id = await service.createSession({ emailNormalized: SOFIA });
    await service.destroySession(id);
    expect(await service.getSession(id)).toBeNull();
  });

  it('cookie: separate name, HttpOnly, Lax; Secure only in production', () => {
    expect(RECIPIENT_SESSION_COOKIE).not.toBe(SESSION_COOKIE);
    expect(setup().service.cookieOptions()).toMatchObject({
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      path: '/',
      domain: undefined,
      maxAge: 604800_000,
    });
    expect(
      setup({
        NODE_ENV: 'production',
        TRUST_PROXY_HOPS: '1',
        RECIPIENT_COOKIE_DOMAIN: '.x.test',
      }).service.cookieOptions(),
    ).toMatchObject({ secure: true, domain: '.x.test' });
  });

  it('refuses to start without a long enough RECIPIENT_OTP_PEPPER', () => {
    expect(() => setup({ RECIPIENT_OTP_PEPPER: undefined })).toThrow(
      /RECIPIENT_OTP_PEPPER/,
    );
    expect(() => setup({ RECIPIENT_OTP_PEPPER: 'short' })).toThrow(
      /RECIPIENT_OTP_PEPPER/,
    );
  });

  it('normal logs never contain the code, its hash, the pepper or session ids', async () => {
    const spies = (['log', 'warn', 'error'] as const).map((m) =>
      vi.spyOn(Logger.prototype, m).mockImplementation(() => undefined),
    );
    const { service, redis, request } = setup();
    const { challengeId, code } = await request();
    await service.verifyOtp(challengeId, wrongCode(code!)).catch(() => null);
    const { sessionId } = await service.verifyOtp(challengeId, code!);
    await service.destroySession(sessionId);
    const logged = JSON.stringify(spies.map((s) => s.mock.calls));
    expect(logged).toContain('recipient_otp_requested');
    expect(logged).toContain('recipient_otp_invalid');
    expect(logged).toContain('recipient_otp_verified');
    expect(logged).toContain('recipient_session_created');
    expect(logged).toContain('recipient_session_logout');
    expect(logged).not.toContain(code);
    expect(logged).not.toContain(challengeId);
    expect(logged).not.toContain(sessionId);
    expect(logged).not.toContain(PEPPER);
    expect(logged).not.toContain(SOFIA);
    expect(redis).toBeTruthy();
    spies.forEach((s) => s.mockRestore());
  });
});

describe('RecipientAuthService: SMS sign-in (Twilio Verify)', () => {
  const sessionKeys = (redis: ReturnType<typeof fakeRedis>) =>
    [...redis.store.keys()].filter((k) => k.includes('recipient_sess'));

  it('same generic body for eligible and unknown mobiles; only eligible ones get an SMS', async () => {
    const known = setup();
    const unknown = setup({}, { grants: 0 });
    const a = await known.service.requestSmsOtp(MAX, 'ip');
    const b = await unknown.service.requestSmsOtp('+61400000999', 'ip');
    await known.flush();
    expect(a).toEqual({ message: SMS_OTP_REQUESTED });
    expect(b).toEqual(a);
    expect(known.sms.send).toHaveBeenCalledExactlyOnceWith(MAX);
    // No SMS relay: an arbitrary number never reaches the provider.
    expect(unknown.sms.send).not.toHaveBeenCalled();
  });

  it('eligibility is the email rule, on the mobile snapshot', async () => {
    const { service, count } = setup();
    await service.requestSmsOtp(MAX, 'ip');
    expect(count).toHaveBeenCalledWith({
      where: {
        recipientMobileNormalized: MAX,
        message: { status: { in: ['RELEASED', 'SCHEDULED'] }, deletedAt: null },
      },
      take: 1,
    });
  });

  it('a provider failure on send does not fail or change the response', async () => {
    const { service, sms } = setup();
    sms.send.mockRejectedValue(new SmsVerificationError('twilio_60200'));
    await expect(service.requestSmsOtp(MAX, 'ip')).resolves.toEqual({
      message: SMS_OTP_REQUESTED,
    });
  });

  it('requests are rate-limited per mobile and per IP; keys hold no number', async () => {
    const { service, redis, sms } = setup({
      RECIPIENT_OTP_REQUEST_LIMIT: '2',
      RECIPIENT_OTP_IP_REQUEST_LIMIT: '2',
    });
    await service.requestSmsOtp(MAX, '1.1.1.1');
    await service.requestSmsOtp(MAX, '2.2.2.2');
    const err = await service
      .requestSmsOtp(MAX, '3.3.3.3')
      .catch((e: unknown) => e);
    expect((err as HttpException).getStatus()).toBe(429);
    expect(sms.send).toHaveBeenCalledTimes(2);
    await service.requestSmsOtp('+61400000124', '1.1.1.1');
    await expect(
      service.requestSmsOtp('+61400000125', '1.1.1.1'),
    ).rejects.toBeInstanceOf(HttpException);
    expect([...redis.store.keys()].join()).not.toMatch(/400000|1\.1\.1\.1/);
  });

  it('an approved code creates the same Recipient session as email sign-in', async () => {
    const { service, redis, sms } = setup();
    const { sessionId, principal } = await service.verifySmsOtp(MAX, SMS_CODE);
    expect(sms.check).toHaveBeenCalledExactlyOnceWith(MAX, SMS_CODE);
    expect(principal).toEqual({ mobile: MAX });
    expect(sessionId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await service.getSession(sessionId)).toEqual({ mobile: MAX });
    // Same namespace and TTL as email sessions; no code stored anywhere.
    expect(sessionKeys(redis)).toHaveLength(1);
    expect(JSON.stringify([...redis.store.values()])).not.toContain(SMS_CODE);
    redis.advance(604_800_001);
    expect(await service.getSession(sessionId)).toBeNull();
  });

  it('a code the provider does not approve (wrong, expired, reused) -> generic 401, no session', async () => {
    const { service, redis } = setup();
    await expect(service.verifySmsOtp(MAX, '000000')).rejects.toThrow(
      new UnauthorizedException(INVALID_CODE),
    );
    expect(sessionKeys(redis)).toHaveLength(0);
  });

  it('an ineligible mobile never reaches the provider and gets the same 401', async () => {
    const { service, sms, redis } = setup({}, { grants: 0 });
    await expect(service.verifySmsOtp(MAX, SMS_CODE)).rejects.toThrow(
      INVALID_CODE,
    );
    expect(sms.check).not.toHaveBeenCalled();
    expect(sessionKeys(redis)).toHaveLength(0);
  });

  it('access is re-checked after approval (removed meanwhile -> no session)', async () => {
    const { service, count, redis } = setup();
    count.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    await expect(service.verifySmsOtp(MAX, SMS_CODE)).rejects.toThrow(
      INVALID_CODE,
    );
    expect(sessionKeys(redis)).toHaveLength(0);
  });

  it('a provider error -> 503 with a safe message, no session', async () => {
    const { service, sms, redis } = setup();
    sms.check.mockRejectedValue(new SmsVerificationError('twilio_20003'));
    const err = await service
      .verifySmsOtp(MAX, SMS_CODE)
      .catch((e: unknown) => e);
    expect((err as HttpException).getStatus()).toBe(503);
    expect((err as HttpException).message).toBe(SMS_UNAVAILABLE);
    expect(sessionKeys(redis)).toHaveLength(0);
  });

  it('verification is rate-limited per mobile (attempts x requests) and per IP', async () => {
    const perMobile = setup({
      RECIPIENT_OTP_MAX_ATTEMPTS: '2',
      RECIPIENT_OTP_REQUEST_LIMIT: '1',
    });
    for (const ip of ['a', 'b']) {
      await perMobile.service.verifySmsOtp(MAX, '000000', ip).catch(() => null);
    }
    const err = await perMobile.service
      .verifySmsOtp(MAX, SMS_CODE, 'c')
      .catch((e: unknown) => e);
    expect((err as HttpException).getStatus()).toBe(429);
    const perIp = setup({ RECIPIENT_OTP_VERIFY_IP_LIMIT: '1' });
    await perIp.service.verifySmsOtp(MAX, '000000', 'ip').catch(() => null);
    const ipErr = await perIp.service
      .verifySmsOtp('+61400000124', SMS_CODE, 'ip')
      .catch((e: unknown) => e);
    expect((ipErr as HttpException).getStatus()).toBe(429);
  });

  it('logs mask the mobile and never contain the code or session id', async () => {
    const spies = (['log', 'warn', 'error'] as const).map((m) =>
      vi.spyOn(Logger.prototype, m).mockImplementation(() => undefined),
    );
    const { service, flush } = setup();
    await service.requestSmsOtp(MAX, 'ip');
    await flush();
    await service.verifySmsOtp(MAX, '000000').catch(() => null);
    const { sessionId } = await service.verifySmsOtp(MAX, SMS_CODE);
    const logged = JSON.stringify(spies.map((s) => s.mock.calls));
    expect(logged).toContain('recipient_sms_otp_requested +61******123');
    expect(logged).toContain('recipient_sms_otp_invalid');
    expect(logged).toContain('recipient_sms_otp_verified');
    expect(logged).toContain('recipient_session_created +61******123');
    expect(logged).not.toContain(MAX);
    expect(logged).not.toContain(SMS_CODE);
    expect(logged).not.toContain(sessionId);
    spies.forEach((s) => s.mockRestore());
  });
});

describe('OTP delivery (Step 24: email)', () => {
  it('sends exactly one recipient sign-in email with the code, and nothing else', async () => {
    const sent: EmailMessage[] = [];
    const email = {
      name: 'fake',
      send: (m: EmailMessage) => (
        sent.push(m),
        Promise.resolve({ providerMessageId: null })
      ),
    } as EmailProvider;
    await otpDeliveryFactory(email).sendOtp({
      email: SOFIA,
      code: '123456',
      expiresInSeconds: 600,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      kind: 'recipient-otp',
      to: SOFIA,
      subject: 'Your For After sign-in code',
    });
    expect(sent[0].text).toContain('Your sign-in code is 123456');
    expect(sent[0].text).toContain('expires in 10 minutes');
    expect(sent[0].html).toContain('123456');
    // No idempotency key: every request is a new code.
    expect(sent[0].idempotencyKey).toBeUndefined();
  });
});

describe('RecipientSessionAuthGuard', () => {
  const ctx = (req: Partial<Request>) =>
    ({
      switchToHttp: () => ({ getRequest: () => req }),
    }) as never;

  it('reads only the Recipient cookie', () => {
    const req = {
      headers: {
        cookie: `${SESSION_COOKIE}=s%3Acustomer; ${RECIPIENT_SESSION_COOKIE}=abc`,
      },
    } as Request;
    expect(readRecipientSessionId(req)).toBe('abc');
    expect(
      readRecipientSessionId({
        headers: { cookie: `${SESSION_COOKIE}=s%3Acustomer` },
      } as Request),
    ).toBeUndefined();
  });

  it('valid session → principal on req.recipient (never req.user)', async () => {
    const { service } = setup();
    const id = await service.createSession({ emailNormalized: SOFIA });
    const req = {
      headers: { cookie: `${RECIPIENT_SESSION_COOKIE}=${id}` },
    } as Request;
    expect(
      await new RecipientSessionAuthGuard(service).canActivate(ctx(req)),
    ).toBe(true);
    expect(req.recipient).toEqual({ emailNormalized: SOFIA });
    expect(req.user).toBeUndefined();
  });

  it('an SMS session -> { mobile } principal; a session with neither field is none', async () => {
    const { service, redis } = setup();
    const id = await service.createSession({ mobile: MAX });
    const req = {
      headers: { cookie: `${RECIPIENT_SESSION_COOKIE}=${id}` },
    } as Request;
    await new RecipientSessionAuthGuard(service).canActivate(ctx(req));
    expect(req.recipient).toEqual({ mobile: MAX });
    const key = [...redis.store.keys()].find((k) => k.includes('recipient_sess'))!;
    redis.store.set(key, JSON.stringify({ authenticatedAt: 'x' }));
    await expect(
      new RecipientSessionAuthGuard(service).canActivate(ctx(req)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('missing, unknown or expired session → 401', async () => {
    const { service, redis } = setup({ RECIPIENT_SESSION_TTL_SECONDS: '10' });
    const guard = new RecipientSessionAuthGuard(service);
    const id = await service.createSession({ emailNormalized: SOFIA });
    redis.advance(10_001);
    for (const cookie of [
      undefined,
      `${RECIPIENT_SESSION_COOKIE}=nope`,
      `${RECIPIENT_SESSION_COOKIE}=${id}`,
      `${SESSION_COOKIE}=s%3Acustomer`,
    ]) {
      await expect(
        guard.canActivate(ctx({ headers: { cookie } } as Request)),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    }
  });
});
