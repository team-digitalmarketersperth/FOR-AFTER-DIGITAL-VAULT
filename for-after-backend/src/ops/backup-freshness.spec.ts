import type { ConfigService } from '@nestjs/config';
import type { EmailProvider } from '../email/email-provider.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { MessageReleaseQueue } from '../message-release/message-release-queue.service.js';
import { BackupFreshnessCheck } from './backup-freshness.js';

const at = (iso: string) => new Date(iso);
const make = (maxAge: string | undefined, last: string | null, alertTo = 'ops@example.test', store = new Map<string, string>()) => {
  const send = vi.fn(async (_message: { subject: string }) => ({ providerMessageId: null }));
  const findFirst = vi.fn(async () => (last ? { createdAt: at(last) } : null));
  const env: Record<string, string | undefined> = { BACKUP_MAX_AGE_HOURS: maxAge, OPS_ALERT_EMAIL: alertTo };
  const client = { get: vi.fn(async (k: string) => store.get(k) ?? null), set: vi.fn(async (k: string, v: string) => void store.set(k, v)) };
  const tryLock = vi.fn(async () => [{ ok: true }]);
  const check = new BackupFreshnessCheck(
    { get: (k: string) => env[k] } as unknown as ConfigService,
    { auditLog: { findFirst }, $transaction: (run: (tx: unknown) => unknown) => run({ $queryRaw: tryLock }) } as unknown as PrismaService,
    { send } as unknown as EmailProvider,
    { queue: { name: 'q', backend: { client: Promise.resolve(client) } } } as unknown as MessageReleaseQueue,
  );
  return { check, send, findFirst, client, tryLock };
};

describe('backup freshness (missed-run detection)', () => {
  it('is off unless BACKUP_MAX_AGE_HOURS is set; a malformed value fails at boot', async () => {
    const { check, findFirst } = make(undefined, null);
    expect(await check.check(at('2026-12-18T00:00:00Z'))).toBe('off');
    expect(findFirst).not.toHaveBeenCalled();
    expect(() => make('26h', null)).toThrow('BACKUP_MAX_AGE_HOURS');
    expect(() => make('0', null)).toThrow('BACKUP_MAX_AGE_HOURS');
  });

  it('quiet while the newest complete backup is recent; alerts once a day when it is too old or missing', async () => {
    expect(await make('26', '2026-12-17T17:00:00Z').check.check(at('2026-12-18T18:59:00Z'))).toBe('ok');

    const { check, send } = make('26', '2026-12-17T17:00:00Z');
    expect(await check.check(at('2026-12-18T19:00:00Z'))).toBe('alerted');
    expect(await check.check(at('2026-12-18T20:00:00Z'))).toBe('stale'); // no second email within 24 h
    expect(await check.check(at('2026-12-19T19:00:00Z'))).toBe('alerted');
    expect(send.mock.calls.map(([m]) => m.subject)).toEqual(['No complete backup for 26 hours', 'No complete backup for 50 hours']);

    const never = make('26', null);
    expect(await never.check.check(at('2026-12-18T00:00:00Z'))).toBe('alerted');
    expect(never.send.mock.calls[0]![0].subject).toBe('No complete backup has been recorded');
  });

  it('a restarted worker keeps quiet about a reported incident; a new backup ends it, and the next stale one alerts at once', async () => {
    const store = new Map<string, string>();
    const start = (last: string | null) => make('26', last, undefined, store);
    expect(await start(null).check.check(at('2026-12-18T00:00:00Z'))).toBe('alerted');
    const restarted = start(null);
    expect(await restarted.check.check(at('2026-12-18T01:00:00Z'))).toBe('stale');
    expect(restarted.send).not.toHaveBeenCalled();
    expect(await start('2026-12-16T20:00:00Z').check.check(at('2026-12-18T02:00:00Z'))).toBe('alerted'); // another incident, 2 h later
  });

  it('only the checker holding the lock sends; without Redis it still alerts', async () => {
    const second = make('26', null);
    second.tryLock.mockResolvedValueOnce([{ ok: false }]);
    expect(await second.check.check(at('2026-12-18T00:00:00Z'))).toBe('stale');
    expect(second.send).not.toHaveBeenCalled();

    const noRedis = make('26', null);
    noRedis.client.get.mockRejectedValue(new Error('down'));
    noRedis.client.set.mockRejectedValue(new Error('down'));
    expect(await noRedis.check.check(at('2026-12-18T00:00:00Z'))).toBe('alerted');
  });

  it('logs instead of throwing when the alert send or the query fails; without OPS_ALERT_EMAIL it only logs', async () => {
    const failing = make('26', null);
    failing.send.mockRejectedValueOnce(new Error('graph down'));
    expect(await failing.check.check(at('2026-12-18T00:00:00Z'))).toBe('stale');
    expect(failing.client.set).not.toHaveBeenCalled(); // not recorded as sent
    expect(await failing.check.check(at('2026-12-18T01:00:00Z'))).toBe('alerted'); // a failed send is retried next hour

    const noInbox = make('26', null, '');
    expect(await noInbox.check.check(at('2026-12-18T00:00:00Z'))).toBe('stale');
    expect(noInbox.send).not.toHaveBeenCalled();

    const dbDown = make('26', null);
    dbDown.findFirst.mockRejectedValueOnce(new Error('connection refused'));
    expect(await dbDown.check.check(at('2026-12-18T00:00:00Z'))).toBe('error');
  });
});
