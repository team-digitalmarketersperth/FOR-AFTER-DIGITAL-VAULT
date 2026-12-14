import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  MediaAssetStatus,
  MediaStorageProvider,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MEDIA_TABLES, type MediaTable } from './media-tables.js';
import { hasFileSignature, SIGNATURE_BYTES } from './media.service.js';
import type { ImageKitMediaStorage } from './storage/imagekit-media-storage.service.js';
import type { StoredRef } from './storage/media-storage.service.js';
import {
  ObjectExists,
  type RailwayMediaStorage,
} from './storage/railway-media-storage.service.js';
import { RoutingMediaStorage } from './storage/routing-media-storage.service.js';

type Row = {
  id: string;
  storageKey: string;
  providerFileId: string | null;
  mimeType: string;
  sizeBytes: number;
};
type Delegate = {
  findMany(args: object): Promise<Row[]>;
  count(args: object): Promise<number>;
  updateMany(args: object): Promise<{ count: number }>;
};

/** The two providers, as the migration needs them. */
export type MigrationStorage = {
  source: Pick<ImageKitMediaStorage, 'verifyUpload' | 'openRead'>;
  dest: Pick<
    RailwayMediaStorage,
    'putObject' | 'openRead' | 'stat' | 'createAccessUrl' | 'deleteObject'
  >;
  /** A short-lived signed GET, fetched with a Range header (playback/seeking check). */
  fetchRange?: (url: string, end: number) => Promise<Uint8Array | null>;
};

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes);
const ref = (row: Row, provider: MediaStorageProvider): StoredRef => ({
  storageKey: row.storageKey,
  storageProvider: provider,
  providerFileId: provider === MediaStorageProvider.IMAGEKIT ? row.providerFileId : null,
});

async function readAll(stream: AsyncIterable<Uint8Array>, cap: number) {
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    // One byte past the expected size is enough to know it differs.
    if (total > cap + 1) throw new Error('larger than recorded');
    parts.push(chunk);
  }
  return new Uint8Array(Buffer.concat(parts));
}

const fetchRange = async (url: string, end: number) => {
  const res = await fetch(url, { headers: { Range: `bytes=0-${end}` } });
  return res.status === 206 ? new Uint8Array(await res.arrayBuffer()) : null;
};

/**
 * ImageKit → Railway bucket, for live READY ImageKit rows in every media table.
 * Dry run unless `apply`: counts, bytes, exclusions, and whether each source
 * file is present (read-only). Apply, per file:
 *  1. source = the ImageKit original (orig-true) at the row's own path, private,
 *     with the recorded size;
 *  2. copied to the same path in the bucket, never replacing an object
 *     (If-None-Match), the bucket checking the SHA-256 on receipt;
 *  3. destination read back whole: size, SHA-256, type and file signature must
 *     match, and a short-lived signed URL must serve a byte range (seeking);
 *  4. only then, in one transaction, the row switches to RAILWAY (only if it is
 *     still the same live READY ImageKit row) and the ledger keeps the source
 *     reference for rollback.
 * READY status, sizes and quota are untouched (the bytes are the same). An
 * interrupted copy is resumed: an object already at the destination is used
 * only if its SHA-256 equals the source's, otherwise the row is reported and
 * left on ImageKit. Source files are never deleted. Logs ids and counts only.
 */
export async function migrateImageKitToRailway(
  prisma: PrismaService,
  storage: MigrationStorage,
  apply: boolean,
  logger = new Logger('ImageKitToRailway'),
) {
  const total = { candidates: 0, bytes: 0, migrated: 0, failed: 0, excluded: 0, unpurged: 0, sourceKept: 0, sourceMissing: 0 };
  for (const table of MEDIA_TABLES) {
    const delegate = prisma[table] as unknown as Delegate;
    const live = { storageProvider: MediaStorageProvider.IMAGEKIT };
    const rows = await delegate.findMany({
      where: { ...live, status: MediaAssetStatus.READY, deletedAt: null },
      select: { id: true, storageKey: true, providerFileId: true, mimeType: true, sizeBytes: true },
      orderBy: { createdAt: 'asc' },
    });
    // Not ready media (pending, failed, deleted): never copied; cleanup handles them on ImageKit.
    const excluded = await delegate.count({
      where: { ...live, NOT: { status: MediaAssetStatus.READY, deletedAt: null } },
    });
    const bytes = rows.reduce((s, r) => s + r.sizeBytes, 0);
    total.candidates += rows.length;
    total.bytes += bytes;
    // Excluded rows whose ImageKit file cleanup has not yet removed: ImageKit is still needed for them.
    const unpurged = await delegate.count({
      where: { ...live, storageDeletedAt: null, NOT: { status: MediaAssetStatus.READY, deletedAt: null } },
    });
    total.excluded += excluded;
    total.unpurged += unpurged;
    logger.log(`table ${table} candidates ${rows.length} bytes ${bytes} excluded ${excluded} unpurged ${unpurged}`);
    for (const row of rows) {
      const ctx = `${table} ${row.id}`;
      try {
        if (!apply) {
          const found = row.providerFileId
            ? await storage.source.verifyUpload(row.storageKey, row.providerFileId)
            : null;
          if (!found || found.sizeBytes !== row.sizeBytes) {
            total.sourceMissing++;
            logger.warn(`source_missing_or_differs ${ctx}`);
          }
          continue;
        }
        await migrateOne(prisma, storage, table, row);
        total.migrated++;
        logger.log(`migrated ${ctx}`);
      } catch (err) {
        total.failed++;
        logger.warn(`migration_failed ${ctx} (${err instanceof Error ? err.message : 'error'})`);
      }
    }
  }
  // Migrated rows whose ImageKit source is kept for rollback: deleting them still calls ImageKit.
  total.sourceKept = await prisma.mediaStorageMigration.count({ where: { sourceDeletedAt: null } });
  logger.log(
    `migration_${apply ? 'done' : 'dry_run'} candidates ${total.candidates} bytes ${total.bytes} ` +
      `migrated ${total.migrated} failed ${total.failed} excluded ${total.excluded} unpurged ${total.unpurged} source_kept ${total.sourceKept} source_missing ${total.sourceMissing}`,
  );
  return total;
}

async function migrateOne(
  prisma: PrismaService,
  storage: MigrationStorage,
  table: MediaTable,
  row: Row,
) {
  const signal = AbortSignal.timeout(10 * 60_000);
  // 1. The source original, at exactly this row's path, private, recorded size.
  if (!row.providerFileId) throw new Error('no source file id');
  const meta = await storage.source.verifyUpload(row.storageKey, row.providerFileId);
  if (!meta) throw new Error('source missing');
  if (meta.isPrivate === false) throw new Error('source not private');
  if (meta.sizeBytes !== row.sizeBytes) throw new Error('source size differs');
  const bytes = await readAll(
    await storage.source.openRead(ref(row, MediaStorageProvider.IMAGEKIT), signal),
    row.sizeBytes,
  );
  if (bytes.length !== row.sizeBytes) throw new Error('source size differs');
  if (!hasFileSignature(row.mimeType, bytes.subarray(0, SIGNATURE_BYTES))) {
    throw new Error('source signature differs');
  }
  const digest = sha256(bytes);
  const hex = digest.copy().digest('hex');
  const b64 = digest.digest('base64');

  // 2. Copy, never replacing; a resumed run accepts only an identical object.
  const destRef = ref(row, MediaStorageProvider.RAILWAY);
  let wrote = true;
  try {
    await storage.dest.putObject(row.storageKey, bytes, row.mimeType, b64, signal);
  } catch (err) {
    if (!(err instanceof ObjectExists)) throw err;
    wrote = false;
  }

  // 3. Read the destination back.
  const stat = await storage.dest.stat(row.storageKey);
  const back = await readAll(await storage.dest.openRead(destRef, signal), row.sizeBytes);
  const same =
    stat?.sizeBytes === row.sizeBytes &&
    stat.contentType === row.mimeType &&
    back.length === row.sizeBytes &&
    sha256(back).digest('hex') === hex;
  if (!same) {
    // Ours (just written) and wrong: remove it. A pre-existing one is left for review.
    if (wrote) await storage.dest.deleteObject(destRef);
    throw new Error(wrote ? 'destination differs after copy' : 'destination exists and differs');
  }
  const range = await (storage.fetchRange ?? fetchRange)(
    await storage.dest.createAccessUrl(destRef, 60),
    SIGNATURE_BYTES - 1,
  );
  if (!range || Buffer.compare(range, bytes.subarray(0, SIGNATURE_BYTES)) !== 0) {
    throw new Error('signed range read failed');
  }

  // 4. Switch the row and record the source, together.
  const switched = await prisma.$transaction(async (tx) => {
    const { count } = await (tx[table] as unknown as Delegate).updateMany({
      where: {
        id: row.id,
        storageProvider: MediaStorageProvider.IMAGEKIT,
        storageKey: row.storageKey,
        status: MediaAssetStatus.READY,
        deletedAt: null,
      },
      data: { storageProvider: MediaStorageProvider.RAILWAY, providerFileId: stat.providerFileId },
    });
    if (!count) return false;
    await tx.mediaStorageMigration.create({
      data: {
        mediaTable: table,
        mediaId: row.id,
        sourceProvider: MediaStorageProvider.IMAGEKIT,
        sourceKey: row.storageKey,
        sourceFileId: row.providerFileId,
        destProvider: MediaStorageProvider.RAILWAY,
        destKey: row.storageKey,
        sizeBytes: row.sizeBytes,
        sha256: hex,
      },
    });
    return true;
  });
  if (!switched) {
    // Deleted or changed meanwhile: the copy at this row's own path is unused.
    await storage.dest.deleteObject(destRef);
    throw new Error('row changed during migration');
  }
}

/**
 * node dist/media/migrate-imagekit-to-railway.js [--apply]
 * Or as a pre-deploy step: MEDIA_MIGRATION=dry-run|apply (unset: does nothing).
 */
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (existsSync('.env')) process.loadEnvFile();
  const mode = process.argv.includes('--apply')
    ? 'apply'
    : (process.env.MEDIA_MIGRATION ?? '').trim() ||
      (process.argv.includes('--dry-run') ? 'dry-run' : '');
  const logger = new Logger('ImageKitToRailway');
  if (mode !== 'apply' && mode !== 'dry-run') {
    logger.log('migration_skipped (MEDIA_MIGRATION not set)');
  } else {
    const config = new ConfigService();
    const routing = new RoutingMediaStorage(config);
    if (!routing.imageKit || !routing.railway) {
      throw new Error('Both ImageKit and the media bucket must be configured.');
    }
    const prisma = new PrismaService(config);
    try {
      await migrateImageKitToRailway(
        prisma,
        { source: routing.imageKit, dest: routing.railway },
        mode === 'apply',
        logger,
      );
    } finally {
      await prisma.$disconnect();
    }
  }
}
