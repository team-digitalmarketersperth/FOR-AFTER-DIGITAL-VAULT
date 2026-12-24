import { ConflictException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  NOT_ENOUGH_STORAGE,
  ownedMedia,
  STORAGE_FULL,
  StorageQuota,
  storageLevel,
} from './storage-quota.service.js';

const GIB = 1024 ** 3;
const LIMIT = 1000;

// $queryRaw answers the lock (no rows) and the per-status SUM.
const setup = (ready: number, pending: number, limit?: number) => {
  // READY split across two sources to prove the per-source breakdown.
  const sums = [
    {
      status: 'READY',
      source: 'MESSAGE',
      bytes: BigInt(ready - Math.floor(ready / 4)),
    },
    {
      status: 'READY',
      source: 'MEMORY_VAULT',
      bytes: BigInt(Math.floor(ready / 4)),
    },
    { status: 'PENDING_UPLOAD', source: 'MESSAGE', bytes: BigInt(pending) },
  ];
  const $queryRaw = vi.fn(async (sql: TemplateStringsArray) =>
    sql.join('').includes('FOR UPDATE') ? [] : sums,
  );
  const prisma = { $queryRaw };
  const quota = new StorageQuota(
    prisma as unknown as PrismaService,
    {
      // The quota arithmetic itself: an exempt account (the default is covered in billing-read-only.spec.ts).
      get: (key: string) =>
        key === 'BILLING_REQUIRE_PLAN'
          ? 'false'
          : key === 'STORAGE_LIMIT_BYTES' && limit !== undefined
            ? String(limit)
            : undefined,
    } as unknown as ConfigService,
  );
  return { quota, prisma, $queryRaw };
};

describe('storageLevel (80 / 90 / 100 %)', () => {
  it.each([
    [0, 'NORMAL'],
    [799, 'NORMAL'],
    [800, 'WARNING'], // exactly 80 %
    [899, 'WARNING'],
    [900, 'HIGH'], // exactly 90 %
    [999, 'HIGH'],
    [1000, 'FULL'], // exactly 100 %
    [1500, 'FULL'],
  ])('%i of 1000 bytes → %s', (counted, level) => {
    expect(storageLevel(counted, LIMIT)).toBe(level);
  });

  it('integer math at a real limit: one byte under 80 % of 5 GiB is NORMAL', () => {
    const limit = 5 * GIB;
    expect(storageLevel(limit * 0.8 - 1, limit)).toBe('NORMAL');
    expect(storageLevel(limit * 0.8, limit)).toBe('WARNING');
    expect(storageLevel(limit - 1, limit)).toBe('HIGH');
    expect(storageLevel(limit, limit)).toBe('FULL');
  });
});

describe('StorageQuota', () => {
  it('defaults to 5 GiB and refuses an invalid limit at startup', () => {
    expect(setup(0, 0).quota.limitBytes).toBe(5 * GIB);
    expect(setup(0, 0, 2048).quota.limitBytes).toBe(2048);
    for (const bad of ['0', '-1', '1.5', 'abc'])
      expect(
        () =>
          new StorageQuota(
            {} as PrismaService,
            {
              get: () => bad,
            } as unknown as ConfigService,
          ),
      ).toThrow('STORAGE_LIMIT_BYTES');
  });

  it('usage: READY is used, PENDING_UPLOAD is reserved; both count toward the limit', async () => {
    const { quota } = setup(600, 150, LIMIT);
    expect(await quota.usage('owner-a')).toEqual({
      usedBytes: 600,
      reservedBytes: 150,
      limitBytes: LIMIT,
      remainingBytes: 250,
      percentage: 75,
      level: 'NORMAL',
      allowanceApplies: true, // billing off: the configured limit is the allowance
      // READY only, per source; uploads in progress are not files yet.
      breakdown: [
        { source: 'MESSAGE', bytes: 450 },
        { source: 'MEMORY_VAULT', bytes: 150 },
        { source: 'MY_STORY', bytes: 0 },
        { source: 'MY_WISHES', bytes: 0 },
        { source: 'RECIPIENT_PHOTO', bytes: 0 },
      ],
    });
  });

  it('usage over the limit (e.g. after the limit was lowered) never goes negative', async () => {
    const { quota } = setup(1200, 0, LIMIT);
    expect(await quota.usage('owner-a')).toMatchObject({
      remainingBytes: 0,
      percentage: 100,
      level: 'FULL',
    });
  });

  it('the SUM is owner-scoped, live only, READY + PENDING_UPLOAD only, over all five media tables', async () => {
    const { quota, $queryRaw } = setup(0, 0, LIMIT);
    await quota.usage('owner-a');
    const [sql, owned] = $queryRaw.mock.calls[0] as unknown as [
      TemplateStringsArray,
      Prisma.Sql,
    ];
    // The shared ownedMedia() row set, also behind the Storage Manager list.
    expect(owned.sql).toBe(ownedMedia('owner-a').sql);
    const text = `${sql.join('?')} ${owned.sql}`;
    for (const table of [
      'MediaAsset',
      'MemoryVaultMediaAsset',
      'RecipientPhoto',
      'MyStoryMediaAsset',
      'MyWishMediaAsset',
    ])
      expect(text).toContain(`FROM "${table}" WHERE "ownerUserId" = ?::uuid`);
    expect(text).toContain(
      `"deletedAt" IS NULL AND status IN ('READY', 'PENDING_UPLOAD')`,
    );
    expect(owned.values).toEqual(Array(5).fill('owner-a'));
  });

  describe('billing on: the allowance comes from the account’s own billing rows', () => {
    const TRIAL = 100_000_000;
    const now = Date.now();
    const env: Record<string, string> = {
      BILLING_ENABLED: 'true',
      BILLING_ENFORCE_FROM: new Date(now - 86_400_000).toISOString(),
    };
    const trialUser = (endsAt: number, account: object | null = null) => ({
      createdAt: new Date(now - 3_600_000),
      trial: { startedAt: new Date(now - 3_600_000), endsAt: new Date(endsAt) },
      billingAccount: account,
    });
    const billed = (ready: number, pending: number, user: object) => {
      const $queryRaw = vi.fn(async (sql: TemplateStringsArray) =>
        sql.join('').includes('FOR UPDATE')
          ? []
          : [
              { status: 'READY', source: 'MESSAGE', bytes: BigInt(ready) },
              { status: 'PENDING_UPLOAD', source: 'MESSAGE', bytes: BigInt(pending) },
            ],
      );
      const findUniqueOrThrow = vi.fn(async () => user);
      const prisma = { $queryRaw, user: { findUniqueOrThrow } };
      const quota = new StorageQuota(
        prisma as unknown as PrismaService,
        { get: (key: string) => ({ BILLING_REQUIRE_PLAN: 'false', ...env })[key] } as unknown as ConfigService,
      );
      const tx = prisma as unknown as Parameters<StorageQuota['reserve']>[0];
      return { quota, tx, $queryRaw, findUniqueOrThrow };
    };

    it('active trial: usage and reserve both use exactly 100,000,000 bytes', async () => {
      const s = billed(60_000_000, 0, trialUser(now + 3_600_000));
      expect(await s.quota.usage('owner-a')).toMatchObject({
        limitBytes: TRIAL,
        remainingBytes: 40_000_000,
        percentage: 60,
      });
      await expect(s.quota.reserve(s.tx, 'owner-a', 40_000_000)).resolves.toBeUndefined();
      await expect(s.quota.reserve(s.tx, 'owner-a', 40_000_001)).rejects.toThrow(NOT_ENOUGH_STORAGE);
    });

    it('reserve resolves the allowance after the row lock, through the transaction', async () => {
      const s = billed(0, 0, trialUser(now + 3_600_000));
      await s.quota.reserve(s.tx, 'owner-a', 1);
      expect(s.findUniqueOrThrow).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'owner-a' } }),
      );
      const lockOrder = s.$queryRaw.mock.invocationCallOrder[0];
      expect(lockOrder).toBeLessThan(s.findUniqueOrThrow.mock.invocationCallOrder[0]);
    });

    it('over the trial allowance (e.g. files from before): existing files count, nothing more fits', async () => {
      const s = billed(150_000_000, 0, trialUser(now + 3_600_000));
      expect(await s.quota.usage('owner-a')).toMatchObject({ remainingBytes: 0, level: 'FULL', usedBytes: 150_000_000 });
      await expect(s.quota.reserve(s.tx, 'owner-a', 1)).rejects.toThrow(STORAGE_FULL);
    });

    it('paid access wins over trial dates; an expired trial has no new storage allowance', async () => {
      const paid = { plan: 'monthly', subscriptionStatus: 'active', cancelAtPeriodEnd: false, currentPeriodEnd: new Date(now + 86_400_000) };
      const active = billed(150_000_000, 0, trialUser(now + 3_600_000, paid));
      expect((await active.quota.usage('owner-a')).limitBytes).toBe(5 * GIB);
      await expect(active.quota.reserve(active.tx, 'owner-a', 1)).resolves.toBeUndefined();
      const expired = billed(150_000_000, 0, trialUser(now - 1));
      expect(await expired.quota.usage('owner-a')).toMatchObject({ limitBytes: 0, remainingBytes: 0, percentage: 0, allowanceApplies: false, usedBytes: 150_000_000 });
      await expect(expired.quota.reserve(expired.tx, 'owner-a', 1)).rejects.toThrow(STORAGE_FULL);
    });

    it('allowanceApplies: only when the account is entitled or exempt; the enforced fallback is never presented as one', async () => {
      const future = new Date(now + 86_400_000);
      const paid = { plan: 'monthly', tier: 'PREMIUM', subscriptionStatus: 'active', cancelAtPeriodEnd: false, currentPeriodEnd: future };
      const user = (trial: object | null, account: object | null, createdAt = new Date(now - 3_600_000)) => ({ createdAt, trial, billingAccount: account });
      const cases: [string, object, boolean, number][] = [
        ['trial not started', user(null, null), false, 0],
        ['trial expired', trialUser(now - 1), false, 0],
        ['payment pending', user(null, { ...paid, subscriptionStatus: 'incomplete', currentPeriodEnd: null }), false, 0],
        ['plan unresolved', user(null, { ...paid, priceUnresolved: true }), false, 0],
        ['trial active', trialUser(now + 3_600_000), true, TRIAL],
        ['mapped paid (Premium)', user(null, paid), true, 2_000_000_000],
        ['exempt (created before enforcement)', user(null, null, new Date(now - 2 * 86_400_000)), true, 5 * GIB],
      ];
      for (const [name, u, applies, limit] of cases) {
        const s = billed(1_000, 0, u);
        expect({ name, ...(await s.quota.usage('owner-a')) }).toMatchObject({ name, allowanceApplies: applies, limitBytes: limit });
      }
    });

    it('billing off never reads billing rows (the mock has no user model, so a read would throw)', async () => {
      const s = setup(0, 0, LIMIT);
      expect((await s.quota.usage('owner-a')).limitBytes).toBe(LIMIT);
      await expect(s.quota.reserve(s.prisma as never, 'owner-a', 1)).resolves.toBeUndefined();
    });
  });

  describe('reserve', () => {
    const tx = (s: ReturnType<typeof setup>) =>
      s.prisma as unknown as Parameters<StorageQuota['reserve']>[0];

    it('locks the Customer row first, then sums inside the same transaction', async () => {
      const s = setup(100, 0, LIMIT);
      await s.quota.reserve(tx(s), 'owner-a', 10);
      const [lock, sum] = s.$queryRaw.mock.calls as unknown as [
        TemplateStringsArray,
        ...unknown[],
      ][];
      expect(lock[0].join('')).toContain('FROM "User" WHERE id = ');
      expect(lock[0].join('')).toContain('FOR UPDATE');
      expect(lock[1]).toBe('owner-a');
      expect(sum[0].join('')).toContain('SUM("sizeBytes")');
    });

    it.each([
      ['well under', 100, 0, 10],
      ['fills it exactly', 600, 300, 100],
    ])('%s → allowed', async (_, ready, pending, bytes) => {
      const s = setup(ready, pending, LIMIT);
      await expect(s.quota.reserve(tx(s), 'owner-a', bytes)).resolves.toBe(
        undefined,
      );
    });

    it('one byte over → this file is larger than what is left', async () => {
      const s = setup(600, 300, LIMIT);
      await expect(s.quota.reserve(tx(s), 'owner-a', 101)).rejects.toThrow(
        new ConflictException(NOT_ENOUGH_STORAGE),
      );
    });

    it('a big file is refused even below 80 %', async () => {
      const s = setup(100, 0, LIMIT);
      await expect(s.quota.reserve(tx(s), 'owner-a', 901)).rejects.toThrow(
        NOT_ENOUGH_STORAGE,
      );
    });

    it.each([
      ['READY at the limit', 1000, 0],
      ['in-progress uploads fill it', 400, 600],
      ['over the limit', 1100, 0],
    ])('%s → storage full, even for 1 byte', async (_, ready, pending) => {
      const s = setup(ready, pending, LIMIT);
      await expect(s.quota.reserve(tx(s), 'owner-a', 1)).rejects.toThrow(
        new ConflictException(STORAGE_FULL),
      );
    });
  });
});
