import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import argon2 from 'argon2';
import { createHash, randomBytes } from 'node:crypto';
import type { AuditActor } from '../audit/audit-log.service.js';
import { UserRole, UserStatus } from '../generated/prisma/client.js';
import { normalizeIp } from '../ip-blocks/ip-block.service.js';
import { positiveInt } from '../media/media.service.js';
import { RedisService } from '../redis/redis.service.js';
import { refundInWindow, reserveInWindow } from '../redis/window-refund.js';
import { SafeUser, UsersService } from '../users/users.service.js';
import { AuthTokensService } from './auth-tokens.service.js';
import { ChangeEmailDto } from './dto/account-token.dto.js';
import { ChangePasswordDto } from './dto/change-password.dto.js';
import { LoginDto } from './dto/login.dto.js';
import { maskEmail, RegisterDto } from './dto/register.dto.js';

// PROD-006: also the answer for the right password on an unverified Customer
// account, so signing in cannot tell whether a registration created an account.
export const INVALID_CREDENTIALS =
  "Invalid email or password. If you've just created your account, confirm your email address first.";
/** PROD-006: one answer for a new address and an existing one. */
export const REGISTRATION_RECEIVED =
  'Check your email to finish setting up your account.';
/** REGISTRATION_ALLOWLIST set and the address is not on it (a closed demo). */
export const REGISTRATION_CLOSED = 'New sign-ups are closed. Ask the For After team for an invitation.';
// One answer for a wrong, expired, used or superseded link.
export const INVALID_LINK = 'This link is invalid or has expired.';
const EMAIL_TAKEN = 'An account with this email already exists.';
// At most one "this address already has an account" email per account per day.
const ACCOUNT_EXISTS_NOTICE_SECONDS = 86_400;
// Same text for every email, known or not, so the limit reveals nothing.
export const TOO_MANY_SIGN_INS =
  'Too many sign-in attempts. Please wait a few minutes and try again.';
type RequestMeta = { ip?: string; userAgent?: string };
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const hashingLog = new Logger('PasswordHashing');
/**
 * argon2 runs natively. When the process cannot get memory its allocation fails and it rejects with a bare
 * Error ("Memory allocation error") carrying no JS stack: that reached sign-in as an anonymous 500 with nothing in
 * the log. Its messages are fixed library strings (never the password or hash), so the message is logged; an
 * allocation failure is temporary, so it answers 503. Anything else still fails as before, but named.
 */
export async function passwordHashing<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    const message = err instanceof Error ? err.message.slice(0, 80) : typeof err;
    hashingLog.error(`password_hashing_failed (argon2: ${message})`);
    if (message === 'Memory allocation error') {
      throw new ServiceUnavailableException('Service temporarily unavailable. Please try again shortly.');
    }
    throw err;
  }
}
const argon2id = (password: string) =>
  passwordHashing(argon2.hash(password, { type: argon2.argon2id }));

@Injectable()
export class AuthService {
  // Verified against when the email is unknown, so "no such user" costs the
  // same time as "wrong password" and timing does not reveal which emails exist.
  private readonly dummyHash = argon2.hash(randomBytes(32), {
    type: argon2.argon2id,
  });

  private readonly logger = new Logger(AuthService.name);
  // PROD-004, two fixed windows on top of the per-IP route throttle:
  // - per account AND client IP: one IP spends only its own budget, so it can
  //   no longer lock the owner out from somewhere else;
  // - per account across all IPs: bounds distributed guessing. Only requests
  //   that passed the first window count here, so a refused IP adds nothing.
  private readonly attemptLimit: number;
  private readonly accountAttemptLimit: number;
  private readonly attemptWindowSeconds: number;

  constructor(
    private readonly users: UsersService,
    private readonly tokens: AuthTokensService,
    private readonly redis: RedisService,
    config: ConfigService,
  ) {
    this.attemptLimit = positiveInt(config, 'LOGIN_ATTEMPT_LIMIT', 10);
    this.accountAttemptLimit = positiveInt(config, 'LOGIN_ACCOUNT_ATTEMPT_LIMIT', 30);
    this.attemptWindowSeconds = positiveInt(config, 'LOGIN_ATTEMPT_WINDOW_SECONDS', 900);
    // Demo/closed deployments: only these addresses (or @domains) may register, so a public URL cannot make the
    // app email arbitrary people. Unset = open registration.
    this.registrationAllowlist = (config.get<string>('REGISTRATION_ALLOWLIST') ?? '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
  }

  private readonly registrationAllowlist: string[];

  /**
   * PROD-006: the same answer, status and work (one Argon2id hash) whether or
   * not the address already has an account; every email goes out in the
   * background. A new address gets an unverified account and a verification
   * link (signing in needs it, validateLogin). An existing active Customer
   * gets one "you already have an account" email a day at most, carrying a
   * reset link: the way back in for a forgotten password or a lost
   * verification email. The registrant's password never touches an existing
   * account, and neither does their marketing choice.
   */
  async register(dto: RegisterDto, meta: RequestMeta = {}): Promise<{ message: string }> {
    const email = dto.email.toLowerCase();
    if (
      this.registrationAllowlist.length &&
      !this.registrationAllowlist.some((a) => (a.startsWith('@') ? email.endsWith(a) : email === a))
    ) {
      // The same answer for every address outside the list, whether or not it has an account.
      throw new ForbiddenException(REGISTRATION_CLOSED);
    }
    const passwordHash = await argon2id(dto.password);
    const existing = await this.users.findByEmail(dto.email);
    if (existing) {
      void this.noticeExistingAccount(existing);
      return { message: REGISTRATION_RECEIVED };
    }
    try {
      const user = await this.users.createUser({
        email: dto.email,
        passwordHash,
        firstName: dto.firstName,
        lastName: dto.lastName,
        ...(dto.productNews && dto.productNewsWording && { marketingConsentFrom: { ...meta, wording: dto.productNewsWording } }),
      });
      void this.tokens.sendVerification(user);
    } catch (err) {
      // A concurrent registration of the same address won the unique index.
      if (!(err instanceof ConflictException)) throw err;
      const winner = await this.users.findByEmail(dto.email);
      if (winner) void this.noticeExistingAccount(winner);
    }
    return { message: REGISTRATION_RECEIVED };
  }

  private async noticeExistingAccount(user: SafeUser) {
    if (user.role !== UserRole.CUSTOMER || user.status !== UserStatus.ACTIVE) return;
    try {
      // Deduplicated per account across instances; the route throttle and the
      // per-account token cap (AuthTokensService) bound it further.
      const first = await this.redis.client.set(
        `for_after:account_exists_notice:${sha256(user.email)}`,
        '1',
        { condition: 'NX', expiration: { type: 'EX', value: ACCOUNT_EXISTS_NOTICE_SECONDS } },
      );
      if (first !== 'OK') return;
      await this.tokens.sendAccountExistsNotice(user);
    } catch {
      this.logger.warn(`account_exists_notice_failed ${maskEmail(user.email)}`);
    }
  }

  /**
   * Answers nothing about the email: callers do not await it, so neither the
   * response nor its timing depends on whether an account exists.
   */
  async resendVerification(email: string): Promise<void> {
    const user = await this.users.findByEmail(email);
    if (user?.status === UserStatus.ACTIVE && !user.emailVerifiedAt) {
      await this.tokens.sendVerification(user);
    }
  }

  /** Same contract as resendVerification. Customers only: admins recover through ops. */
  async requestPasswordReset(email: string): Promise<void> {
    const user = await this.users.findByEmail(email);
    if (user?.status === UserStatus.ACTIVE && user.role === UserRole.CUSTOMER) {
      await this.tokens.sendPasswordReset(user);
    }
  }

  async verifyEmail(
    token: string,
    meta: { ip?: string; userAgent?: string },
  ): Promise<void> {
    if (!(await this.tokens.verifyEmail(token, meta))) {
      throw new BadRequestException(INVALID_LINK);
    }
  }

  /** No session is created: the Customer signs in with the new password. */
  async resetPassword(
    token: string,
    newPassword: string,
    meta: { ip?: string; userAgent?: string },
  ): Promise<void> {
    const hash = await argon2id(newPassword);
    const email = await this.tokens.resetPassword(token, hash, meta);
    if (!email) throw new BadRequestException(INVALID_LINK);
    // The owner proved the inbox and replaced the password: guesses at the old
    // one no longer matter, so every window of this account (all-IP and each
    // IP's, the owner's own typos included) starts afresh, in one DEL. This
    // does not stop a distributed attacker locking it again (PROD-004 limit).
    // Best effort: the reset is already committed; if Redis fails here the
    // windows simply run out (at most 15 minutes) and the warning is logged.
    await this.redis.client
      .del([this.accountAttemptKey(email), this.ipAttemptKey(email)])
      .catch(() => this.logger.warn(`login_attempts_clear_failed ${maskEmail(email)}`));
  }

  /** An invited ADMIN's first password; then the normal admin sign-in (TOTP setup). */
  async acceptAdminInvitation(token: string, newPassword: string, meta: { ip?: string; userAgent?: string }): Promise<void> {
    const hash = await argon2id(newPassword);
    if (!(await this.tokens.acceptAdminInvitation(token, hash, meta))) {
      throw new BadRequestException(INVALID_LINK);
    }
  }

  private accountAttemptKey(email: string) {
    return `for_after:login_attempts:${sha256(email)}`;
  }

  /** One hash per account, one field per IP: a reset clears all of them at once. */
  private ipAttemptKey(email: string) {
    return `for_after:login_attempts:${sha256(email)}:ip`;
  }

  /** One fixed window: INCR and its expiry together, so the window is never extended. */
  private async count(key: string): Promise<number> {
    const [n] = (await this.redis.client
      .multi()
      .incr(key)
      .expire(key, this.attemptWindowSeconds, 'NX')
      .exec()) as unknown as [number];
    return n;
  }

  /**
   * Counted before the password check, atomically, so concurrent requests
   * cannot exceed either limit and a refused request never costs an Argon2id
   * verification. Any email counts, known or not (no enumeration); keys expire
   * with their window. Redis down → the error propagates: fails closed, like
   * the route throttler. Customers and admins share this (admins then TOTP).
   */
  async validateLogin(dto: LoginDto, rawIp?: string): Promise<SafeUser> {
    const ipField = sha256(normalizeIp(rawIp) ?? 'unknown');
    const refuse = () => {
      this.logger.warn(`login_rate_limited ${maskEmail(dto.email)}`);
      return new HttpException(TOO_MANY_SIGN_INS, HttpStatus.TOO_MANY_REQUESTS);
    };
    const ipKey = this.ipAttemptKey(dto.email);
    // The account's IP windows share one expiry (one hash, one field per IP).
    const ip = await reserveInWindow(this.redis.client, ipKey, this.attemptWindowSeconds, ipField);
    if (ip.count > this.attemptLimit) throw refuse();
    if ((await this.count(this.accountAttemptKey(dto.email))) > this.accountAttemptLimit) {
      // No password was checked: give this IP its count back, so the owner's
      // own retries during someone else's lockout never outlast that lockout.
      // Only to the window it was taken from (Readiness F): if that window ended
      // meanwhile, a new window is never decremented (no bonus guess). Best effort.
      await refundInWindow(this.redis.client, ipKey, ip.windowEndsAt, ipField).catch(() =>
        this.logger.warn(`login_attempts_refund_failed ${maskEmail(dto.email)}`),
      );
      throw refuse();
    }
    const found = await this.users.findByEmail(dto.email);
    const valid = await passwordHashing(
      (async () => argon2.verify(found?.passwordHash ?? (await this.dummyHash), dto.password))(),
    );
    if (!found || !valid) throw new UnauthorizedException(INVALID_CREDENTIALS);
    // PROD-006: no Customer session before the address is verified. Same
    // answer as a wrong password; the owner gets a fresh link (capped per hour).
    if (found.role === UserRole.CUSTOMER && !found.emailVerifiedAt) {
      if (found.status === UserStatus.ACTIVE) void this.tokens.sendVerification(found);
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }
    // This IP proved the password: its own window restarts. The all-IP window
    // keeps counting (successes included), so it stays a hard bound.
    await this.redis.client.hDel(this.ipAttemptKey(dto.email), ipField);

    const { passwordHash: _omit, ...user } = found;
    // Status is checked only after the password, so it cannot be probed without it.
    // Deny by default: only ACTIVE may sign in. PASSED access is an open
    // business decision, so it is refused alongside SUSPENDED and DELETED.
    if (user.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException('This account cannot sign in.');
    }
    return user;
  }

  /**
   * Re-authenticates with the current password, then stores the new Argon2id
   * hash. The caller (already ACTIVE via SessionAuthGuard) re-issues its own
   * session; every other session ends through passwordChangedAt. A wrong
   * current password is 400, not 401: 401 means "your session ended" here.
   */
  async changePassword(
    userId: string,
    dto: ChangePasswordDto,
    actor: AuditActor,
  ): Promise<void> {
    await this.verifyCurrentPassword(userId, dto.currentPassword);
    if (dto.newPassword === dto.currentPassword) {
      throw new BadRequestException(
        'Choose a new password that is different from your current one.',
      );
    }
    await this.users.updatePassword(
      userId,
      await argon2id(dto.newPassword),
      actor,
    );
  }

  /**
   * Re-authentication for sensitive changes (password, email): the one check
   * against the stored Argon2id hash. 400, not 401: 401 means "your session
   * ended" to the app.
   */
  private async verifyCurrentPassword(userId: string, password: string) {
    const hash = await this.users.findPasswordHash(userId);
    if (!hash || !(await passwordHashing(argon2.verify(hash, password)))) {
      throw new BadRequestException('Your current password is incorrect.');
    }
  }

  /**
   * Phase 08. Password first, so nothing about the new address can be probed
   * without it. User.email is not touched here: the link sent to the new
   * address carries the change. Answers with the masked pending address.
   */
  async requestEmailChange(
    user: SafeUser,
    dto: ChangeEmailDto,
    meta: RequestMeta,
  ): Promise<{ pendingEmail: string }> {
    await this.verifyCurrentPassword(user.id, dto.currentPassword);
    if (dto.newEmail === user.email) {
      throw new BadRequestException('This is already your email address.');
    }
    return this.issueEmailChange(user, dto.newEmail, meta);
  }

  /** A fresh link for the pending address (the old link stops working). */
  async resendEmailChange(
    user: SafeUser,
    meta: RequestMeta,
  ): Promise<{ pendingEmail: string }> {
    const pending = await this.tokens.pendingEmailChange(user.id);
    if (!pending) {
      throw new BadRequestException(
        'There is no email change waiting to be verified.',
      );
    }
    return this.issueEmailChange(user, pending, meta);
  }

  private async issueEmailChange(
    user: SafeUser,
    newEmail: string,
    meta: RequestMeta,
  ): Promise<{ pendingEmail: string }> {
    // Readiness F (enumeration): the same answer, token and hourly cap whether or not the address already has an
    // account. A taken address is sent nothing (no mail to someone else's inbox); its request simply never confirms,
    // and the unique index would refuse it at confirmation anyway.
    const taken = !!(await this.users.findByEmail(newEmail));
    const token = await this.tokens.requestEmailChange(user.id, newEmail, meta);
    if (!token) {
      throw new HttpException(
        'Too many email change requests. Please try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (!taken) void this.tokens.sendEmailChange(user, newEmail, token);
    return { pendingEmail: maskEmail(newEmail) };
  }

  async cancelEmailChange(userId: string): Promise<void> {
    await this.tokens.cancelEmailChange(userId);
  }

  /**
   * The link alone authorizes this one change (no session needed). Every
   * session of the account ends; the old address is told, in the background.
   */
  async confirmEmailChange(token: string, meta: RequestMeta): Promise<void> {
    const outcome = await this.tokens.confirmEmailChange(token, meta);
    if (outcome.result === 'invalid') {
      throw new BadRequestException(INVALID_LINK);
    }
    if (outcome.result === 'taken') {
      throw new ConflictException(EMAIL_TAKEN);
    }
    void this.tokens.sendEmailChangedNotice(
      outcome.userId,
      outcome.oldEmail,
      outcome.firstName,
    );
  }
}
