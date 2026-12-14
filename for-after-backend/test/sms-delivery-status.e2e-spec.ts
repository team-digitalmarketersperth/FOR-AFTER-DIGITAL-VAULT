import { ConfigModule } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import session from 'express-session';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import twilio from 'twilio';
import { FakeEmailProvider } from './fake-email.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { configureApp } from '../src/config/app.setup.js';
import { EmailProvider } from '../src/email/email-provider.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RedisModule } from '../src/redis/redis.module.js';
import { SmsSender, smsStatusCallbackUrl } from '../src/sms/sms-sender.js';
import { SmsVerification } from '../src/sms/sms-verification.js';
import { TrustedContactsModule } from '../src/trusted-contacts/trusted-contacts.module.js';
import { verifyEmail } from './verify-email.js';

// Twilio delivery-status callbacks for Trusted Contact invitation texts, through the real API and PostgreSQL. Texts go
// to a fake sender (never Twilio); callbacks are signed here with a test-only token, exactly as Twilio signs them.
describe('SMS invitation delivery status (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const TOKEN = 'test-only-twilio-auth-token';
  const ACCOUNT = `AC${'0'.repeat(32)}`;
  const BASE = 'https://callbacks.example.test/api/v1/webhooks/twilio/sms-status';
  const saved = { ...process.env };
  const texts: { to: string; ref?: string; sid: string }[] = [];
  const sid = () => `SM${randomBytes(16).toString('hex')}`;
  const phone = {
    name: 'fake',
    send(m: { to: string; body: string; ref?: string }) {
      const s = sid();
      texts.push({ to: m.to, ref: m.ref, sid: s });
      return Promise.resolve({ sid: s });
    },
  } satisfies SmsSender;
  const verify = { name: 'fake', send: vi.fn(), check: vi.fn() } satisfies SmsVerification;
  const run = Date.now();
  const OWNER = `sms.owner.${run}@example.test`;
  const password = 'StrongPassword123!';
  const api = (path: string) => `/api/v1${path}`;
  const http = () => request(app.getHttpServer());
  let owner: ReturnType<typeof request.agent>;

  /** POST a callback as Twilio would; `sign` lets a test tamper with what is signed. */
  const callback = (ref: string, params: Record<string, string>, sign: { url?: string; token?: string; none?: boolean } = {}) => {
    const body = { AccountSid: ACCOUNT, ...params };
    const req = http().post(`${api('/webhooks/twilio/sms-status')}?ref=${encodeURIComponent(ref)}`).type('form');
    if (!sign.none) {
      req.set('X-Twilio-Signature', twilio.getExpectedTwilioSignature(sign.token ?? TOKEN, sign.url ?? smsStatusCallbackUrl(BASE, ref), body));
    }
    return req.send(body);
  };
  const row = (id: string) =>
    prisma.trustedContactInvitation.findUniqueOrThrow({
      where: { id },
      select: { status: true, smsSid: true, smsDelivery: true, smsErrorCode: true, acceptedAt: true, declinedAt: true },
    });
  /** Adds a mobile-only contact and texts the invitation: the stored invitation, its text, and the contact. */
  const textInvite = async (mobile: string) => {
    const created = (await owner.post(api('/trusted-contacts')).send({ firstName: 'Sam', mobile }).expect(201)).body;
    await owner.post(api(`/trusted-contacts/${created.id}/invitation`)).send({ channel: 'SMS' }).expect(200);
    const inv = await prisma.trustedContactInvitation.findFirstOrThrow({ where: { trustedContactId: created.id }, orderBy: { createdAt: 'desc' } });
    const text = texts.find((t) => t.ref === inv.id)!;
    return { inv, text, contactId: created.id as string };
  };
  const contact = async (id: string) => (await owner.get(api(`/trusted-contacts/${id}`)).expect(200)).body;

  beforeAll(async () => {
    Object.assign(process.env, {
      TWILIO_AUTH_TOKEN: TOKEN,
      TWILIO_ACCOUNT_SID: ACCOUNT,
      TWILIO_SMS_STATUS_CALLBACK_URL: BASE,
      RELEASE_RECONCILE_INTERVAL_SECONDS: '3600',
    });
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, RedisModule, AuthModule, TrustedContactsModule],
    })
      .overrideGuard(ThrottlerGuard)
      .useValue({ canActivate: () => true })
      .overrideProvider(EmailProvider)
      .useValue(new FakeEmailProvider())
      .overrideProvider(SmsSender)
      .useValue(phone)
      .overrideProvider(SmsVerification)
      .useValue(verify)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app, new session.MemoryStore());
    await app.init();
    prisma = app.get(PrismaService);
    await http().post(api('/auth/register')).send({ email: OWNER, password, firstName: 'Owner', lastName: 'Test' }).expect(202);
    await verifyEmail(OWNER);
    owner = request.agent(app.getHttpServer());
    await owner.post(api('/auth/login')).send({ email: OWNER, password }).expect(200);
  });

  // One owner, two contacts at most (and six texts a day, counted from invitation rows): each test starts clean.
  beforeEach(() => prisma.trustedContact.deleteMany({ where: { owner: { email: OWNER } } }));

  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { email: OWNER } });
    await app?.close();
    process.env = saved;
  });

  it('Twilio accepting the text is PENDING, never delivered; the sid is recorded', async () => {
    const { inv, text, contactId } = await textInvite('+61400000701');
    expect(await row(inv.id)).toMatchObject({ smsSid: text.sid, smsDelivery: 'PENDING', status: 'PENDING' });
    expect((await contact(contactId)).invitation).toMatchObject({ status: 'PENDING', channel: 'SMS', delivery: 'PENDING' });
  });

  it('refuses unsigned, wrongly signed, other-token and re-addressed callbacks (403), changing nothing', async () => {
    const { inv, text } = await textInvite('+61400000702');
    const delivered = { MessageSid: text.sid, MessageStatus: 'delivered' };
    await callback(inv.id, delivered, { none: true }).expect(403);
    await callback(inv.id, delivered, { token: 'another-token' }).expect(403);
    // Signed for a different invitation's URL, then sent to this one.
    await callback(inv.id, delivered, { url: smsStatusCallbackUrl(BASE, '00000000-0000-4000-8000-000000000000') }).expect(403);
    // Signed for a URL rebuilt from a forged host.
    await callback(inv.id, delivered, { url: 'https://attacker.example/api/v1/webhooks/twilio/sms-status?ref=' + inv.id }).expect(403);
    expect((await row(inv.id)).smsDelivery).toBe('PENDING');
  });

  it('delivered is final: duplicates, late intermediate statuses and a later failure change nothing', async () => {
    const { inv, text, contactId } = await textInvite('+61400000703');
    await callback(inv.id, { MessageSid: text.sid, MessageStatus: 'sent' }).expect(204);
    expect((await row(inv.id)).smsDelivery).toBe('PENDING');
    await callback(inv.id, { MessageSid: text.sid, MessageStatus: 'delivered' }).expect(204);
    await callback(inv.id, { MessageSid: text.sid, MessageStatus: 'delivered' }).expect(204);
    await callback(inv.id, { MessageSid: text.sid, MessageStatus: 'sending' }).expect(204);
    await callback(inv.id, { MessageSid: text.sid, MessageStatus: 'failed', ErrorCode: '30003' }).expect(204);
    expect(await row(inv.id)).toMatchObject({ smsDelivery: 'DELIVERED', smsErrorCode: null, status: 'PENDING' });
    expect((await contact(contactId)).invitation).toMatchObject({ status: 'PENDING', delivery: 'DELIVERED' });
  });

  it('undelivered shows as a failed send (try again), with only the numeric error code kept; a late delivered can’t undo it', async () => {
    const { inv, text, contactId } = await textInvite('+61400000704');
    await callback(inv.id, { MessageSid: text.sid, MessageStatus: 'undelivered', ErrorCode: '30003' }).expect(204);
    await callback(inv.id, { MessageSid: text.sid, MessageStatus: 'delivered' }).expect(204);
    expect(await row(inv.id)).toMatchObject({ smsDelivery: 'FAILED', smsErrorCode: '30003', status: 'PENDING' });
    const c = await contact(contactId);
    expect(c.invitation).toMatchObject({ status: 'SEND_FAILED', delivery: 'FAILED' });
    expect(c.readiness).toMatchObject({ status: 'ACTION_NEEDED', reason: 'SEND_FAILED', canAct: true });
  });

  it('ownership: another text’s sid, a wrong account, an unknown invitation or a malformed status change nothing', async () => {
    const a = await textInvite('+61400000705');
    const b = await textInvite('+61400000706');
    await callback(a.inv.id, { MessageSid: b.text.sid, MessageStatus: 'delivered' }).expect(204);
    await callback(a.inv.id, { MessageSid: a.text.sid, MessageStatus: 'delivered', AccountSid: `AC${'1'.repeat(32)}` }).expect(204);
    await callback('00000000-0000-4000-8000-000000000000', { MessageSid: sid(), MessageStatus: 'delivered' }).expect(204);
    await callback(a.inv.id, { MessageSid: a.text.sid, MessageStatus: 'read-by-martians' }).expect(204);
    expect((await row(a.inv.id)).smsDelivery).toBe('PENDING');
    expect((await row(b.inv.id)).smsDelivery).toBe('PENDING');
  });

  it('a callback that beats the sid being stored is kept, and the send path never overwrites it', async () => {
    const { inv, text } = await textInvite('+61400000707');
    await prisma.trustedContactInvitation.update({ where: { id: inv.id }, data: { smsSid: null, smsDelivery: null } });
    await callback(inv.id, { MessageSid: text.sid, MessageStatus: 'delivered' }).expect(204);
    // What the send path does after Twilio answers: only an empty state is filled.
    await prisma.trustedContactInvitation.updateMany({ where: { id: inv.id, smsDelivery: null }, data: { smsDelivery: 'PENDING' } });
    expect(await row(inv.id)).toMatchObject({ smsSid: text.sid, smsDelivery: 'DELIVERED' });
  });

  it('delivery never restores authority: a declined relationship stays declined after a delivered callback', async () => {
    const { inv, text, contactId } = await textInvite('+61400000708');
    const declinedAt = new Date();
    await prisma.$transaction([
      prisma.trustedContactInvitation.update({ where: { id: inv.id }, data: { status: 'DECLINED', declinedAt } }),
      prisma.trustedContact.update({ where: { id: contactId }, data: { declinedAt } }),
    ]);
    await callback(inv.id, { MessageSid: text.sid, MessageStatus: 'delivered' }).expect(204);
    expect(await row(inv.id)).toMatchObject({ status: 'DECLINED', acceptedAt: null, smsDelivery: 'DELIVERED' });
    const c = await contact(contactId);
    expect(c.invitation.status).toBe('DECLINED');
    expect(c.readiness).toMatchObject({ canAct: false, reason: 'DECLINED' });
    expect((await prisma.trustedContact.findUniqueOrThrow({ where: { id: contactId } })).declinedAt).toEqual(declinedAt);
  });
});
