import type { PrismaService } from '../prisma/prisma.service.js';
import { legacyMediaCensus } from './legacy-media-check.js';

const counter = (live: number, retained: number) => ({
  count: vi.fn(async ({ where }: { where: { NOT?: unknown } }) => (where.NOT ? retained : live)),
});

describe('legacyMediaCensus', () => {
  it('counts live and retained rows on retired providers in every media table, plus kept migration sources', async () => {
    const prisma = {
      mediaAsset: counter(18, 2),
      memoryVaultMediaAsset: counter(0, 0),
      recipientPhoto: counter(1, 0),
      myStoryMediaAsset: counter(0, 0),
      myWishMediaAsset: counter(0, 0),
      deathVerificationEvidence: counter(0, 1),
      mediaStorageMigration: { count: vi.fn(async () => 4) },
    };
    expect(await legacyMediaCensus(prisma as unknown as PrismaService)).toEqual({ live: 19, retained: 3, migratedSourceKept: 4 });
    expect(prisma.mediaAsset.count).toHaveBeenCalledWith({
      where: { storageProvider: { not: 'RAILWAY' }, status: 'READY', deletedAt: null },
    });
    expect(prisma.mediaAsset.count).toHaveBeenCalledWith({
      where: { storageProvider: { not: 'RAILWAY' }, NOT: { status: 'READY', deletedAt: null } },
    });
  });
});
