import { Logger } from '@nestjs/common';
import { fileStart } from '../../test/fake-media-storage.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  migrateImageKitToRailway,
  type MigrationStorage,
} from './migrate-imagekit-to-railway.js';
import { ObjectExists } from './storage/railway-media-storage.service.js';

const jpeg = new Uint8Array([...fileStart('image/jpeg'), ...new Uint8Array(20).fill(7)]);
const row = {
  id: 'p1',
  storageKey: '/for-after/users/u1/messages/m1/photo/p1.jpg',
  providerFileId: 'ikfile1',
  mimeType: 'image/jpeg',
  sizeBytes: jpeg.length,
};
const stream = (bytes: Uint8Array) =>
  (async function* () {
    yield bytes.subarray(0, 5);
    yield bytes.subarray(5);
  })();

const setup = (rows = [row]) => {
  const table = (r: object[]) => ({
    findMany: vi.fn().mockResolvedValue(r),
    count: vi.fn().mockResolvedValue(2),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  });
  const ledger = { create: vi.fn(), count: vi.fn().mockResolvedValue(3) };
  const prisma = {
    mediaAsset: table(rows),
    memoryVaultMediaAsset: table([]),
    recipientPhoto: table([]),
    myStoryMediaAsset: table([]),
    myWishMediaAsset: table([]),
    deathVerificationEvidence: table([]),
    mediaStorageMigration: ledger,
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  };
  const bucket = new Map<string, Uint8Array>();
  const storage = {
    source: {
      verifyUpload: vi.fn(async () => ({ sizeBytes: jpeg.length, isPrivate: true, providerFileId: 'ikfile1' })),
      openRead: vi.fn(async () => stream(jpeg)),
    },
    dest: {
      putObject: vi.fn(async (key: string, bytes: Uint8Array) => {
        if (bucket.has(key)) throw new ObjectExists();
        bucket.set(key, bytes);
        return 'etag1';
      }),
      stat: vi.fn(async (key: string) =>
        bucket.has(key)
          ? { sizeBytes: bucket.get(key)!.length, contentType: 'image/jpeg', providerFileId: 'etag1' }
          : null,
      ),
      openRead: vi.fn(async (ref: { storageKey: string }) => stream(bucket.get(ref.storageKey)!)),
      createAccessUrl: vi.fn(async () => 'https://bucket.test/signed'),
      deleteObject: vi.fn(async (ref: { storageKey: string }) => void bucket.delete(ref.storageKey)),
    },
    fetchRange: vi.fn(async (_url: string, end: number) => jpeg.slice(0, end + 1)),
  } satisfies MigrationStorage;
  const logger = new Logger('test');
  vi.spyOn(logger, 'log').mockImplementation(() => undefined);
  vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  const run = (apply: boolean) =>
    migrateImageKitToRailway(prisma as unknown as PrismaService, storage, apply, logger);
  return { prisma, ledger, bucket, storage, run, logger };
};

describe('migrateImageKitToRailway', () => {
  it('dry run: counts and checks sources, writes nothing', async () => {
    const t = setup();
    const result = await t.run(false);
    expect(result).toMatchObject({ candidates: 1, bytes: jpeg.length, migrated: 0, excluded: 12, unpurged: 12, sourceKept: 3, sourceMissing: 0 });
    expect(t.storage.dest.putObject).not.toHaveBeenCalled();
    expect(t.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('copies, verifies the bytes back, then switches the row and records the source together', async () => {
    const t = setup();
    expect(await t.run(true)).toMatchObject({ migrated: 1, failed: 0 });
    expect(t.bucket.get(row.storageKey)).toEqual(jpeg);
    expect(t.prisma.mediaAsset.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 'p1', storageProvider: 'IMAGEKIT', status: 'READY', deletedAt: null }),
      data: { storageProvider: 'RAILWAY', providerFileId: 'etag1' },
    });
    expect(t.ledger.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ mediaTable: 'mediaAsset', mediaId: 'p1', sourceProvider: 'IMAGEKIT', sourceFileId: 'ikfile1', sizeBytes: jpeg.length, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }),
    });
  });

  it('resumes onto an identical object; refuses one that differs and leaves the row on ImageKit', async () => {
    const t = setup();
    t.bucket.set(row.storageKey, jpeg);
    expect(await t.run(true)).toMatchObject({ migrated: 1 });

    const u = setup();
    u.bucket.set(row.storageKey, new Uint8Array(jpeg).fill(1, 10));
    expect(await u.run(true)).toMatchObject({ migrated: 0, failed: 1 });
    expect(u.bucket.has(row.storageKey)).toBe(true); // not ours: never deleted
    expect(u.prisma.mediaAsset.updateMany).not.toHaveBeenCalled();
  });

  it('a source that is missing, public or a different size is never copied', async () => {
    for (const meta of [null, { sizeBytes: jpeg.length, isPrivate: false }, { sizeBytes: 3, isPrivate: true }]) {
      const t = setup();
      t.storage.source.verifyUpload.mockResolvedValueOnce(meta as never);
      expect(await t.run(true)).toMatchObject({ migrated: 0, failed: 1 });
      expect(t.storage.dest.putObject).not.toHaveBeenCalled();
    }
  });

  it('a row deleted meanwhile: no ledger entry, and its unused copy is removed', async () => {
    const t = setup();
    t.prisma.mediaAsset.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await t.run(true)).toMatchObject({ migrated: 0, failed: 1 });
    expect(t.ledger.create).not.toHaveBeenCalled();
    expect(t.bucket.has(row.storageKey)).toBe(false);
  });

  it('a failed signed range read (playback check) keeps the row on ImageKit', async () => {
    const t = setup();
    t.storage.fetchRange.mockResolvedValueOnce(null as never);
    expect(await t.run(true)).toMatchObject({ migrated: 0, failed: 1 });
    expect(t.prisma.$transaction).not.toHaveBeenCalled();
  });
});
