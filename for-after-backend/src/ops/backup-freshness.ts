import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmailProvider } from '../email/email-provider.js';
import { PrismaService } from '../prisma/prisma.service.js';

const HOUR = 3_600_000;

/**
 * Step 3: missed-run detection for the daily backup (scripts/ops/vault-backup.mjs writes a BACKUP_COMPLETED audit row
 * after each complete run). Hourly in the worker: when the newest row is older than BACKUP_MAX_AGE_HOURS, or there is
 * none, an ops alert email goes to OPS_ALERT_EMAIL. A failed run, a cron that never fires and a deleted backup service
 * all look the same here. Unset BACKUP_MAX_AGE_HOURS = off (development, tests).
 * shortcut: at most one alert per 24 h per worker process (no dedup store); a restart may repeat it once.
 */
@Injectable()
export class BackupFreshnessCheck implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(BackupFreshnessCheck.name);
  private readonly maxAgeHours: number | null;
  private readonly alertTo: string | null;
  private timer?: NodeJS.Timeout;
  private lastAlertAt = 0;

  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly email: EmailProvider,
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
    if (ageHours !== null && ageHours < this.maxAgeHours) return 'ok';
    this.logger.warn(`backup_stale last ${last?.toISOString() ?? 'never'} max_age_hours ${this.maxAgeHours}`);
    if (!this.alertTo || now.getTime() - this.lastAlertAt < 24 * HOUR) return 'stale';
    const subject = last ? `No complete backup for ${ageHours} hours` : 'No complete backup has been recorded';
    const text = `For After operations alert\n\n${subject} (last: ${last?.toISOString() ?? 'never'}; limit ${this.maxAgeHours} h).\n\nCheck the backup cron service's latest runs and logs, fix the cause, then run it once and confirm "[backup] complete".\n`;
    try {
      await this.email.send({ kind: 'ops-alert', to: this.alertTo, subject, text, html: `<pre>${text.replace(/[<>&]/g, '')}</pre>` });
      this.lastAlertAt = now.getTime();
      return 'alerted';
    } catch {
      this.logger.error('backup_stale_alert_failed');
      return 'stale';
    }
  }
}
