import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../prisma/prisma.service.js';
import { GoneException } from '@nestjs/common';
import { MediaCleanup, UPLOAD_EXPIRED } from './media-cleanup.service.js';
import {
  MediaStorageThrottled,
  type MediaStorage,
} from './storage/media-storage.service.js';

const NOW = new Date('2026-10-07T12:00:00Z');
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const row = (over: object = {}) => ({
  id: 'a1',
  storageKey: '/for-after/users/u/messages/m/photo/a1.jpg',
  storageProvider: 'RAILWAY' as 'RAILWAY' | 'IMAGEKIT' | 'B2',
  providerFileId: 'etag1',
  createdAt: minutesAgo(120),
  ...over,
});

const setup = (env: Record<string, string> = {}) => {
  const table = () => ({
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  });
  const prisma = {
    mediaAsset: table(),
    memoryVaultMediaAsset: table(),
    recipientPhoto: table(),
    myStoryMediaAsset: table(),
    myWishMediaAsset: table(),
    mediaStorageMigration: {
      findUnique: vi.fn().mockResolvedValue(null),
      update: vi.fn(),
    },
    // The backup's deletion fence: free unless a test says otherwise.
    $queryRaw: vi.fn().mockResolvedValue([{ ok: true }]),
  };
  const storage = { deleteObject: vi.fn().mockResolvedValue(undefined) };
  const cleanup = new MediaCleanup(
    prisma as unknown as PrismaService,
    storage as unknown as MediaStorage,
    {
      get: (key: string) =>
        ({ MEDIA_UPLOAD_URL_TTL_SECONDS: '600', ...env })[key],
    } as unknown as ConfigService,
  );
  return { prisma, storage, cleanup };
};

describe('MediaCleanup', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it('purge: deletes the bucket file, then marks only a not-yet-marked row', async () => {
    const { prisma, storage, cleanup } = setup();
    expect(await cleanup.purge('mediaAsset', [row()], NOW)).toEqual({ purged: 1, failed: 0, deferred: 0 });
    expect(storage.deleteObject.mock.calls).toEqual([[row()]]);
    expect(prisma.mediaAsset.updateMany).toHaveBeenCalledWith({
      where: { id: 'a1', storageDeletedAt: null },
      data: { storageDeletedAt: NOW },
    });
    expect(storage.deleteObject.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.mediaAsset.updateMany.mock.invocationCallOrder[0],
    );
  });

  it('purge: a provider failure is logged by id only, left unmarked for retry, and never thrown', async () => {
    const { prisma, storage, cleanup } = setup();
    storage.deleteObject.mockRejectedValueOnce(new Error('bucket secret detail'));
    expect(await cleanup.purge('mediaAsset', [row()], NOW)).toEqual({ purged: 0, failed: 1, deferred: 0 });
    expect(prisma.mediaAsset.updateMany).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('Media a1 file cleanup failed; will retry');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });

  it('purge: an unsettled bucket row is deleted now but marked only after settling (a late staged upload goes too)', async () => {
    const { prisma, storage, cleanup } = setup();
    const fresh = row({ createdAt: minutesAgo(5) });
    expect(await cleanup.purge('mediaAsset', [fresh], NOW)).toEqual({ purged: 0, failed: 0, deferred: 1 });
    expect(storage.deleteObject).toHaveBeenCalledWith(fresh);
    expect(prisma.mediaAsset.updateMany).not.toHaveBeenCalled();
  });

  it('purge: a row on a retired provider (ImageKit, B2) is never deleted, reinterpreted or marked deleted', async () => {
    const { prisma, storage, cleanup } = setup();
    const legacy = [row({ id: 'i1', storageProvider: 'IMAGEKIT', providerFileId: 'ik1' }), row({ id: 'b1', storageProvider: 'B2', providerFileId: null })];
    expect(await cleanup.purge('mediaAsset', legacy, NOW)).toEqual({ purged: 0, failed: 0, deferred: 0 });
    expect(storage.deleteObject).not.toHaveBeenCalled();
    expect(prisma.mediaAsset.updateMany).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled(); // no bucket row, no fence query
  });

  it('claimScan: holds only a live PENDING_UPLOAD row inside its completion window, by touching updatedAt', async () => {
    const { prisma, cleanup } = setup();
    // A tab backgrounded after the upload: confirmed 5 h later, still in the window.
    expect(
      await cleanup.claimScan('recipientPhoto', 'p1', minutesAgo(300), NOW),
    ).toBe(true);
    expect(prisma.recipientPhoto.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'p1',
        status: 'PENDING_UPLOAD',
        deletedAt: null,
        createdAt: { gt: minutesAgo(24 * 60) },
      },
      data: { updatedAt: NOW },
    });
    prisma.recipientPhoto.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(
      await cleanup.claimScan('recipientPhoto', 'p1', minutesAgo(300), NOW),
    ).toBe(false);
    // Past the window: an explicit 410, nothing claimed.
    prisma.recipientPhoto.updateMany.mockClear();
    await expect(
      cleanup.claimScan('recipientPhoto', 'p1', minutesAgo(24 * 60), NOW),
    ).rejects.toEqual(new GoneException(UPLOAD_EXPIRED));
    expect(prisma.recipientPhoto.updateMany).not.toHaveBeenCalled();
  });

  it('purge: a throttled provider stops the batch; the rest wait unmarked for the next run', async () => {
    const { prisma, storage, cleanup } = setup();
    storage.deleteObject.mockRejectedValueOnce(new MediaStorageThrottled('slow down'));
    const rows = [row({ id: 'a1' }), row({ id: 'a2' }), row({ id: 'a3' })];
    expect(await cleanup.purge('mediaAsset', rows, NOW)).toEqual({ purged: 0, failed: 1, deferred: 2 });
    expect(storage.deleteObject).toHaveBeenCalledTimes(1);
    expect(prisma.mediaAsset.updateMany).not.toHaveBeenCalled();
  });

  it('purge: a migrated row deletes only its bucket copy; the kept ImageKit source is never touched', async () => {
    const { prisma, storage, cleanup } = setup();
    expect(await cleanup.purge('mediaAsset', [row()], NOW)).toEqual({ purged: 1, failed: 0, deferred: 0 });
    expect(storage.deleteObject.mock.calls.map(([r]) => r.storageProvider)).toEqual(['RAILWAY']);
    expect(prisma.mediaStorageMigration.findUnique).not.toHaveBeenCalled();
    expect(prisma.mediaStorageMigration.update).not.toHaveBeenCalled();
  });

  it('purge: while a backup holds the fence, bucket files stay (deferred, unmarked)', async () => {
    const { prisma, storage, cleanup } = setup();
    prisma.$queryRaw.mockResolvedValueOnce([{ ok: false }]);
    expect(await cleanup.purge('mediaAsset', [row({ id: 'b1' }), row({ id: 'b2' })], NOW)).toEqual({ purged: 0, failed: 0, deferred: 2 });
    expect(storage.deleteObject).not.toHaveBeenCalled();
    expect(prisma.mediaAsset.updateMany).not.toHaveBeenCalled();
    // Fence released: the next purge (reconcile) deletes it.
    expect(await cleanup.purge('mediaAsset', [row({ id: 'b1' })], NOW)).toEqual({ purged: 1, failed: 0, deferred: 0 });
  });

  it('purge: an unreadable fence defers bucket deletes, never deletes blind', async () => {
    const { prisma, storage, cleanup } = setup();
    prisma.$queryRaw.mockRejectedValueOnce(new Error('db down'));
    expect(await cleanup.purge('mediaAsset', [row()], NOW)).toEqual({ purged: 0, failed: 0, deferred: 1 });
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it('reconcile: retires abandoned uploads no scan holds, then retries settled bucket leftovers only, bounded', async () => {
    const { prisma, storage, cleanup } = setup();
    prisma.memoryVaultMediaAsset.findMany.mockResolvedValue([row({ id: 'm1' })]);
    expect(await cleanup.reconcile(NOW)).toEqual({ purged: 1, failed: 0, deferred: 0 });
    for (const table of [prisma.mediaAsset, prisma.memoryVaultMediaAsset, prisma.recipientPhoto, prisma.myStoryMediaAsset, prisma.myWishMediaAsset]) {
      expect(table.updateMany.mock.calls[0][0]).toEqual({
        where: {
          status: 'PENDING_UPLOAD',
          deletedAt: null,
          // past the completion window (24 h) ...
          createdAt: { lte: minutesAgo(24 * 60) },
          // ... and no verification started in the last scan lease (2 + 10 min)
          updatedAt: { lt: minutesAgo(12) },
        },
        data: { deletedAt: NOW },
      });
      const query = table.findMany.mock.calls[0][0];
      expect(query.where).toEqual({
        storageProvider: 'RAILWAY',
        storageDeletedAt: null,
        createdAt: { lt: minutesAgo(70) },
        OR: [{ deletedAt: { not: null } }, { status: 'FAILED' }],
      });
      expect(query.take).toBe(100);
    }
    expect(storage.deleteObject).toHaveBeenCalledTimes(1);
  });

  it('reconcile: one table’s database error does not stop the others', async () => {
    const { prisma, cleanup } = setup();
    prisma.mediaAsset.updateMany.mockRejectedValueOnce(new Error('db down'));
    prisma.recipientPhoto.findMany.mockResolvedValue([row()]);
    expect(await cleanup.reconcile(NOW)).toEqual({ purged: 1, failed: 0, deferred: 0 });
  });

  it('interval 0 turns the periodic run off; invalid values stop startup', () => {
    const { prisma, cleanup } = setup({ MEDIA_CLEANUP_INTERVAL_SECONDS: '0' });
    cleanup.onApplicationBootstrap();
    expect(prisma.mediaAsset.updateMany).not.toHaveBeenCalled();
    expect(() => setup({ MEDIA_CLEANUP_INTERVAL_SECONDS: '-1' })).toThrow(
      'MEDIA_CLEANUP_INTERVAL_SECONDS',
    );
  });
});
