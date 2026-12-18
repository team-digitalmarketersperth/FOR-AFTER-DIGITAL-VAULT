import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmailProvider } from './email-provider.js';

const DAY = 86_400_000;
export const WARN_DAYS = 60;
export const ALERT_DAYS = 30;

/** Days until `expiresAt` (rounded down), or null when unset. Throws on a malformed date so a typo is seen at boot. */
export function daysLeft(expiresAt: string | undefined, now: Date): number | null {
  if (!expiresAt?.trim()) return null;
  const at = new Date(expiresAt);
  if (Number.isNaN(at.getTime())) throw new Error('MS_CLIENT_SECRET_EXPIRES_AT must be an ISO date.');
  return Math.floor((at.getTime() - now.getTime()) / DAY);
}

/**
 * Step 3: the Microsoft Graph client secret's expiry (MS_CLIENT_SECRET_EXPIRES_AT: the date Entra shows, metadata
 * only, never the secret). Once a day in the worker: a warning log from 60 days, and an ops alert email from 30
 * days. The alert travels through the same Graph credential, so it must come early: after expiry nothing can be sent.
 * shortcut: one email per day per worker start inside 30 days (no dedup store); add one if that becomes noisy.
 */
@Injectable()
export class CredentialExpiryCheck implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(CredentialExpiryCheck.name);
  private timer?: NodeJS.Timeout;
  private readonly expiresAt?: string;
  private readonly alertTo: string | null;

  constructor(
    config: ConfigService,
    private readonly email: EmailProvider,
  ) {
    this.expiresAt = config.get<string>('MS_CLIENT_SECRET_EXPIRES_AT');
    this.alertTo = config.get<string>('OPS_ALERT_EMAIL')?.trim() || null;
    daysLeft(this.expiresAt, new Date()); // validate at boot
  }

  onApplicationBootstrap(): void {
    void this.check();
    this.timer = setInterval(() => void this.check(), DAY);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  async check(now = new Date()): Promise<'unset' | 'ok' | 'warned' | 'alerted'> {
    const days = daysLeft(this.expiresAt, now);
    if (days === null) return 'unset';
    if (days > WARN_DAYS) return 'ok';
    this.logger.warn(`graph_credential_expiring days_left ${days}`);
    if (days > ALERT_DAYS || !this.alertTo) return 'warned';
    const subject = days < 0 ? 'Microsoft Graph client secret has expired' : `Microsoft Graph client secret expires in ${days} days`;
    const text = `For After operations alert\n\n${subject} (${this.expiresAt}).\n\nAll email (sign-in codes, release notifications, billing notices, these alerts) stops when it expires. Follow the rotation procedure: add a new secret in Entra, set MS_CLIENT_SECRET and MS_CLIENT_SECRET_EXPIRES_AT on every consumer, verify a send, then remove the old secret.\n`;
    try {
      await this.email.send({ kind: 'ops-alert', to: this.alertTo, subject, text, html: `<pre>${text.replace(/[<>&]/g, '')}</pre>` });
      return 'alerted';
    } catch {
      this.logger.error(`graph_credential_alert_failed days_left ${days}`);
      return 'warned';
    }
  }
}
