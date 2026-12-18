import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { MediaAssetStatus, MediaStorageProvider } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MEDIA_TABLES } from './media-tables.js';

type Counter = { count(args: object): Promise<number> };

/**
 * Step 3: ImageKit and B2 are retired, so the app serves only RAILWAY rows. Read-only census of rows still recorded
 * on a retired provider, by table: `live` (READY, not deleted: a customer would lose access), `retained` (deleted or
 * never completed, file not removed at the provider) and migrated rows whose source file was kept. Counts only.
 * Pre-deploy gate: any live row fails it, so this build never replaces one that might still be serving them.
 */
export async function legacyMediaCensus(prisma: PrismaService, logger = new Logger('LegacyMediaCheck')) {
  const retired = { storageProvider: { not: MediaStorageProvider.RAILWAY } };
  const live = { status: MediaAssetStatus.READY, deletedAt: null };
  const total = { live: 0, retained: 0, migratedSourceKept: 0 };
  for (const table of MEDIA_TABLES) {
    const delegate = prisma[table] as unknown as Counter;
    const [l, r] = await Promise.all([
      delegate.count({ where: { ...retired, ...live } }),
      delegate.count({ where: { ...retired, NOT: live } }),
    ]);
    total.live += l;
    total.retained += r;
    if (l || r) logger.warn(`legacy_media ${table} live ${l} retained ${r}`);
  }
  total.migratedSourceKept = await prisma.mediaStorageMigration.count({ where: { sourceDeletedAt: null } });
  logger.log(`legacy_media_census live ${total.live} retained ${total.retained} migrated_source_kept ${total.migratedSourceKept}`);
  return total;
}

// node dist/media/legacy-media-check.js   (pre-deploy: exits 1 if any live row is on a retired provider)
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (existsSync('.env')) process.loadEnvFile();
  const prisma = new PrismaService(new ConfigService());
  try {
    const { live } = await legacyMediaCensus(prisma);
    if (live) {
      new Logger('LegacyMediaCheck').error(`legacy_media_live ${live}: migrate or retire these rows before deploying`);
      process.exitCode = 1;
    }
  } finally {
    await prisma.$disconnect();
  }
}
