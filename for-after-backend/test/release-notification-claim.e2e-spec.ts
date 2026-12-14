import { ConfigModule } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DelayedError, type Job } from 'bullmq';
import { randomUUID } from 'node:crypto';
import type { DeadLetterService } from '../src/dead-letters/dead-letter.service.js';
import type { EmailMessage, EmailProvider } from '../src/email/email-provider.js';
import type { EmailConfig } from '../src/email/email.module.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import type { NotificationJobData, ReleaseNotificationQueue } from '../src/release-notifications/release-notification-queue.service.js';
import { ReleaseNotificationProcessor, SEND_LEASE_MS } from '../src/release-notifications/release-notification.processor.js';

// Readiness F: the "a message is waiting" send claim, against real PostgreSQL (the unit spec mocks updateMany).
// Only the email provider is fake; nothing is sent anywhere. Fictional rows, removed afterwards.
describe('Release notification send claim (e2e, PostgreSQL)', () => {
  let prisma: PrismaService;
  let close: () => Promise<void>;
  const run = Date.now();
  const userIds: string[] = [];
  const sent: EmailMessage[] = [];
  let slow: Promise<void> | null = null; // lets two sends overlap
  const email = {
    name: 'fake',
    send: async (m: EmailMessage) => {
      sent.push(m);
      if (slow) await slow;
      return { providerMessageId: `fake-${sent.length}` };
    },
  } as EmailProvider;
  let processor: ReleaseNotificationProcessor;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule] }).compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    close = () => app.close();
    prisma = app.get(PrismaService);
    processor = new ReleaseNotificationProcessor(
      prisma,
      {} as ReleaseNotificationQueue,
      email,
      { settings: { appBaseUrl: 'https://app.example.test' } } as EmailConfig,
      {} as DeadLetterService,
    );
  });

  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { id: { in: userIds } } });
    await close?.();
  });

  beforeEach(() => {
    sent.length = 0;
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  /** A released message, its release, one grant with an email, and its notification row. */
  const notification = async (data: { status?: 'PENDING' | 'SENT' | 'FAILED'; claimedAt?: Date | null } = {}) => {
    const user = await prisma.user.create({ data: { email: `claim.${run}.${randomUUID()}@example.test`, passwordHash: 'x' }, select: { id: true } });
    userIds.push(user.id);
    const recipient = await prisma.recipient.create({ data: { ownerUserId: user.id, firstName: 'Sofia' }, select: { id: true } });
    const message = await prisma.message.create({
      data: { ownerUserId: user.id, title: 'T', contentType: 'TEXT', status: 'RELEASED' },
      select: { id: true },
    });
    const release = await prisma.messageRelease.create({
      data: { messageId: message.id, triggerType: 'FIXED_DATE', releasedAt: new Date() },
      select: { id: true },
    });
    const grant = await prisma.recipientMessageAccessGrant.create({
      data: { messageReleaseId: release.id, messageId: message.id, recipientId: recipient.id, recipientEmailNormalized: `sofia.${run}@example.test` },
      select: { id: true },
    });
    return (await prisma.releaseNotification.create({ data: { grantId: grant.id, ...data }, select: { id: true } })).id;
  };
  const job = (id: string) => {
    const moveToDelayed = vi.fn().mockResolvedValue(undefined);
    return { job: { data: { notificationId: id }, attemptsMade: 0, opts: { attempts: 5 }, moveToDelayed } as unknown as Job<NotificationJobData>, moveToDelayed };
  };
  const rowOf = (id: string) => prisma.releaseNotification.findUniqueOrThrow({ where: { id }, select: { status: true, claimedAt: true, sentAt: true } });

  it('a SENT row is never claimed or sent again, even with an old claim on it', async () => {
    const id = await notification({ status: 'SENT', claimedAt: new Date(Date.now() - SEND_LEASE_MS * 2) });
    const before = await rowOf(id);
    expect(await processor.process(job(id).job, new Date(), 'token')).toBe('already_sent');
    expect(sent).toHaveLength(0);
    expect(await rowOf(id)).toEqual(before);
  });

  it('an active claim is respected: nothing sent, the job is delayed to the lease end, the row is unchanged', async () => {
    const held = new Date(Date.now() - 1000);
    const id = await notification({ claimedAt: held });
    const { job: j, moveToDelayed } = job(id);
    await expect(processor.process(j, new Date(), 'token')).rejects.toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledWith(held.getTime() + SEND_LEASE_MS, 'token');
    expect(sent).toHaveLength(0);
    expect(await rowOf(id)).toMatchObject({ status: 'PENDING', claimedAt: held, sentAt: null });
  });

  it('an admin retry of a FAILED row is claimed and sent once', async () => {
    const id = await notification({ status: 'FAILED' });
    expect(await processor.process(job(id).job, new Date(), 'token')).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(await rowOf(id)).toMatchObject({ status: 'SENT' });
    // Retrying again is a no-op.
    expect(await processor.process(job(id).job, new Date(), 'token')).toBe('already_sent');
    expect(sent).toHaveLength(1);
  });

  it('an expired claim (crashed holder) is taken over once and logged as a possible duplicate', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const id = await notification({ claimedAt: new Date(Date.now() - SEND_LEASE_MS - 1000) });
    expect(await processor.process(job(id).job, new Date(), 'token')).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(await rowOf(id)).toMatchObject({ status: 'SENT' });
    expect(warn.mock.calls.flat().join(' ')).toMatch(/release_notification_possible_duplicate .* \(lease expired\)/);
  });

  it('two workers on the same row at once: exactly one send; the other waits for the lease', async () => {
    for (let i = 0; i < 5; i++) {
      sent.length = 0;
      const id = await notification();
      let open!: () => void;
      slow = new Promise<void>((r) => (open = r));
      const a = job(id);
      const b = job(id);
      const first = processor.process(a.job, new Date(), 'token-a').catch((e: unknown) => e);
      const second = processor.process(b.job, new Date(), 'token-b').catch((e: unknown) => e);
      // Both have read the row; at most one may be inside the provider call.
      await vi.waitFor(() => expect(sent.length).toBeGreaterThanOrEqual(1));
      open();
      slow = null;
      const outcomes = await Promise.all([first, second]);
      expect(sent).toHaveLength(1);
      expect(outcomes.filter((o) => o === 'sent')).toHaveLength(1);
      // The loser either saw the claim (delayed) or, if it read after the winner finished, SENT.
      for (const o of outcomes.filter((x) => x !== 'sent')) expect(o === 'already_sent' || o instanceof DelayedError).toBe(true);
      expect(await rowOf(id)).toMatchObject({ status: 'SENT' });
    }
  });
});
