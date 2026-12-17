// Database + media backup, and a restore drill into a disposable target (launch blocker: hosting continuity).
//
//   node scripts/ops/vault-backup.mjs backup         dump + media copy + manifest, all encrypted, to the destination
//   node scripts/ops/vault-backup.mjs restore-drill  latest backup -> disposable local DB + media dir, then verify
//
// Consistency: the dump runs on a snapshot exported from a REPEATABLE READ transaction, and the same transaction
// records row counts and every live object reference, so the manifest and the dump describe one database state.
// Every table in the public schema is counted in the same snapshot, and the drill compares every one after restore.
// Media: every bucket (RAILWAY) object a live row in the snapshot references is copied, byte for byte, with its SHA-256.
// The app may not physically delete a bucket file meanwhile: this run holds the deletion fence (an advisory lock that
// MediaCleanup.purge checks, BACKUP_MEDIA_FENCE in src/media/media-cleanup.service.ts) from before the snapshot until
// the last copy, and purge defers bucket deletes while it is held. So a referenced object that is missing is a real
// inconsistency: the run fails and the previous complete backup stays the latest. Rows on other providers (IMAGEKIT,
// B2) are not in the bucket: the backup is labelled PARTIAL and names them (coverage, notCovered in the manifest).
// A manifest is written last, so an interrupted run leaves no manifest and the drill uses the previous complete one.
// Plaintext: the dump exists unencrypted only in a private temporary folder (mkdtemp, owner-only on POSIX) and in
// memory; it is removed on success, on any handled failure and on SIGTERM/SIGINT. A SIGKILL or a crash of the host can
// still leave it in that temporary folder until the machine or container is discarded (no secure erasure is claimed).
// Encryption: AES-256-GCM per file (12-byte IV | ciphertext | 16-byte tag) with BACKUP_ENCRYPTION_KEY (32 bytes,
// base64), kept outside the destination. Nothing here prints a secret, a key, or any content.
//
// Source env: DATABASE_URL, MEDIA_BUCKET_{ENDPOINT,NAME,REGION,ACCESS_KEY_ID,SECRET_ACCESS_KEY}.
// Destination: BACKUP_DEST_DIR (a local folder) or BACKUP_S3_{ENDPOINT,BUCKET,REGION,ACCESS_KEY_ID,SECRET_ACCESS_KEY}
// (any S3-compatible private bucket with a key scoped to that bucket). BACKUP_KEEP_DAYS (default 30): manifests older
// than that are pruned after a successful backup (the newest always stays), then the dumps and media copies that no
// kept manifest needs. BACKUP_HEARTBEAT_URL (optional): requested after a complete backup only, so a dead-man's-switch
// monitor alerts on a failed or missed run alike.
// Restore drill env: RESTORE_DATABASE_URL (localhost, database name must end in _restore_drill) and RESTORE_MEDIA_DIR
// (restored objects are written there at their bucket paths). RESTORE_MANIFEST (optional): a retained manifest name
// (manifests/<stamp>.json.enc) instead of the latest.
//
//   node scripts/ops/vault-backup.mjs restore        latest (or RESTORE_MANIFEST) backup -> a NEW hosted database + bucket
//
// Restore env: RESTORE_TARGET_DATABASE_URL (any host; its public schema must have no tables: nothing is dropped or
// overwritten), RESTORE_CONFIRM (the target typed back as host:port/database), and one media target:
// RESTORE_TARGET_S3_{ENDPOINT,BUCKET,REGION,ACCESS_KEY_ID,SECRET_ACCESS_KEY} (must be empty; objects are written with
// If-None-Match) or RESTORE_TARGET_MEDIA_DIR (absent or empty). Refused when the target is the live source (DATABASE_URL,
// MEDIA_BUCKET_*) or the backup bucket. The dump is applied in one transaction, so a failure leaves the target empty.
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import pg from 'pg';

const env = process.env;
const need = (k) => env[k] || fail(`${k} is not set`);
// Thrown, not exit(): the finally blocks still remove the plaintext dump.
function fail(msg) {
  throw new Error(msg);
}
// libpq settings from a URL, passed in the environment: a password never appears in a command line or process list.
const pgEnv = (url) => {
  const u = new URL(url);
  const ssl = u.searchParams.get('sslmode');
  return { ...env, PGHOST: u.hostname.replace(/^\[|\]$/g, ''), PGPORT: u.port || '5432', PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: decodeURIComponent(u.pathname.slice(1)), ...(ssl && { PGSSLMODE: ssl }) };
};

// pg_dump / pg_restore, asynchronously so a SIGTERM is handled (and the child stopped) while it runs.
let child;
const pgTool = (cmd, args, url) =>
  new Promise((resolve, reject) => {
    child = spawn(cmd, args, { env: pgEnv(url), stdio: ['ignore', 'ignore', 'inherit'] });
    child.on('error', reject);
    child.on('exit', (code, signal) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited with ${code ?? signal}`))));
  }).finally(() => (child = undefined));
// Folders holding plaintext (dump, restored media are the drill's own output): removed on SIGTERM/SIGINT too.
const plaintext = new Set();
const privateDir = (prefix) => {
  const d = mkdtempSync(join(tmpdir(), prefix)); // mode 0700 on POSIX
  plaintext.add(d);
  return d;
};
const dropDir = (d) => (rmSync(d, { recursive: true, force: true }), plaintext.delete(d));
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.once(sig, () => {
    child?.kill('SIGTERM');
    for (const d of plaintext) rmSync(d, { recursive: true, force: true });
    console.error(`[backup] FAILED: stopped by ${sig} (no manifest written; the previous complete backup stays latest)`);
    process.exit(1);
  });
}
// Same as objectKey() in src/media/storage/railway-media-storage.service.ts: stored keys start with "/", objects do not.
const objectKey = (storageKey) => storageKey.replace(/^\/+/, '');
// MediaCleanup.purge defers bucket deletes while this is held (src/media/media-cleanup.service.ts, same number).
const BACKUP_MEDIA_FENCE = 7046150001;

// Every column that holds a storage key (prisma/schema.prisma: storageKey + storageProvider).
const MEDIA_TABLES = ['MediaAsset', 'MemoryVaultMediaAsset', 'MyStoryMediaAsset', 'MyWishMediaAsset', 'RecipientPhoto', 'DeathVerificationEvidence'];
const tablesSql = `SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`;
// Live objects a restore must be able to serve: READY, not deleted.
const refsSql = MEDIA_TABLES.map((t) => `SELECT '${t}' AS "table", "storageProvider"::text AS provider, "storageKey" AS key, "sizeBytes" AS size FROM "${t}" WHERE status = 'READY' AND "deletedAt" IS NULL`).join(' UNION ALL ');

const key = () => {
  const k = Buffer.from(need('BACKUP_ENCRYPTION_KEY'), 'base64');
  if (k.length !== 32) fail('BACKUP_ENCRYPTION_KEY must be 32 bytes, base64');
  return k;
};
const encrypt = (buf, k) => {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', k, iv);
  return Buffer.concat([iv, c.update(buf), c.final(), c.getAuthTag()]);
};
const decrypt = (buf, k) => {
  const d = createDecipheriv('aes-256-gcm', k, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(buf.length - 16));
  return Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]); // throws if tampered or wrong key
};
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
// <prefix>_FORCE_PATH_STYLE=true for S3-compatible stores without virtual-host buckets (MinIO, some self-hosted).
const s3 = (p) => new S3Client({ endpoint: need(`${p}_ENDPOINT`), region: env[`${p}_REGION`] || 'auto', forcePathStyle: env[`${p}_FORCE_PATH_STYLE`] === 'true', requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED', credentials: { accessKeyId: need(`${p}_ACCESS_KEY_ID`), secretAccessKey: need(`${p}_SECRET_ACCESS_KEY`) } });
const body = async (res) => Buffer.from(await res.Body.transformToByteArray());

/** The destination: a local folder or an S3-compatible bucket, same four operations. */
function destination() {
  if (env.BACKUP_DEST_DIR) {
    const root = env.BACKUP_DEST_DIR;
    const p = (k) => join(root, ...k.split('/'));
    return {
      // Written beside, then renamed: a run killed mid-write never leaves a truncated file that has() would trust.
      put: async (k, b) => {
        mkdirSync(dirname(p(k)), { recursive: true });
        writeFileSync(`${p(k)}.partial`, b);
        renameSync(`${p(k)}.partial`, p(k));
      },
      get: async (k) => readFileSync(p(k)),
      has: async (k) => existsSync(p(k)),
      list: async (prefix) => (existsSync(p(prefix)) ? readdirSync(p(prefix)).filter((f) => !f.endsWith('.partial')).map((f) => `${prefix}/${f}`) : []),
      del: async (k) => rmSync(p(k), { force: true }),
    };
  }
  const c = s3('BACKUP_S3');
  const Bucket = need('BACKUP_S3_BUCKET');
  return {
    put: (Key, Body) => c.send(new PutObjectCommand({ Bucket, Key, Body })),
    get: async (Key) => body(await c.send(new GetObjectCommand({ Bucket, Key }))),
    has: (Key) => c.send(new HeadObjectCommand({ Bucket, Key })).then(() => true, (e) => (e.$metadata?.httpStatusCode === 404 ? false : Promise.reject(e))),
    list: async (prefix) => {
      const keys = [];
      let ContinuationToken;
      do {
        const r = await c.send(new ListObjectsV2Command({ Bucket, Prefix: `${prefix}/`, ContinuationToken }));
        keys.push(...(r.Contents ?? []).map((o) => o.Key));
        ContinuationToken = r.NextContinuationToken;
      } while (ContinuationToken);
      return keys;
    },
    del: (Key) => c.send(new DeleteObjectCommand({ Bucket, Key })),
  };
}
// One backup copy per source object version: the source ETag is part of the name, so unchanged objects are skipped.
const mediaName = (k, etag) => `media/${createHash('sha256').update(`${k}\n${etag}`).digest('hex')}.enc`;

async function backup() {
  const k = key();
  const dest = destination();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const work = privateDir('vault-backup-');
  const db = new pg.Client({ connectionString: need('DATABASE_URL') });
  await db.connect();
  let manifest;
  try {
    // The fence first, then the snapshot: any purge that saw no fence was purging rows already non-live in it. Deletes
    // only check the fence (never hold it), so the wait is bounded; held until the session ends (also on a crash).
    await db.query(`SET lock_timeout = '30s'`);
    await db.query('SELECT pg_advisory_lock($1)', [BACKUP_MEDIA_FENCE]);
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const [{ snapshot }] = (await db.query('SELECT pg_export_snapshot() AS snapshot')).rows;
    const counts = {};
    for (const { t } of (await db.query(tablesSql)).rows) counts[t] = (await db.query(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0].n;
    const refs = (await db.query(refsSql)).rows;
    const dumpFile = join(work, 'db.dump');
    // Same snapshot as the counts and references above (the transaction stays open until the dump ends).
    await pgTool('pg_dump', ['--format=custom', '--no-owner', '--no-acl', `--snapshot=${snapshot}`, '--file', dumpFile], need('DATABASE_URL'));
    await db.query('COMMIT');
    const dump = readFileSync(dumpFile);
    dropDir(work); // the plaintext dump is no longer needed on disk
    manifest = { createdAt: new Date().toISOString(), coverage: 'full', dump: { name: `db/${stamp}.dump.enc`, sha256: sha256(dump), bytes: dump.length }, counts, objects: [], notCovered: {} };
    await dest.put(manifest.dump.name, encrypt(dump, k));

    const src = s3('MEDIA_BUCKET');
    const Bucket = need('MEDIA_BUCKET_NAME');
    // Digests the destination's manifests vouch for: an object already copied by a complete backup is not copied again.
    const known = new Map();
    for (const m of await dest.list('manifests')) for (const o of JSON.parse(decrypt(await dest.get(m), k)).objects) if (o.sha256) known.set(o.name, o.sha256);
    let copied = 0;
    for (const r of refs) {
      if (r.provider !== 'RAILWAY') {
        manifest.notCovered[r.provider] = (manifest.notCovered[r.provider] ?? 0) + 1;
        continue;
      }
      const Key = objectKey(r.key);
      const head = await src.send(new HeadObjectCommand({ Bucket, Key })).catch((e) => (e.$metadata?.httpStatusCode === 404 ? null : Promise.reject(e)));
      // The fence is held, so the app cannot have deleted it: the snapshot would restore a row without its file.
      if (!head) fail(`a live ${r.table} row in the snapshot references an object missing from the bucket (backup not marked complete)`);
      const name = mediaName(r.key, head.ETag);
      let digest = known.get(name);
      if (!digest || !(await dest.has(name))) {
        // New, or a copy no manifest vouches for (an interrupted run's): copied again. Atomic per object at the
        // destination (S3 PUT; local write-then-rename), so a copy is never partial.
        // shortcut: one object in memory at a time (uploads are capped at 100 MB); stream it if caps grow.
        const bytes = await body(await src.send(new GetObjectCommand({ Bucket, Key })));
        if (bytes.length !== Number(head.ContentLength)) fail(`a ${r.table} object changed while it was copied`);
        await dest.put(name, encrypt(bytes, k));
        digest = sha256(bytes);
        known.set(name, digest);
        copied++;
      }
      manifest.objects.push({ key: r.key, name, bytes: Number(head.ContentLength), sha256: digest });
    }
    await db.query('SELECT pg_advisory_unlock($1)', [BACKUP_MEDIA_FENCE]); // every referenced object is copied
    const missing = Object.values(manifest.notCovered).reduce((a, b) => a + b, 0);
    if (missing) manifest.coverage = 'partial';
    await dest.put(`manifests/${stamp}.json.enc`, encrypt(Buffer.from(JSON.stringify(manifest)), k));
    console.log(`[backup] complete ${stamp}: ${Object.keys(counts).length} tables; dump ${manifest.dump.bytes} bytes; ${manifest.objects.length} bucket objects (${copied} copied)`);
    if (missing) console.log(`[backup] PARTIAL: ${missing} live media rows are not in this backup (not in the bucket): ${JSON.stringify(manifest.notCovered)}`);
  } finally {
    await db.end().catch(() => {}); // also releases the fence
    dropDir(work);
  }
  await prune(dest, k);
  // Step 3: the worker's BackupFreshnessCheck alerts when the newest of these rows is too old, so a run that never
  // starts is caught as well as one that fails. Written last: a run that fails before this point records nothing.
  const rec = new pg.Client({ connectionString: need('DATABASE_URL') });
  await rec.connect();
  try {
    await rec.query(
      `INSERT INTO "AuditLog" (id, "eventType", "actorType", "subjectType", metadata) VALUES (gen_random_uuid(), 'BACKUP_COMPLETED', 'SYSTEM', 'Backup', $1)`,
      [JSON.stringify({ manifest: stamp, coverage: manifest.coverage, objects: manifest.objects.length })],
    );
  } finally {
    await rec.end().catch(() => {});
  }
  if (env.BACKUP_HEARTBEAT_URL) {
    const res = await fetch(env.BACKUP_HEARTBEAT_URL).catch(() => null);
    if (!res?.ok) fail('backup complete, but the heartbeat monitor was not reached'); // the URL itself is not printed
  }
}

/**
 * Retention after a complete backup. Manifests older than BACKUP_KEEP_DAYS go (the newest always stays); then each
 * dump or media copy that a pruned manifest named and no kept manifest needs. Files no manifest ever named (an
 * interrupted or concurrent run) are left alone, except dumps older than the cutoff. Manifests are deleted first, so
 * a crash here leaves only unneeded files, never a manifest without its data.
 */
async function prune(dest, k) {
  const cutoff = Date.now() - Number(env.BACKUP_KEEP_DAYS || 30) * 86_400_000;
  const age = (name) => Date.parse(name.replace(/^.*\/(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d+)Z.*$/, '$1:$2:$3.$4Z'));
  const all = (await dest.list('manifests')).sort();
  const pruned = all.slice(0, -1).filter((m) => age(m) < cutoff);
  const files = async (names) => {
    const out = new Set();
    for (const m of names) {
      const x = JSON.parse(decrypt(await dest.get(m), k)); // unreadable: the run fails before anything is deleted
      out.add(x.dump.name);
      for (const o of x.objects) out.add(o.name);
    }
    return out;
  };
  const needed = await files(all.filter((m) => !pruned.includes(m)));
  const named = await files(pruned);
  for (const m of pruned) await dest.del(m);
  for (const f of named) if (!needed.has(f)) await dest.del(f);
  for (const d of await dest.list('db')) if (!needed.has(d) && age(d) < cutoff) await dest.del(d);
  if (pruned.length) console.log(`[backup] retention: ${pruned.length} manifests pruned, ${all.length - pruned.length} kept`);
}

// The chosen manifest and its dump, digest-checked.
async function loadBackup(dest, k) {
  const latest = env.RESTORE_MANIFEST || ((await dest.list('manifests')).sort().at(-1) ?? fail('no backup manifest at the destination'));
  const manifest = JSON.parse(decrypt(await dest.get(latest), k));
  const dump = decrypt(await dest.get(manifest.dump.name), k);
  if (sha256(dump) !== manifest.dump.sha256) fail('dump digest does not match the manifest');
  return { latest, manifest, dump };
}

async function restoreDrill() {
  const k = key();
  const dest = destination();
  const target = new URL(need('RESTORE_DATABASE_URL'));
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(target.hostname) || !target.pathname.endsWith('_restore_drill')) {
    fail('RESTORE_DATABASE_URL must be a localhost database whose name ends in _restore_drill');
  }
  const mediaDir = need('RESTORE_MEDIA_DIR');
  const { latest, manifest, dump } = await loadBackup(dest, k);

  // A disposable target: recreated from scratch every drill.
  const name = target.pathname.slice(1);
  const admin = new URL(target);
  admin.pathname = '/postgres';
  const a = new pg.Client({ connectionString: admin.toString() });
  await a.connect();
  await a.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await a.query(`CREATE DATABASE "${name}"`);
  await a.end();
  const work = privateDir('vault-restore-');
  const dumpFile = join(work, 'db.dump');
  try {
    writeFileSync(dumpFile, dump, { mode: 0o600 });
    // Constraints (foreign keys included) are re-created after the data, so a restore that completes has every
    // relationship intact.
    await pgTool('pg_restore', ['--no-owner', '--no-acl', '--exit-on-error', '--dbname', name, dumpFile], target.toString());
  } finally {
    dropDir(work);
  }

  rmSync(mediaDir, { recursive: true, force: true });
  mkdirSync(mediaDir, { recursive: true });
  await verifyRestored('restore-drill', target.toString(), latest, manifest, dest, k, dirWriter(mediaDir));
}

// Writes restored objects at their bucket paths, so the folder can be uploaded to a new bucket as is.
const dirWriter = (root) => async (Key, bytes) => {
  const file = join(root, ...Key.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
};

/** Row counts of every table against the manifest, then every live bucket media row's object, checked and written. */
async function verifyRestored(label, targetUrl, latest, manifest, dest, k, writeObject) {
  const db = new pg.Client({ connectionString: targetUrl });
  await db.connect();
  const problems = [];
  const restoredTables = (await db.query(tablesSql)).rows.map((r) => r.t);
  for (const t of restoredTables) if (!(t in manifest.counts)) problems.push(`${t}: restored but not in the backup's table list`);
  for (const [t, n] of Object.entries(manifest.counts)) {
    const got = (await db.query(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0].n;
    if (got !== n) problems.push(`${t}: restored ${got}, backed up ${n}`);
  }
  const refs = (await db.query(refsSql)).rows.filter((r) => r.provider === 'RAILWAY');
  await db.end();
  const byKey = new Map(manifest.objects.map((o) => [o.key, o]));
  let served = 0;
  for (const r of refs) {
    const o = byKey.get(r.key);
    if (!o) {
      problems.push(`a restored ${r.table} row has no backed-up object`);
      continue;
    }
    const bytes = decrypt(await dest.get(o.name), k);
    if (bytes.length !== Number(r.size) || !o.sha256 || sha256(bytes) !== o.sha256) {
      problems.push(`a restored ${r.table} object does not match its row`);
      continue;
    }
    await writeObject(objectKey(r.key), bytes);
    served++;
  }
  const summary = `${Object.keys(manifest.counts).length} tables (all row counts match), ${refs.length} live bucket media rows, ${served} objects restored with matching SHA-256; coverage ${manifest.coverage ?? 'unknown'}, not in this backup ${JSON.stringify(manifest.notCovered)}`;
  if (problems.length) fail(`${summary}\n  ${problems.join('\n  ')}`);
  console.log(`[${label}] OK from ${latest}: ${summary}`);
}

const dbIdentity = (url) => {
  const u = new URL(url);
  return `${u.hostname.replace(/^\[|\]$/g, '')}:${u.port || '5432'}/${decodeURIComponent(u.pathname.slice(1))}`;
};
const bucketIdentity = (endpoint, bucket) => (env[endpoint] && env[bucket] ? `${new URL(env[endpoint]).host}/${env[bucket]}` : null);

/**
 * Disaster recovery into NEW, EMPTY hosted resources. Every check runs before anything is written: the target is
 * typed back, is not the live source or the backup, has no tables, and the media target holds no objects.
 */
async function restore() {
  const k = key();
  const dest = destination();
  const targetUrl = need('RESTORE_TARGET_DATABASE_URL');
  const target = dbIdentity(targetUrl);
  if (need('RESTORE_CONFIRM') !== target) fail(`RESTORE_CONFIRM must be the target typed back as host:port/database (${target})`);
  if (env.DATABASE_URL && dbIdentity(env.DATABASE_URL) === target) fail('the restore target is the live source database (DATABASE_URL)');
  const s3Target = env.RESTORE_TARGET_S3_ENDPOINT ? bucketIdentity('RESTORE_TARGET_S3_ENDPOINT', 'RESTORE_TARGET_S3_BUCKET') : null;
  const dirTarget = env.RESTORE_TARGET_MEDIA_DIR;
  if (!s3Target === !dirTarget) fail('set exactly one media target: RESTORE_TARGET_S3_* or RESTORE_TARGET_MEDIA_DIR');
  if (s3Target && [bucketIdentity('MEDIA_BUCKET_ENDPOINT', 'MEDIA_BUCKET_NAME'), bucketIdentity('BACKUP_S3_ENDPOINT', 'BACKUP_S3_BUCKET')].includes(s3Target)) fail('the media target is the live media bucket or the backup bucket');
  let writeObject;
  if (s3Target) {
    const c = s3('RESTORE_TARGET_S3');
    const Bucket = need('RESTORE_TARGET_S3_BUCKET');
    if ((await c.send(new ListObjectsV2Command({ Bucket, MaxKeys: 1 }))).KeyCount) fail('the media target bucket is not empty');
    // If-None-Match: an object that appeared meanwhile is never overwritten (412 fails the restore).
    writeObject = (Key, Body) => c.send(new PutObjectCommand({ Bucket, Key, Body, IfNoneMatch: '*' }));
  } else {
    if (existsSync(dirTarget) && readdirSync(dirTarget).length) fail('RESTORE_TARGET_MEDIA_DIR is not empty');
    writeObject = dirWriter(dirTarget);
  }
  const db = new pg.Client({ connectionString: targetUrl });
  await db.connect();
  const [{ n }] = (await db.query(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'`)).rows;
  await db.end();
  if (n) fail(`the target database is not empty (${n} tables in public): nothing was changed`);

  const { latest, manifest, dump } = await loadBackup(dest, k);
  const work = privateDir('vault-restore-');
  const dumpFile = join(work, 'db.dump');
  try {
    writeFileSync(dumpFile, dump, { mode: 0o600 });
    await pgTool('pg_restore', ['--no-owner', '--no-acl', '--exit-on-error', '--single-transaction', '--dbname', decodeURIComponent(new URL(targetUrl).pathname.slice(1)), dumpFile], targetUrl);
  } finally {
    dropDir(work);
  }
  await verifyRestored('restore', targetUrl, latest, manifest, dest, k, writeObject);
}

const commands = { backup, 'restore-drill': restoreDrill, restore };
const run = commands[process.argv[2]] ?? (() => fail('usage: vault-backup.mjs backup | restore-drill | restore'));
// GCM refuses a tampered file or a wrong key here too; only the error class and message are shown (no data).
await run().catch((e) => {
  console.error(`[backup] FAILED: ${e.name === 'Error' ? '' : `${e.name}: `}${e.message}`);
  process.exit(1);
});
