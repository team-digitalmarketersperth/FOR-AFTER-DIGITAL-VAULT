import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { BACKUP_MEDIA_FENCE, MediaCleanup } from '../src/media/media-cleanup.service.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

// The backup's media deletion fence on real PostgreSQL: while a session holds the advisory lock the way
// scripts/ops/vault-backup.mjs does, MediaCleanup.purge leaves bucket files in place (deferred, retried later); once
// it is released they are deleted. Storage is a fake; the rows are ids only (nothing to mark in the database).
describe('Backup media deletion fence (e2e, PostgreSQL)', () => {
  let prisma: PrismaService;
  let cleanup: MediaCleanup;
  const deleted: string[] = [];
  const ids = new Map<string, string>();
  const bucketRow = (name: string) => ({ id: ids.get(name) ?? ids.set(name, randomUUID()).get(name)!, storageKey: `/fence/${name}.jpg`, storageProvider: 'RAILWAY' as const, providerFileId: 'etag', createdAt: new Date(Date.now() - 86_400_000) });

  beforeAll(async () => {
    const ref = await Test.createTestingModule({ imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule] }).compile();
    prisma = ref.get(PrismaService);
    await prisma.$connect();
    const storage = { deleteObject: async (r: { storageKey: string }) => void deleted.push(r.storageKey) };
    cleanup = new MediaCleanup(prisma, storage as never, ref.get(ConfigService));
  });
  afterAll(() => prisma?.$disconnect());

  it('a held fence defers bucket deletes; released, the same purge deletes them', async () => {
    const backup = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await backup.connect();
    try {
      await backup.query('SELECT pg_advisory_lock($1)', [BACKUP_MEDIA_FENCE]);
      expect(await cleanup.purge('mediaAsset', [bucketRow('a')])).toEqual({ purged: 0, failed: 0, deferred: 1 });
      expect(deleted).toEqual([]);
      await backup.query('SELECT pg_advisory_unlock($1)', [BACKUP_MEDIA_FENCE]);
      expect(await cleanup.purge('mediaAsset', [bucketRow('a')])).toEqual({ purged: 1, failed: 0, deferred: 0 });
      expect(deleted).toEqual(['/fence/a.jpg']);
    } finally {
      await backup.end();
    }
  });

  it('a backup that dies releases the fence with its session: deletes resume', async () => {
    const backup = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await backup.connect();
    await backup.query('SELECT pg_advisory_lock($1)', [BACKUP_MEDIA_FENCE]);
    expect((await cleanup.purge('mediaAsset', [bucketRow('b')])).deferred).toBe(1);
    await backup.end(); // the process is gone
    expect((await cleanup.purge('mediaAsset', [bucketRow('b')])).purged).toBe(1);
  });

  it('purges never block each other or a starting backup: the check holds nothing', async () => {
    await Promise.all([1, 2, 3].map((i) => cleanup.purge('mediaAsset', [bucketRow(`c${i}`)])));
    const backup = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await backup.connect();
    try {
      await backup.query(`SET lock_timeout = '1s'`);
      await expect(backup.query('SELECT pg_advisory_lock($1)', [BACKUP_MEDIA_FENCE])).resolves.toBeTruthy();
    } finally {
      await backup.end();
    }
  });
});
