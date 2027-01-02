import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import argon2 from 'argon2';
import { fakeRedis } from '../../test/fake-redis.js';
import type { RedisService } from '../redis/redis.service.js';
import { UserRole, UserStatus } from '../generated/prisma/client.js';
import type { SafeUser, UsersService } from '../users/users.service.js';
import { AuthTokensService } from './auth-tokens.service.js';
import {
  AuthService,
  INVALID_CREDENTIALS,
  INVALID_LINK,
  REGISTRATION_CLOSED,
  REGISTRATION_RECEIVED,
  TOO_MANY_SIGN_INS,
} from './auth.service.js';

// Argon2id is deliberately slow; with the whole suite running in parallel a
// test here can exceed the 5 s default, so this file gets more headroom.
vi.setConfig({ testTimeout: 20_000 });

const PASSWORD = 'StrongPassword123!';

const storedUser = async (
  status: UserStatus = UserStatus.ACTIVE,
  over: { role?: UserRole; emailVerifiedAt?: Date | null } = {},
) => ({
  id: 'u1',
  email: 'lisa@example.com',
  firstName: 'Lisa',
  lastName: 'Smith',
  role: UserRole.CUSTOMER as UserRole,
  status,
  emailVerifiedAt: new Date() as Date | null,
  ...over,
  twoFactorEnabled: false,
  createdAt: new Date(),
  // Fixture only: verify follows the hash's own parameters, so a cheap stored hash keeps the ~90-attempt limit tests
  // off the 20 s budget under a loaded parallel run (production cost made one time out at 20 s locally). Product hashing
  // is unchanged; the register/reset tests below still verify hashes the service itself produced.
  passwordHash: await argon2.hash(PASSWORD, { type: argon2.argon2id, memoryCost: 1024, timeCost: 1 }),
});

// Phase 04 token side: covered by auth-tokens.service.spec and the e2e suite.
const tokens = {
  sendVerification: vi.fn().mockResolvedValue(undefined),
  sendPasswordReset: vi.fn().mockResolvedValue(undefined),
  sendAccountExistsNotice: vi.fn().mockResolvedValue(undefined),
  verifyEmail: vi.fn(),
  resetPassword: vi.fn(),
};

const serviceWith = (found: Awaited<ReturnType<typeof storedUser>> | null, env: Record<string, string> = {}) => {
  const users = {
    findByEmail: vi.fn().mockResolvedValue(found),
    createUser: vi.fn((input: { passwordHash: string }) =>
      Promise.resolve({ id: 'new', ...input } as unknown as SafeUser),
    ),
  };
  const redis = fakeRedis();
  return {
    users,
    redis,
    auth: new AuthService(
      users as unknown as UsersService,
      tokens as unknown as AuthTokensService,
      { client: redis.client } as unknown as RedisService,
      new ConfigService(env),
    ),
  };
};

describe('AuthService', () => {
  const registerDto = {
    email: 'lisa@example.com',
    password: PASSWORD,
    firstName: 'Lisa',
    lastName: 'Smith',
  };

  it('hashes the password with Argon2id on registration', async () => {
    const { users, auth } = serviceWith(null);
    expect(await auth.register(registerDto)).toEqual({ message: REGISTRATION_RECEIVED });
    const { passwordHash } = users.createUser.mock.calls[0][0];
    expect(passwordHash).toMatch(/^\$argon2id\$/);
    expect(passwordHash).not.toContain(PASSWORD);
    expect(await argon2.verify(passwordHash, PASSWORD)).toBe(true);
  });

  it('passes on marketing consent only when the box was ticked, and never for an address that already has an account', async () => {
    const from = { ip: '203.0.113.9', userAgent: 'test' };
    const productNewsWording = 'product-news-v2' as const;
    for (const [productNews, expected] of [[true, { ...from, wording: productNewsWording }], [false, undefined], [undefined, undefined]] as const) {
      const { users, auth } = serviceWith(null);
      await auth.register({ ...registerDto, productNews, productNewsWording }, from);
      expect((users.createUser.mock.calls[0][0] as { marketingConsentFrom?: unknown }).marketingConsentFrom).toEqual(expected);
    }
    const taken = serviceWith(await storedUser());
    await taken.auth.register({ ...registerDto, productNews: true, productNewsWording }, from);
    expect(taken.users.createUser).not.toHaveBeenCalled();
  });

  it('REGISTRATION_ALLOWLIST: only listed addresses or @domains register; others get one answer and no email', async () => {
    const env = { REGISTRATION_ALLOWLIST: ' Reviewer@Demo.test , @team.example ' };
    for (const found of [null, await storedUser()]) {
      const { users, auth } = serviceWith(found, env);
      tokens.sendVerification.mockClear();
      tokens.sendAccountExistsNotice.mockClear();
      await expect(auth.register(registerDto)).rejects.toThrow(REGISTRATION_CLOSED);
      expect(users.findByEmail).not.toHaveBeenCalled();
      expect(users.createUser).not.toHaveBeenCalled();
      expect(tokens.sendVerification).not.toHaveBeenCalled();
      expect(tokens.sendAccountExistsNotice).not.toHaveBeenCalled();
    }
    for (const email of ['reviewer@demo.test', 'ana@team.example']) {
      const { users, auth } = serviceWith(null, env);
      expect(await auth.register({ ...registerDto, email })).toEqual({ message: REGISTRATION_RECEIVED });
      expect(users.createUser).toHaveBeenCalledOnce();
    }
    // '@team.example' must not admit a lookalike domain.
    await expect(serviceWith(null, env).auth.register({ ...registerDto, email: 'x@evilteam.example' })).rejects.toThrow(
      REGISTRATION_CLOSED,
    );
  });

  // PROD-006: registration does not reveal whether the address has an account.
  describe('registration enumeration (PROD-006)', () => {
    beforeEach(() => vi.clearAllMocks());
    const settle = () => new Promise((r) => setTimeout(r, 0));

    it('an existing address gets the same answer; the account is untouched; the owner is told once a day', async () => {
      const { users, auth, redis } = serviceWith(await storedUser());
      for (let i = 0; i < 3; i++) {
        expect(await auth.register({ ...registerDto, password: `attacker-pass-${i}xx` })).toEqual({
          message: REGISTRATION_RECEIVED,
        });
      }
      await settle();
      expect(users.createUser).not.toHaveBeenCalled();
      expect(tokens.sendVerification).not.toHaveBeenCalled();
      expect(tokens.sendAccountExistsNotice).toHaveBeenCalledTimes(1);
      redis.advance(86_400_000);
      await auth.register(registerDto);
      await settle();
      expect(tokens.sendAccountExistsNotice).toHaveBeenCalledTimes(2);
    });

    it('new and existing addresses do the same password-hashing work', async () => {
      const fresh = serviceWith(null);
      const taken = serviceWith(await storedUser());
      const spy = vi.spyOn(argon2, 'hash');
      await fresh.auth.register(registerDto);
      await taken.auth.register(registerDto);
      expect(spy).toHaveBeenCalledTimes(2);
      spy.mockRestore();
    });

    it('a concurrent registration that loses the unique index gets the same answer and a notice', async () => {
      const winner = await storedUser();
      const { users, auth } = serviceWith(null);
      users.createUser.mockRejectedValueOnce(new ConflictException('An account with this email already exists.'));
      users.findByEmail.mockResolvedValueOnce(null).mockResolvedValueOnce(winner);
      expect(await auth.register(registerDto)).toEqual({ message: REGISTRATION_RECEIVED });
      await settle();
      expect(tokens.sendAccountExistsNotice).toHaveBeenCalledWith(winner);
    });

    it.each([
      ['an admin', UserStatus.ACTIVE, UserRole.ADMIN],
      ['a suspended Customer', UserStatus.SUSPENDED, UserRole.CUSTOMER],
      ['a passed Customer', UserStatus.PASSED, UserRole.CUSTOMER],
    ])('%s gets no notice (same answer)', async (_, status, role) => {
      const { auth } = serviceWith(await storedUser(status, { role }));
      expect(await auth.register(registerDto)).toEqual({ message: REGISTRATION_RECEIVED });
      await settle();
      expect(tokens.sendAccountExistsNotice).not.toHaveBeenCalled();
    });

    it('Redis down: still the same answer, no notice, no error', async () => {
      const { auth, redis } = serviceWith(await storedUser());
      redis.client.set.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      expect(await auth.register(registerDto)).toEqual({ message: REGISTRATION_RECEIVED });
      await settle();
      expect(tokens.sendAccountExistsNotice).not.toHaveBeenCalled();
    });

    it('an unverified Customer cannot sign in, even with the right password: same 401 as a wrong one, and a fresh link', async () => {
      const { auth } = serviceWith(await storedUser(UserStatus.ACTIVE, { emailVerifiedAt: null }));
      const right = await auth.validateLogin({ email: 'lisa@example.com', password: PASSWORD }).catch((e: Error) => e);
      expect(right).toBeInstanceOf(UnauthorizedException);
      expect((right as Error).message).toBe(INVALID_CREDENTIALS);
      expect(tokens.sendVerification).toHaveBeenCalledTimes(1);
      const wrong = await auth.validateLogin({ email: 'lisa@example.com', password: 'nope-nope-nope' }).catch((e: Error) => e);
      expect((wrong as Error).message).toBe(INVALID_CREDENTIALS);
      expect(tokens.sendVerification).toHaveBeenCalledTimes(1); // only the right password earns a link
    });

    it('admins are unaffected (invited by email; TOTP follows)', async () => {
      const { auth } = serviceWith(await storedUser(UserStatus.ACTIVE, { role: UserRole.ADMIN, emailVerifiedAt: null }));
      expect((await auth.validateLogin({ email: 'lisa@example.com', password: PASSWORD })).id).toBe('u1');
    });
  });

  it('logs in with the correct password and strips passwordHash', async () => {
    const { auth } = serviceWith(await storedUser());
    const user = await auth.validateLogin({
      email: 'lisa@example.com',
      password: PASSWORD,
    });
    expect(user.id).toBe('u1');
    expect(user).not.toHaveProperty('passwordHash');
  });

  // Step 3 sign-in 500s: argon2's native allocation failed under memory exhaustion and rejected with a bare Error
  // (no JS stack), logged only as "unhandled_exception Error (code: UNKNOWN)". Reproduced for real here: a stored
  // hash whose memory parameter (~4 TiB) can never be allocated makes argon2 fail natively in the same way.
  it('answers a native argon2 allocation failure with a named log line and 503, not an anonymous 500', async () => {
    const user = await storedUser();
    user.passwordHash = user.passwordHash.replace(/m=\d+/, 'm=4294967295');
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { auth } = serviceWith(user);
    const err = await auth.validateLogin({ email: 'lisa@example.com', password: PASSWORD }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(errors).toHaveBeenCalledWith('password_hashing_failed (argon2: Memory allocation error)');
    expect(JSON.stringify(errors.mock.calls)).not.toContain(PASSWORD);
    errors.mockRestore();
  });

  it('gives the same 401 for a wrong password and an unknown email', async () => {
    const wrong = await serviceWith(await storedUser())
      .auth.validateLogin({
        email: 'lisa@example.com',
        password: 'nope-nope-nope',
      })
      .catch((e: unknown) => e);
    const unknown = await serviceWith(null)
      .auth.validateLogin({ email: 'who@example.com', password: PASSWORD })
      .catch((e: unknown) => e);

    expect(wrong).toBeInstanceOf(UnauthorizedException);
    expect(unknown).toBeInstanceOf(UnauthorizedException);
    expect((wrong as Error).message).toBe((unknown as Error).message);
  });

  it.each([UserStatus.SUSPENDED, UserStatus.DELETED, UserStatus.PASSED])(
    'denies a %s account even with the right password',
    async (status) => {
      const { auth } = serviceWith(await storedUser(status));
      await expect(
        auth.validateLogin({ email: 'lisa@example.com', password: PASSWORD }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    },
  );

  it('does not reveal a non-active status to a wrong password', async () => {
    const { auth } = serviceWith(await storedUser(UserStatus.SUSPENDED));
    await expect(
      auth.validateLogin({
        email: 'lisa@example.com',
        password: 'wrong-password!',
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  describe('changePassword (Step 22)', () => {
    const actor = { type: 'CUSTOMER' as const, userId: 'u1' };
    const setup = async () => {
      const users = {
        findPasswordHash: vi
          .fn()
          .mockResolvedValue((await storedUser()).passwordHash),
        updatePassword: vi.fn().mockResolvedValue(undefined),
      };
      return {
        users,
        auth: new AuthService(
          users as unknown as UsersService,
          tokens as unknown as AuthTokensService,
          { client: fakeRedis().client } as unknown as RedisService,
          new ConfigService({}),
        ),
      };
    };

    it('stores a new Argon2id hash after the current password is verified', async () => {
      const { users, auth } = await setup();
      await auth.changePassword(
        'u1',
        { currentPassword: PASSWORD, newPassword: 'A new long passphrase' },
        actor,
      );
      const [id, hash, audited] = users.updatePassword.mock.calls[0];
      expect(id).toBe('u1');
      expect(audited).toBe(actor);
      expect(hash).toMatch(/^\$argon2id\$/);
      expect(await argon2.verify(hash, 'A new long passphrase')).toBe(true);
    });

    it('a wrong current password is 400 (not 401) and changes nothing', async () => {
      const { users, auth } = await setup();
      await expect(
        auth.changePassword(
          'u1',
          {
            currentPassword: 'wrong-password!',
            newPassword: 'A new long one!',
          },
          actor,
        ),
      ).rejects.toThrow(
        new BadRequestException('Your current password is incorrect.'),
      );
      expect(users.updatePassword).not.toHaveBeenCalled();
    });

    it('refuses reusing the current password', async () => {
      const { users, auth } = await setup();
      await expect(
        auth.changePassword(
          'u1',
          { currentPassword: PASSWORD, newPassword: PASSWORD },
          actor,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(users.updatePassword).not.toHaveBeenCalled();
    });
  });
});

describe('AuthService: verification and reset (Phase 04)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('registration emails a verification link (in the background)', async () => {
    const { auth, users } = serviceWith(null);
    await auth.register({
      email: 'new@example.com',
      password: PASSWORD,
      firstName: 'New',
      lastName: 'Person',
    });
    const created = await users.createUser.mock.results[0].value;
    expect(tokens.sendVerification).toHaveBeenCalledWith(created);
  });

  it.each([
    ['unknown email', null, false],
    ['unverified ACTIVE', { status: 'ACTIVE', emailVerifiedAt: null }, true],
    [
      'already verified',
      { status: 'ACTIVE', emailVerifiedAt: new Date() },
      false,
    ],
    ['suspended', { status: 'SUSPENDED', emailVerifiedAt: null }, false],
  ])('resend verification: %s', async (_, found, sends) => {
    const { auth } = serviceWith(
      found as Awaited<ReturnType<typeof storedUser>> | null,
    );
    await auth.resendVerification('x@example.com');
    expect(tokens.sendVerification).toHaveBeenCalledTimes(sends ? 1 : 0);
  });

  it.each([
    ['unknown email', null, false],
    ['ACTIVE Customer', { status: 'ACTIVE', role: 'CUSTOMER' }, true],
    ['admin', { status: 'ACTIVE', role: 'ADMIN' }, false],
    ['passed', { status: 'PASSED', role: 'CUSTOMER' }, false],
  ])('forgot password: %s', async (_, found, sends) => {
    const { auth } = serviceWith(
      found as Awaited<ReturnType<typeof storedUser>> | null,
    );
    await auth.requestPasswordReset('x@example.com');
    expect(tokens.sendPasswordReset).toHaveBeenCalledTimes(sends ? 1 : 0);
  });

  it('a bad verify or reset link is one generic 400', async () => {
    const { auth } = serviceWith(null);
    tokens.verifyEmail.mockResolvedValue(false);
    tokens.resetPassword.mockResolvedValue(null);
    await expect(auth.verifyEmail('t', {})).rejects.toThrow(INVALID_LINK);
    await expect(auth.resetPassword('t', PASSWORD, {})).rejects.toThrow(
      INVALID_LINK,
    );
  });

  it('reset stores an Argon2id hash of the new password, never the password', async () => {
    const { auth } = serviceWith(null);
    tokens.resetPassword.mockResolvedValue('lisa@example.com');
    await auth.resetPassword('t', PASSWORD, {});
    const hash = tokens.resetPassword.mock.calls[0][1] as string;
    expect(hash).toMatch(/^\$argon2id\$/);
    expect(await argon2.verify(hash, PASSWORD)).toBe(true);
  });
});

describe('AuthService: change email (Phase 08)', () => {
  const lisa = {
    id: 'u-lisa',
    email: 'lisa@example.com',
    firstName: 'Lisa',
  } as unknown as SafeUser;
  const setup = async (taken: string | null = null) => {
    vi.clearAllMocks();
    const users = {
      findPasswordHash: vi
        .fn()
        .mockResolvedValue((await storedUser()).passwordHash),
      findByEmail: vi.fn(async (email: string) =>
        email === taken ? { id: 'someone-else' } : null,
      ),
    };
    const changeTokens = {
      requestEmailChange: vi.fn().mockResolvedValue('raw-token'),
      pendingEmailChange: vi.fn().mockResolvedValue(null),
      sendEmailChange: vi.fn().mockResolvedValue(undefined),
      cancelEmailChange: vi.fn().mockResolvedValue(undefined),
      confirmEmailChange: vi.fn(),
      sendEmailChangedNotice: vi.fn().mockResolvedValue(undefined),
    };
    const auth = new AuthService(
      users as unknown as UsersService,
      changeTokens as unknown as AuthTokensService,
      { client: fakeRedis().client } as unknown as RedisService,
      new ConfigService({}),
    );
    return { auth, users, changeTokens };
  };
  const meta = { ip: '203.0.113.9' };

  it('re-authenticates, then issues a link for the new address only (masked answer)', async () => {
    const { auth, changeTokens } = await setup();
    await expect(
      auth.requestEmailChange(
        lisa,
        { newEmail: 'new@example.com', currentPassword: PASSWORD },
        meta,
      ),
    ).resolves.toEqual({ pendingEmail: 'n***@example.com' });
    expect(changeTokens.requestEmailChange).toHaveBeenCalledWith(
      'u-lisa',
      'new@example.com',
      meta,
    );
    expect(changeTokens.sendEmailChange).toHaveBeenCalledWith(
      lisa,
      'new@example.com',
      'raw-token',
    );
  });

  it.each([
    [
      'a wrong current password',
      'new@example.com',
      'wrong-password-123',
      'Your current password is incorrect.',
    ],
    [
      'the current address',
      'lisa@example.com',
      PASSWORD,
      'This is already your email address.',
    ],
  ])(
    'refuses %s; nothing is issued or sent',
    async (_, newEmail, currentPassword, message) => {
      const { auth, changeTokens } = await setup('taken@example.com');
      await expect(
        auth.requestEmailChange(lisa, { newEmail, currentPassword }, meta),
      ).rejects.toThrow(message);
      expect(changeTokens.requestEmailChange).not.toHaveBeenCalled();
      expect(changeTokens.sendEmailChange).not.toHaveBeenCalled();
    },
  );

  it('Readiness F: an address another account uses gets the same 202 answer and token as a free one, but no email', async () => {
    const { auth, changeTokens } = await setup('taken@example.com');
    const taken = await auth.requestEmailChange(lisa, { newEmail: 'taken@example.com', currentPassword: PASSWORD }, meta);
    const free = await auth.requestEmailChange(lisa, { newEmail: 'tiken@example.com', currentPassword: PASSWORD }, meta);
    expect(Object.keys(taken)).toEqual(Object.keys(free));
    expect(taken.pendingEmail).toMatch(/^t.*@example\.com$/);
    expect(changeTokens.requestEmailChange).toHaveBeenCalledTimes(2); // both count against the hourly cap
    expect(changeTokens.sendEmailChange).toHaveBeenCalledTimes(1);
    expect(changeTokens.sendEmailChange.mock.calls[0][1]).toBe('tiken@example.com');
  });

  it('the per-account cap is a 429', async () => {
    const { auth, changeTokens } = await setup();
    changeTokens.requestEmailChange.mockResolvedValue(null);
    const err = await auth
      .requestEmailChange(
        lisa,
        { newEmail: 'new@example.com', currentPassword: PASSWORD },
        meta,
      )
      .catch((e: unknown) => e);
    expect((err as { getStatus: () => number }).getStatus()).toBe(429);
    expect(changeTokens.sendEmailChange).not.toHaveBeenCalled();
  });

  it('resend needs a pending request and re-sends to that address', async () => {
    const { auth, changeTokens } = await setup();
    await expect(auth.resendEmailChange(lisa, meta)).rejects.toThrow(
      'There is no email change waiting to be verified.',
    );
    changeTokens.pendingEmailChange.mockResolvedValue('new@example.com');
    await auth.resendEmailChange(lisa, meta);
    expect(changeTokens.sendEmailChange).toHaveBeenCalledWith(
      lisa,
      'new@example.com',
      'raw-token',
    );
  });

  it('confirm: bad link 400, address taken 409, success tells the OLD address', async () => {
    const { auth, changeTokens } = await setup();
    changeTokens.confirmEmailChange.mockResolvedValueOnce({
      result: 'invalid',
    });
    await expect(auth.confirmEmailChange('t', meta)).rejects.toThrow(
      INVALID_LINK,
    );
    changeTokens.confirmEmailChange.mockResolvedValueOnce({ result: 'taken' });
    await expect(auth.confirmEmailChange('t', meta)).rejects.toThrow(
      'An account with this email already exists.',
    );
    expect(changeTokens.sendEmailChangedNotice).not.toHaveBeenCalled();
    changeTokens.confirmEmailChange.mockResolvedValueOnce({
      result: 'changed',
      userId: 'u-lisa',
      oldEmail: 'lisa@example.com',
      firstName: 'Lisa',
    });
    await auth.confirmEmailChange('t', meta);
    expect(changeTokens.sendEmailChangedNotice).toHaveBeenCalledWith(
      'u-lisa',
      'lisa@example.com',
      'Lisa',
    );
  });
});

// PROD-004: two fixed windows (defaults): 10 per account+IP, 30 per account
// across all IPs, 15 minutes. A refused request never reaches Argon2id.
describe('AuthService: sign-in limits (PROD-004)', () => {
  const WRONG = 'Wrong-Password-000';
  const WINDOW = 15 * 60_000;
  const attempt = (auth: AuthService, email: string, password: string, ip = '203.0.113.1') =>
    auth.validateLogin({ email, password }, ip).then(
      () => 200,
      (e: { getStatus: () => number }) => e.getStatus(),
    );
  const ip = (n: number) => `198.51.100.${n}`;

  it('one IP: 10 wrong, then 429 without checking any password, even the right one', async () => {
    const { auth, users } = serviceWith(await storedUser());
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push(await attempt(auth, 'lisa@example.com', WRONG));
    expect(statuses).toEqual(Array(10).fill(401));
    expect(await attempt(auth, 'lisa@example.com', PASSWORD)).toBe(429);
    expect(users.findByEmail).toHaveBeenCalledTimes(10);
  });

  it('one IP cannot lock the owner out: the right password from another IP still works', async () => {
    const { auth } = serviceWith(await storedUser());
    for (let i = 0; i < 25; i++) await attempt(auth, 'lisa@example.com', WRONG, ip(1));
    // Refused attempts (15) never reached the all-IP window: only 10 count there.
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(2))).toBe(200);
  });

  it('distributed guessing is bounded per account: 30 checked across IPs, then 429 everywhere', async () => {
    const { auth, users } = serviceWith(await storedUser());
    for (let n = 1; n <= 3; n++) {
      for (let i = 0; i < 10; i++) expect(await attempt(auth, 'lisa@example.com', WRONG, ip(n))).toBe(401);
    }
    expect(users.findByEmail).toHaveBeenCalledTimes(30);
    // The limitation: past this bound the owner is refused too, from any IP.
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(9))).toBe(429);
    expect(users.findByEmail).toHaveBeenCalledTimes(30);
  });

  it('concurrent attempts cannot exceed either limit (atomic counts)', async () => {
    const { auth, users } = serviceWith(await storedUser());
    const one = await Promise.all(Array.from({ length: 15 }, () => attempt(auth, 'lisa@example.com', WRONG, ip(1))));
    expect(one.filter((s) => s === 401)).toHaveLength(10);
    expect(one.filter((s) => s === 429)).toHaveLength(5);
    const many = await Promise.all(
      [2, 3, 4].flatMap((n) => Array.from({ length: 12 }, () => attempt(auth, 'lisa@example.com', WRONG, ip(n)))),
    );
    // 10 already spent by ip(1): 20 more may be checked, whatever the interleaving.
    expect(many.filter((s) => s === 401)).toHaveLength(20);
    expect(users.findByEmail).toHaveBeenCalledTimes(30);
  });

  it('fixed window: refused attempts do not extend it; it ends 15 minutes after the first attempt', async () => {
    const { auth, redis } = serviceWith(await storedUser());
    for (let i = 0; i < 10; i++) await attempt(auth, 'lisa@example.com', WRONG);
    redis.advance(WINDOW - 60_000);
    for (let i = 0; i < 5; i++) expect(await attempt(auth, 'lisa@example.com', PASSWORD)).toBe(429);
    redis.advance(60_000);
    expect(await attempt(auth, 'lisa@example.com', PASSWORD)).toBe(200);
  });

  it('unknown emails are limited identically (same status and message: no enumeration)', async () => {
    const known = serviceWith(await storedUser());
    const unknown = serviceWith(null);
    for (let i = 0; i < 10; i++) {
      await attempt(known.auth, 'lisa@example.com', WRONG);
      await attempt(unknown.auth, 'who@example.com', WRONG);
    }
    const refusal = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (e: { getStatus: () => number; message: string }) => [e.getStatus(), e.message],
      );
    const a = await refusal(known.auth.validateLogin({ email: 'lisa@example.com', password: WRONG }, '203.0.113.1'));
    const b = await refusal(unknown.auth.validateLogin({ email: 'who@example.com', password: WRONG }, '203.0.113.1'));
    expect(a).toEqual(b);
    expect(a).toEqual([429, TOO_MANY_SIGN_INS]);
    expect(unknown.redis.ttl.size).toBeGreaterThan(0); // unknown-email keys expire like any other
    for (const expiry of unknown.redis.ttl.values()) expect(expiry).toBeLessThanOrEqual(WINDOW);
  });

  it('reset clears the all-IP window, but an attacker can lock the account again at once (documented limit)', async () => {
    const { auth } = serviceWith(await storedUser());
    for (let n = 1; n <= 3; n++) for (let i = 0; i < 10; i++) await attempt(auth, 'lisa@example.com', WRONG, ip(n));
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(50))).toBe(429);
    tokens.resetPassword.mockResolvedValueOnce(null);
    await expect(auth.resetPassword('bad', PASSWORD, {})).rejects.toThrow(INVALID_LINK);
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(50))).toBe(429); // a bad link clears nothing
    tokens.resetPassword.mockResolvedValueOnce('lisa@example.com');
    await auth.resetPassword('good', PASSWORD, {});
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(50))).toBe(200);
    // ip(1) spent its 10: the reset cleared that window too.
    expect(await attempt(auth, 'lisa@example.com', WRONG, ip(1))).toBe(401);
    // Three fresh IPs re-lock it: the reset is recovery, not protection.
    for (let n = 4; n <= 6; n++) for (let i = 0; i < 10; i++) await attempt(auth, 'lisa@example.com', WRONG, ip(n));
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(50))).toBe(429);
  });

  it('the owner who forgot the password: 10 own typos, a reset, and the new password works at once from the same IP', async () => {
    const { auth } = serviceWith(await storedUser());
    for (let i = 0; i < 10; i++) await attempt(auth, 'lisa@example.com', WRONG, ip(50));
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(50))).toBe(429);
    tokens.resetPassword.mockResolvedValueOnce('lisa@example.com');
    await auth.resetPassword('good', PASSWORD, {});
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(50))).toBe(200);
  });

  it('reset succeeds when clearing Redis fails: logged, and the windows still end within 15 minutes', async () => {
    const { auth, redis } = serviceWith(await storedUser());
    for (let i = 0; i < 10; i++) await attempt(auth, 'lisa@example.com', WRONG, ip(50));
    redis.client.del.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    tokens.resetPassword.mockResolvedValueOnce('lisa@example.com');
    await expect(auth.resetPassword('good', PASSWORD, {})).resolves.toBeUndefined();
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(50))).toBe(429);
    redis.advance(WINDOW);
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(50))).toBe(200);
  });

  it('maximum block: a distributed lockout ends 15 minutes after its first attempt; the owner retrying meanwhile does not extend it', async () => {
    const { auth, redis } = serviceWith(await storedUser());
    for (let n = 1; n <= 3; n++) for (let i = 0; i < 10; i++) await attempt(auth, 'lisa@example.com', WRONG, ip(n));
    redis.advance(WINDOW - 1000);
    for (let i = 0; i < 20; i++) expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(50))).toBe(429);
    // Each refusal gave its per-IP count back: the owner's IP field is at 0.
    const ipHash = [...redis.store.keys()].find((k) => k.endsWith(':ip'))!;
    expect(Object.values(redis.store.get(ipHash) as Record<string, string>).sort()).toEqual(['0', '10', '10', '10']);
    redis.advance(1000);
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(50))).toBe(200);
  });

  it('concurrent owner retries during a lockout may over-count their own IP (never under-count), and still end with the lockout', async () => {
    const { auth, redis } = serviceWith(await storedUser());
    for (let n = 1; n <= 3; n++) for (let i = 0; i < 10; i++) await attempt(auth, 'lisa@example.com', WRONG, ip(n));
    const owner = await Promise.all(Array.from({ length: 20 }, () => attempt(auth, 'lisa@example.com', PASSWORD, ip(50))));
    expect(owner).toEqual(Array(20).fill(429));
    // The IP windows share the account hash's expiry (set by the first attempt), so nothing outlasts the lockout.
    redis.advance(WINDOW);
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(50))).toBe(200);
  });

  it('a refund whose window ended meanwhile leaves no bonus guess', async () => {
    const { auth, redis } = serviceWith(await storedUser());
    for (let n = 1; n <= 3; n++) for (let i = 0; i < 10; i++) await attempt(auth, 'lisa@example.com', WRONG, ip(n));
    const refund = redis.client.eval.getMockImplementation()!;
    redis.client.eval.mockImplementationOnce(async (...a: Parameters<typeof refund>) => {
      redis.advance(WINDOW); // the window ends just before the refund
      return refund(...a);
    });
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(50))).toBe(429);
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push(await attempt(auth, 'lisa@example.com', WRONG, ip(50)));
    expect(statuses).toEqual([...Array(10).fill(401), 429]);
  });

  it('Readiness F: an old request never decrements a window another request created after its own ended', async () => {
    const { auth, redis } = serviceWith(await storedUser());
    for (let n = 1; n <= 3; n++) for (let i = 0; i < 10; i++) await attempt(auth, 'lisa@example.com', WRONG, ip(n));
    const refund = redis.client.eval.getMockImplementation()!;
    redis.client.eval.mockImplementationOnce(async (...a: Parameters<typeof refund>) => {
      // The old request stalls past its window; meanwhile a new attempt from the same IP opens a fresh window (1).
      redis.advance(WINDOW);
      expect(await attempt(auth, 'lisa@example.com', WRONG, ip(50))).toBe(401);
      return refund(...a);
    });
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(50))).toBe(429);
    const ipHash = [...redis.store.keys()].find((k) => k.endsWith(':ip'))!;
    expect(Object.values(redis.store.get(ipHash) as Record<string, string>)).toEqual(['1']); // not 0
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push(await attempt(auth, 'lisa@example.com', WRONG, ip(50)));
    expect(statuses).toEqual([...Array(9).fill(401), 429]);
  });

  it('Readiness F: a refund after a password reset cleared the windows creates nothing (no negative count)', async () => {
    const { auth, redis } = serviceWith(await storedUser());
    for (let n = 1; n <= 3; n++) for (let i = 0; i < 10; i++) await attempt(auth, 'lisa@example.com', WRONG, ip(n));
    const refund = redis.client.eval.getMockImplementation()!;
    redis.client.eval.mockImplementationOnce(async (...a: Parameters<typeof refund>) => {
      tokens.resetPassword.mockResolvedValueOnce('lisa@example.com');
      await auth.resetPassword('good', PASSWORD, {}); // DEL of both keys, between the reservation and the refund
      return refund(...a);
    });
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(50))).toBe(429);
    expect([...redis.store.keys()].filter((k) => k.endsWith(':ip'))).toEqual([]);
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(50))).toBe(200);
  });

  it('Readiness F: a failed refund is logged and the refusal stands (stricter, never looser)', async () => {
    const { auth, redis } = serviceWith(await storedUser());
    for (let n = 1; n <= 3; n++) for (let i = 0; i < 10; i++) await attempt(auth, 'lisa@example.com', WRONG, ip(n));
    redis.client.eval.mockRejectedValueOnce(new Error('NOSCRIPT'));
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(50))).toBe(429);
  });

  it('Redis down: sign-in fails closed without a password check; after recovery it works', async () => {
    const { auth, users, redis } = serviceWith(await storedUser());
    const multi = redis.client.multi;
    (redis.client as { multi: unknown }).multi = () => {
      throw new Error('ECONNREFUSED');
    };
    await expect(auth.validateLogin({ email: 'lisa@example.com', password: PASSWORD }, ip(1))).rejects.toThrow('ECONNREFUSED');
    expect(users.findByEmail).not.toHaveBeenCalled();
    (redis.client as { multi: unknown }).multi = multi;
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(1))).toBe(200);
  });

  it('the right password restarts only its own IP window; the all-IP window keeps counting', async () => {
    const { auth } = serviceWith(await storedUser());
    for (let i = 0; i < 9; i++) await attempt(auth, 'lisa@example.com', WRONG, ip(1));
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(1))).toBe(200);
    const after: number[] = [];
    for (let i = 0; i < 10; i++) after.push(await attempt(auth, 'lisa@example.com', WRONG, ip(1)));
    expect(after).toEqual(Array(10).fill(401));
    // 9 + 1 + 10 = 20 counted across IPs: 10 more from a new IP, then the bound.
    for (let i = 0; i < 10; i++) expect(await attempt(auth, 'lisa@example.com', WRONG, ip(2))).toBe(401);
    expect(await attempt(auth, 'lisa@example.com', WRONG, ip(3))).toBe(429);
    expect(await attempt(auth, 'other@example.com', WRONG, ip(1))).toBe(401);
  });

  it('admins share the same limits (their TOTP step follows a correct password)', async () => {
    const { auth } = serviceWith(await storedUser(UserStatus.ACTIVE, { role: UserRole.ADMIN }));
    for (let i = 0; i < 10; i++) await attempt(auth, 'lisa@example.com', WRONG);
    expect(await attempt(auth, 'lisa@example.com', PASSWORD)).toBe(429);
    expect(await attempt(auth, 'lisa@example.com', PASSWORD, ip(7))).toBe(200);
  });
});
