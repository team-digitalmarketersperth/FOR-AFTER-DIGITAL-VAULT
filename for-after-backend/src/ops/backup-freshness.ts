import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmailProvider } from '../email/email-provider.js';
import { within } from '../health/worker-heartbeat.js';
import { MessageReleaseQueue } from '../message-release/message-release-queue.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

const HOUR = 3_600_000;
const REDIS_TIMEOUT_MS = 5000;

/**
 * Step 3: missed-run detection for the daily backup (scripts/ops/vault-backup.mjs writes a BACKUP_COMPLETED audit row
 * after each complete run). Hourly in the worker: when the newest row is older than BACKUP_MAX_AGE_HOURS, or there is
 * none, an ops alert email goes to OPS_ALERT_EMAIL. A failed run, a cron that never fires and a deleted backup service
 * all look the same here. Unset BACKUP_MAX_AGE_HOURS = off (development, tests).
 * One alert per 24 h while the same backup stays the newest, across restarts and workers: queue Redis remembers the
 * last accepted alert. Not exactly once: a crash between acceptance and that write, or lost Redis data, repeats it.
 */
@Injectable()
export class BackupFreshnessCheck implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(BackupFreshnessCheck.name);
  private readonly maxAgeHours: number | null;
  private readonly alertTo: string | null;
  private timer?: NodeJS.Timeout;

  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly email: EmailProvider,
    private readonly releases: MessageReleaseQueue,
  ) {
    const raw = config.get<string>('BACKUP_MAX_AGE_HOURS')?.trim();
    if (raw && !/^[1-9]\d{0,3}$/.test(raw)) throw new Error('BACKUP_MAX_AGE_HOURS must be a whole number of hours (1-9999).');
    this.maxAgeHours = raw ? Number(raw) : null;
    this.alertTo = config.get<string>('OPS_ALERT_EMAIL')?.trim() || null;
  }

  onApplicationBootstrap(): void {
    if (this.maxAgeHours === null) return;
    void this.check();
    this.timer = setInterval(() => void this.check(), HOUR);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  async check(now = new Date()): Promise<'off' | 'ok' | 'stale' | 'alerted' | 'error'> {
    if (this.maxAgeHours === null) return 'off';
    let last: Date | null;
    try {
      const row = await this.prisma.auditLog.findFirst({
        where: { eventType: 'BACKUP_COMPLETED' },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      last = row?.createdAt ?? null;
    } catch {
      this.logger.error('backup_freshness_check_failed');
      return 'error';
    }
    const ageHours = last ? Math.floor((now.getTime() - last.getTime()) / HOUR) : null;
    const newest = last?.toISOString() ?? 'never';
    if (ageHours !== null && ageHours < this.maxAgeHours) {
      this.logger.log(`backup_fresh last ${newest} max_age_hours ${this.maxAgeHours}`); // shows that the check runs
      return 'ok';
    }
    this.logger.warn(`backup_stale last ${newest} max_age_hours ${this.maxAgeHours}`);
    const to = this.alertTo;
    if (!to) return 'stale';
    const subject = last ? `No complete backup for ${ageHours} hours` : 'No complete backup has been recorded';
    const text = `For After operations alert\n\n${subject} (last: ${newest}; limit ${this.maxAgeHours} h).\n\nCheck the backup cron service's latest runs and logs, fix the cause, then run it once and confirm "[backup] complete".\n`;
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          // One checker at a time; the lock goes with the transaction, also when the worker dies.
          const [lock] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext('backup-freshness-alert')) AS ok`;
          if (!lock?.ok || (await this.alertedRecently(newest, now))) return 'stale';
          await this.email.send({ kind: 'ops-alert', to, subject, text, html: `<pre>${text.replace(/[<>&]/g, '')}</pre>` });
          await this.redis((client) => client.set(this.alertKey, `${now.getTime()} ${newest}`));
          return 'alerted';
        },
        { timeout: 60_000 },
      );
    } catch {
      this.logger.error('backup_stale_alert_failed');
      return 'stale';
    }
  }

  private get alertKey() {
    return `for_after:${this.releases.queue.name}:backup-alert`;
  }

  /** False when Redis cannot answer: a repeated alert is better than a lost one. */
  private async alertedRecently(newest: string, now: Date): Promise<boolean> {
    const [at, episode] = ((await this.redis((client) => client.get(this.alertKey))) ?? '').split(' ');
    return episode === newest && now.getTime() - Number(at) < 24 * HOUR;
  }

  private async redis<T>(run: (client: Awaited<MessageReleaseQueue['queue']['backend']['client']>) => Promise<T>): Promise<T | null> {
    try {
      return await within((async () => run(await this.releases.queue.backend.client))(), REDIS_TIMEOUT_MS);
    } catch {
      this.logger.warn('backup_alert_state_unavailable');
      return null;
    }
  }
}
