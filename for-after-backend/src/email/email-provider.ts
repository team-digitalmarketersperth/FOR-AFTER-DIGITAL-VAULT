import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Resend } from 'resend';
import { maskEmail } from '../auth/dto/register.dto.js';
import { positiveInt } from '../media/media.service.js';

/** The transactional emails For After sends (Step 24, Phase 04). Nothing else. */
export type EmailKind =
  | 'recipient-otp'
  | 'trusted-contact-otp'
  | 'message-released'
  | 'death-safety'
  | 'verify-email'
  | 'reset-password'
  // PROD-006: a registration used an address that already has an account.
  | 'account-exists'
  | 'admin-invitation'
  | 'change-email'
  | 'email-changed'
  | 'trusted-contact-invitation'
  | 'ops-alert'
  // Notification centre Step 2: a SUPER_ADMIN's test of a saved announcement, to themselves only.
  | 'announcement-test'
  // Step 4: one Customer's copy of a confirmed broadcast (one recipient per email).
  | 'announcement'
  // Step 3: renewal payment failed, grace reminder/end, recovered, cancelled for non-payment (src/billing-notices).
  | 'billing-notice'
  // `npm run email:send-test` only (src/email/send-test-email.ts).
  | 'provider-test';

export type EmailMessage = {
  kind: EmailKind;
  to: string;
  subject: string;
  html: string;
  text: string;
  /**
   * Same key → the provider sends once where it supports keys (Resend: 24
   * hours). Microsoft Graph has none and ignores it. The app's own guards
   * (SENT rows, claimed attempts) come first.
   */
  idempotencyKey?: string;
};

/**
 * A failed send. `code` is a short, safe category (never a provider response
 * body); `retryable` says whether trying again later can help.
 */
export class EmailSendError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
    /** The provider's Retry-After (throttling), when it sent one. */
    readonly retryAfterMs?: number,
    /** The connection failed after the request may have reached the provider: it may have been accepted (a retry can duplicate). */
    readonly mayHaveBeenAccepted = false,
  ) {
    super(`email_send_failed: ${code}`);
    this.name = 'EmailSendError';
  }
}

/**
 * The one way the app sends email. Business code (OTP, release, death
 * verification) depends on this, never on Microsoft Graph or Resend, so the provider can change
 * without touching them. Implementations throw EmailSendError on failure.
 */
export abstract class EmailProvider {
  abstract readonly name: string;
  abstract send(
    message: EmailMessage,
  ): Promise<{ providerMessageId: string | null }>;
}

// Resend error names that a later attempt can fix; everything else (bad key,
// unverified sender, invalid address, …) is permanent and must not be retried.
const RETRYABLE = new Set([
  'rate_limit_exceeded',
  'daily_quota_exceeded',
  'concurrent_idempotent_requests',
  'application_error',
  'internal_server_error',
]);

/** Optional, not active. Logs ids and categories only: never the key, body or code. */
export class ResendEmailProvider extends EmailProvider {
  readonly name = 'resend';
  private readonly logger = new Logger('ResendEmailProvider');

  constructor(
    private readonly client: Pick<Resend, 'emails'>,
    private readonly from: string,
    private readonly timeoutMs: number,
  ) {
    super();
  }

  async send(message: EmailMessage) {
    const { kind, to, subject, html, text, idempotencyKey } = message;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new EmailSendError('timeout', true)),
        this.timeoutMs,
      );
    });
    try {
      const { data, error } = await Promise.race([
        this.client.emails.send(
          {
            from: this.from,
            to,
            subject,
            html,
            text,
            tags: [{ name: 'kind', value: kind.replaceAll('-', '_') }],
          },
          idempotencyKey ? { idempotencyKey } : undefined,
        ),
        timeout,
      ]);
      if (error) {
        const retryable =
          error.statusCode === null || RETRYABLE.has(error.name);
        throw new EmailSendError(error.name, retryable);
      }
      this.logger.log(`email_sent ${kind} to ${maskEmail(to)} id ${data?.id}`);
      return { providerMessageId: data?.id ?? null };
    } catch (err) {
      const failure =
        err instanceof EmailSendError
          ? err
          : new EmailSendError('network_error', true);
      this.logger.warn(
        `email_send_failed ${kind} to ${maskEmail(to)} (code: ${failure.code}, retryable: ${failure.retryable})`,
      );
      throw failure;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Local development only (refused unless NODE_ENV=development): prints the
 * plain-text email, sign-in codes included, so codes can be read from the API
 * console or a teed log. Nothing is sent.
 */
export class ConsoleEmailProvider extends EmailProvider {
  readonly name = 'console';
  private readonly logger = new Logger('EmailProvider');

  send({ kind, to, subject, text }: EmailMessage) {
    this.logger.warn(
      `[DEV ONLY] Email (${kind}) to ${maskEmail(to)} | ${subject} | ${text.replace(/\s+/g, ' ').trim()}`,
    );
    return Promise.resolve({ providerMessageId: null });
  }
}

/** No provider configured: every send fails permanently, nothing leaves. */
export class DisabledEmailProvider extends EmailProvider {
  readonly name = 'disabled';

  send(): Promise<{ providerMessageId: string | null }> {
    return Promise.reject(new EmailSendError('email_disabled', false));
  }
}

const URL_RE = /^https?:\/\/[^\s/]+(:\d+)?$/;
export const ADDRESS_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
/** Providers that really deliver; production must use one of them. */
const REAL_PROVIDERS = ['microsoft', 'resend'];

/** Server-side only. Validated at startup; secrets are never logged. */
export const emailSettings = (config: ConfigService) => {
  const nodeEnv = config.get<string>('NODE_ENV');
  const provider = config.get<string>('EMAIL_PROVIDER') || 'disabled';
  if (![...REAL_PROVIDERS, 'console', 'disabled'].includes(provider)) {
    throw new Error(
      'EMAIL_PROVIDER must be "microsoft", "resend", "console" or "disabled".',
    );
  }
  if (nodeEnv === 'production' && !REAL_PROVIDERS.includes(provider)) {
    throw new Error(
      'EMAIL_PROVIDER must be "microsoft" or "resend" in production.',
    );
  }
  if (provider === 'console' && nodeEnv !== 'development') {
    throw new Error(
      'EMAIL_PROVIDER=console is only allowed with NODE_ENV=development. It logs sign-in codes.',
    );
  }
  const appBaseUrl = (config.get<string>('APP_BASE_URL') || '').replace(
    /\/+$/,
    '',
  );
  if (provider !== 'disabled' && !URL_RE.test(appBaseUrl)) {
    throw new Error(
      'APP_BASE_URL must be the app origin, e.g. http://localhost:3000 (no path).',
    );
  }
  if (nodeEnv === 'production' && !appBaseUrl.startsWith('https://')) {
    throw new Error('APP_BASE_URL must use https in production.');
  }
  return {
    provider,
    appBaseUrl,
    fromName: config.get<string>('EMAIL_FROM_NAME') || 'For After',
    fromAddress: config.get<string>('EMAIL_FROM_ADDRESS') || '',
    timeoutMs: positiveInt(config, 'EMAIL_SEND_TIMEOUT_MS', 10_000),
  };
};
export type EmailSettings = ReturnType<typeof emailSettings>;

export const createEmailProvider = (config: ConfigService): EmailProvider => {
  const settings = emailSettings(config);
  if (settings.provider === 'console') return new ConsoleEmailProvider();
  if (settings.provider === 'disabled') return new DisabledEmailProvider();
  // Built by emailProviderFor (email-provider.factory.ts), with its own settings.
  if (settings.provider === 'microsoft')
    throw new Error('EMAIL_PROVIDER=microsoft: use emailProviderFor().');
  const apiKey = config.get<string>('RESEND_API_KEY');
  if (!apiKey)
    throw new Error('RESEND_API_KEY is not set (EMAIL_PROVIDER=resend).');
  if (!ADDRESS_RE.test(settings.fromAddress)) {
    throw new Error(
      'EMAIL_FROM_ADDRESS must be a sender address on a domain verified in Resend.',
    );
  }
  const fromName = settings.fromName.replace(/["\\<>\r\n]/g, '');
  // Name quoted, so a comma or angle bracket in it can't change the header.
  const from = `"${fromName}" <${settings.fromAddress}>`;
  return new ResendEmailProvider(new Resend(apiKey), from, settings.timeoutMs);
};
