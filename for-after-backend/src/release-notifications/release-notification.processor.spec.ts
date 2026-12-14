import type { DeadLetterService } from '../dead-letters/dead-letter.service.js';
import { Logger } from '@nestjs/common';
import { DelayedError, type Job, UnrecoverableError } from 'bullmq';
import {
  EmailSendError,
  type EmailMessage,
  type EmailProvider,
} from '../email/email-provider.js';
import type { EmailConfig } from '../email/email.module.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type {
  NotificationJobData,
  ReleaseNotificationQueue,
} from './release-notification-queue.service.js';
import { ReleaseNotificationProcessor, SEND_LEASE_MS } from './release-notification.processor.js';

const ID = '11111111-1111-4111-8111-111111111111';
const row = (over: object = {}) => ({
  status: 'PENDING',
  grant: {
    recipientEmailNormalized: 'sofia@example.com',
    recipient: { firstName: 'Sofia' },
    message: { status: 'RELEASED', deletedAt: null },
  },
  ...over,
});

const setup = (
  found: unknown,
  send: () => Promise<{ providerMessageId: string | null }>,
) => {
  const sent: EmailMessage[] = [];
  const update = vi.fn().mockResolvedValue({});
  const prisma = {
    releaseNotification: {
      findUnique: vi.fn().mockResolvedValue(found),
      update,
      updateMany: vi.fn().mockResolvedValue({ count: 1 }), // the send claim (Readiness F)
    },
  };
  const email = {
    name: 'fake',
    send: (m: EmailMessage) => (sent.push(m), send()),
  } as EmailProvider;
  const processor = new ReleaseNotificationProcessor(
    prisma as unknown as PrismaService,
    {} as ReleaseNotificationQueue,
    email,
    { settings: { appBaseUrl: 'https://app.example.com' } } as EmailConfig,
    {} as DeadLetterService,
  );
  const job = (attemptsMade = 0) =>
    ({
      data: { notificationId: ID },
      attemptsMade,
      opts: { attempts: 5 },
    }) as unknown as Job<NotificationJobData>;
  return { processor, job, sent, update, prisma };
};
const ok = () => Promise.resolve({ providerMessageId: 'em_1' });

describe('ReleaseNotificationProcessor', () => {
  beforeEach(() =>
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined),
  );
  afterEach(() => vi.restoreAllMocks());

  it('sends one minimal email with an idempotency key, then records SENT', async () => {
    const { processor, job, sent, update } = setup(row(), ok);
    expect(await processor.process(job())).toBe('sent');
    expect(sent).toEqual([
      expect.objectContaining({
        kind: 'message-released',
        to: 'sofia@example.com',
        subject: 'A message is waiting for you',
        idempotencyKey: `release-notification/${ID}`,
      }),
    ]);
    expect(sent[0].text).toContain('https://app.example.com/recipient/sign-in');
    expect(sent[0].text).toContain('Hi Sofia,');
    expect(update).toHaveBeenCalledWith({
      where: { id: ID },
      data: expect.objectContaining({
        status: 'SENT',
        providerMessageId: 'em_1',
        lastErrorCode: null,
      }),
    });
  });

  it.each([
    ['already sent', row({ status: 'SENT' }), 'already_sent'],
    ['unknown row', null, 'stale'],
    [
      'message not RELEASED',
      row({
        grant: {
          recipientEmailNormalized: 'a@b.co',
          message: { status: 'DRAFT' },
        },
      }),
      'stale',
    ],
    [
      'message deleted after release',
      row({
        grant: {
          recipientEmailNormalized: 'a@b.co',
          recipient: { firstName: 'A' },
          message: { status: 'RELEASED', deletedAt: new Date() },
        },
      }),
      'stale',
    ],
    [
      'no email on the grant',
      row({
        grant: {
          recipientEmailNormalized: null,
          message: { status: 'RELEASED' },
        },
      }),
      'stale',
    ],
  ])('%s → nothing sent', async (_, found, outcome) => {
    const { processor, job, sent, update } = setup(found, ok);
    expect(await processor.process(job())).toBe(outcome);
    expect(sent).toHaveLength(0);
    expect(update).not.toHaveBeenCalled();
  });

  it('a transient failure is retried: still PENDING until the last attempt, then FAILED', async () => {
    const fail = () =>
      Promise.reject(new EmailSendError('rate_limit_exceeded', true));
    const first = setup(row(), fail);
    await expect(first.processor.process(first.job(0))).rejects.toThrow(
      'email_send_failed: rate_limit_exceeded',
    );
    expect(first.update.mock.calls[0][0].data).toEqual({
      attemptCount: { increment: 1 },
      lastErrorCode: 'rate_limit_exceeded',
      claimedAt: null,
    });
    const last = setup(row(), fail);
    await expect(
      last.processor.process(last.job(4)),
    ).rejects.not.toBeInstanceOf(UnrecoverableError);
    expect(last.update.mock.calls[0][0].data).toMatchObject({
      status: 'FAILED',
      lastErrorCode: 'rate_limit_exceeded',
    });
  });

  it('a permanent failure fails at once (no retries) with a safe code only', async () => {
    const { processor, job, update } = setup(row(), () =>
      Promise.reject(new EmailSendError('invalid_from_address', false)),
    );
    const err = await processor.process(job(0)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(String(err)).toBe(
      'UnrecoverableError: email_send_failed: invalid_from_address',
    );
    expect(update.mock.calls[0][0].data).toMatchObject({
      status: 'FAILED',
      lastErrorCode: 'invalid_from_address',
    });
  });

  describe('Readiness F: one send at a time (Graph has no idempotency key)', () => {
    const NOW = new Date('2026-12-09T10:00:00Z');

    it('claims the row before the provider call, only while not SENT and unclaimed or past the lease', async () => {
      const { processor, job, prisma, sent } = setup(row(), ok);
      expect(await processor.process(job(), NOW)).toBe('sent');
      expect(prisma.releaseNotification.updateMany).toHaveBeenCalledWith({
        where: { id: ID, status: { not: 'SENT' }, OR: [{ claimedAt: null }, { claimedAt: { lte: new Date(NOW.getTime() - SEND_LEASE_MS) } }] },
        data: { claimedAt: NOW },
      });
      expect(sent).toHaveLength(1);
    });

    it('another worker holds the send (concurrent job or a stalled job retried): nothing sent, delayed to the lease end', async () => {
      const held = new Date(NOW.getTime() - 1000);
      const { processor, prisma, sent } = setup(row(), ok);
      prisma.releaseNotification.updateMany.mockResolvedValue({ count: 0 });
      prisma.releaseNotification.findUnique.mockResolvedValueOnce(row()).mockResolvedValueOnce({ status: 'PENDING', claimedAt: held });
      const moveToDelayed = vi.fn().mockResolvedValue(undefined);
      const j = { data: { notificationId: ID }, attemptsMade: 0, opts: { attempts: 5 }, moveToDelayed } as unknown as Job<NotificationJobData>;
      await expect(processor.process(j, NOW, 'token')).rejects.toBeInstanceOf(DelayedError);
      expect(moveToDelayed).toHaveBeenCalledWith(held.getTime() + SEND_LEASE_MS, 'token');
      expect(sent).toHaveLength(0);
    });

    it('an admin retry of a FAILED row is claimed and sent (the dead-letter retry reuses the row)', async () => {
      const { processor, job, sent } = setup(row({ status: 'FAILED' }), ok);
      expect(await processor.process(job(), NOW)).toBe('sent');
      expect(sent).toHaveLength(1);
    });

    it('the holder recorded SENT meanwhile: already_sent, nothing sent', async () => {
      const { processor, job, prisma, sent } = setup(row(), ok);
      prisma.releaseNotification.updateMany.mockResolvedValue({ count: 0 });
      prisma.releaseNotification.findUnique.mockResolvedValueOnce(row()).mockResolvedValueOnce({ status: 'SENT', claimedAt: NOW });
      expect(await processor.process(job(), NOW, 'token')).toBe('already_sent');
      expect(sent).toHaveLength(0);
    });

    it('an expired lease (the holder crashed after the call?) is taken over and logged as a possible duplicate', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { processor, job, sent } = setup(row({ claimedAt: new Date(NOW.getTime() - SEND_LEASE_MS - 1) }), ok);
      expect(await processor.process(job(), NOW)).toBe('sent');
      expect(sent).toHaveLength(1);
      expect(warn.mock.calls.flat().join(' ')).toMatch(/release_notification_possible_duplicate .* \(lease expired\)/);
    });

    it('a timed-out send is logged as a possible duplicate and its claim released for the retry', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { processor, job, update } = setup(row(), () => Promise.reject(new EmailSendError('timeout', true)));
      await expect(processor.process(job(0), NOW)).rejects.toThrow('email_send_failed: timeout');
      expect(warn.mock.calls.flat().join(' ')).toMatch(/possible_duplicate .* \(send timed out\)/);
      expect(update.mock.calls[0][0].data).toMatchObject({ claimedAt: null, lastErrorCode: 'timeout' });
    });

    it('a connection lost mid-send is logged as a possible duplicate; retry and claim release unchanged', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { processor, job, update } = setup(row(), () => Promise.reject(new EmailSendError('network_error', true, undefined, true)));
      await expect(processor.process(job(0), NOW)).rejects.toThrow('email_send_failed: network_error');
      expect(warn.mock.calls.flat().join(' ')).toMatch(/possible_duplicate .* \(connection lost mid-send\)/);
      expect(update.mock.calls[0][0].data).toMatchObject({ claimedAt: null, lastErrorCode: 'network_error', attemptCount: { increment: 1 } });
      expect(update.mock.calls[0][0].data).not.toHaveProperty('status'); // retryable: not FAILED on the first attempt
    });

    it('a send that provably never left (connection refused) is not flagged as a possible duplicate', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { processor, job } = setup(row(), () => Promise.reject(new EmailSendError('network_error', true)));
      await expect(processor.process(job(0), NOW)).rejects.toThrow('email_send_failed: network_error');
      expect(warn.mock.calls.flat().join(' ')).not.toMatch(/possible_duplicate/);
    });
  });
});
