// Database + media backup, and a restore drill into a disposable target (launch blocker: hosting continuity).
//
//   node scripts/ops/vault-backup.mjs backup         dump + media copy + manifest, all encrypted, to the destination
//   node scripts/ops/vault-backup.mjs restore-drill  latest backup -> disposable local DB + media dir, then verify
//
// Consistency: the dump runs on a snapshot exported from a REPEATABLE READ transaction, and the same transaction
// records row counts and every live object reference, so the manifest and the dump describe one database state.
// The backup fails if a referenced RAILWAY object is missing from the bucket. Rows on other providers (IMAGEKIT, B2)
// are counted as not covered, never silently passed.
// Encryption: AES-256-GCM per file (12-byte IV | ciphertext | 16-byte tag) with BACKUP_ENCRYPTION_KEY (32 bytes,
// base64), kept outside the destination. Nothing here prints a secret, a key, or any content.
//
// Source env: DATABASE_URL, MEDIA_BUCKET_{ENDPOINT,NAME,REGION,ACCESS_KEY_ID,SECRET_ACCESS_KEY}.
// Destination: BACKUP_DEST_DIR (a local folder) or BACKUP_S3_{ENDPOINT,BUCKET,REGION,ACCESS_KEY_ID,SECRET_ACCESS_KEY}
// (any S3-compatible private bucket with a key scoped to that bucket). BACKUP_KEEP_DAYS (default 30): older dumps
// and manifests are pruned after a successful backup.
// Restore drill env: RESTORE_DATABASE_URL (localhost, database name must end in _restore_drill) and RESTORE_MEDIA_DIR.
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import pg from 'pg';

const env = process.env;
const need = (k) => env[k] || fail(`${k} is not set`);
function fail(msg) {
  console.error(`[backup] FAILED: ${msg}`);
  process.exit(1);
}

const MEDIA_TABLES = ['MediaAsset', 'MemoryVaultMediaAsset', 'MyStoryMediaAsset', 'MyWishMediaAsset', 'RecipientPhoto', 'DeathVerificationEvidence'];
const COUNT_TABLES = ['User', 'Message', 'Recipient', 'TrustedContact', 'MemoryVaultItem', 'MyStoryResponse', 'MyWishResponse', 'BillingAccount', 'StripeEvent', 'AuditLog', ...MEDIA_TABLES];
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
const s3 = (p) => new S3Client({ endpoint: need(`${p}_ENDPOINT`), region: env[`${p}_REGION`] || 'auto', requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED', credentials: { accessKeyId: need(`${p}_ACCESS_KEY_ID`), secretAccessKey: need(`${p}_SECRET_ACCESS_KEY`) } });
const body = async (res) => Buffer.from(await res.Body.transformToByteArray());

/** The destination: a local folder or an S3-compatible bucket, same four operations. */
function destination() {
  if (env.BACKUP_DEST_DIR) {
    const root = env.BACKUP_DEST_DIR;
    const p = (k) => join(root, ...k.split('/'));
    return {
      put: async (k, b) => (mkdirSync(dirname(p(k)), { recursive: true }), writeFileSync(p(k), b)),
      get: async (k) => readFileSync(p(k)),
      has: async (k) => existsSync(p(k)),
      list: async (prefix) => (existsSync(p(prefix)) ? readdirSync(p(prefix)).map((f) => `${prefix}/${f}`) : []),
      del: async (k) => unlinkSync(p(k)),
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
  const work = mkdtempSync(join(tmpdir(), 'vault-backup-'));
  const db = new pg.Client({ connectionString: need('DATABASE_URL') });
  await db.connect();
  let manifest;
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const [{ snapshot }] = (await db.query('SELECT pg_export_snapshot() AS snapshot')).rows;
    const counts = {};
    for (const t of COUNT_TABLES) counts[t] = (await db.query(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0].n;
    const refs = (await db.query(refsSql)).rows;
    const dumpFile = join(work, 'db.dump');
    // Same snapshot as the counts and references above (the transaction stays open until the dump ends).
    execFileSync('pg_dump', ['--format=custom', '--no-owner', '--no-acl', `--snapshot=${snapshot}`, '--file', dumpFile, need('DATABASE_URL')], { stdio: ['ignore', 'ignore', 'inherit'] });
    await db.query('COMMIT');
    const dump = readFileSync(dumpFile);
    manifest = { createdAt: new Date().toISOString(), dump: { name: `db/${stamp}.dump.enc`, sha256: sha256(dump), bytes: dump.length }, counts, objects: [], notCovered: {} };
    await dest.put(manifest.dump.name, encrypt(dump, k));

    const src = s3('MEDIA_BUCKET');
    const Bucket = need('MEDIA_BUCKET_NAME');
    let copied = 0;
    for (const r of refs) {
      if (r.provider !== 'RAILWAY') {
        manifest.notCovered[r.provider] = (manifest.notCovered[r.provider] ?? 0) + 1;
        continue;
      }
      const head = await src.send(new HeadObjectCommand({ Bucket, Key: r.key })).catch((e) => (e.$metadata?.httpStatusCode === 404 ? null : Promise.reject(e)));
      if (!head) fail(`a live ${r.table} row references an object missing from the bucket (backup not marked complete)`);
      const name = mediaName(r.key, head.ETag);
      let digest;
      if (!(await dest.has(name))) {
        // shortcut: one object in memory at a time (uploads are capped at 100 MB); stream it if caps grow.
        const bytes = await body(await src.send(new GetObjectCommand({ Bucket, Key: r.key })));
        await dest.put(name, encrypt(bytes, k));
        digest = sha256(bytes);
        copied++;
      }
      manifest.objects.push({ key: r.key, name, bytes: Number(head.ContentLength), sha256: digest ?? null });
    }
    // Digests for unchanged objects come from the previous manifest that copied them.
    const prev = (await dest.list('manifests')).sort();
    if (prev.length && manifest.objects.some((o) => !o.sha256)) {
      const known = new Map();
      for (const m of prev) for (const o of JSON.parse(decrypt(await dest.get(m), k)).objects) if (o.sha256) known.set(o.name, o.sha256);
      for (const o of manifest.objects) o.sha256 ??= known.get(o.name) ?? null;
    }
    await dest.put(`manifests/${stamp}.json.enc`, encrypt(Buffer.from(JSON.stringify(manifest)), k));
    console.log(`[backup] complete ${stamp}: dump ${manifest.dump.bytes} bytes; ${manifest.objects.length} live objects (${copied} new); not covered ${JSON.stringify(manifest.notCovered)}`);
  } finally {
    await db.end().catch(() => {});
    rmSync(work, { recursive: true, force: true });
  }
  // Retention, only after a complete backup. Media copies are kept (still referenced by kept manifests).
  const keepMs = Number(env.BACKUP_KEEP_DAYS || 30) * 86_400_000;
  const cutoff = Date.now() - keepMs;
  const age = (name) => Date.parse(name.replace(/^.*\/(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d+)Z.*$/, '$1:$2:$3.$4Z'));
  const manifests = (await dest.list('manifests')).sort();
  for (const m of manifests.slice(0, -1)) if (age(m) < cutoff) await dest.del(m); // the newest is always kept
  for (const d of (await dest.list('db')).sort().slice(0, -1)) if (age(d) < cutoff) await dest.del(d);
}

async function restoreDrill() {
  const k = key();
  const dest = destination();
  const target = new URL(need('RESTORE_DATABASE_URL'));
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(target.hostname) || !target.pathname.endsWith('_restore_drill')) {
    fail('RESTORE_DATABASE_URL must be a localhost database whose name ends in _restore_drill');
  }
  const mediaDir = need('RESTORE_MEDIA_DIR');
  const latest = (await dest.list('manifests')).sort().at(-1) ?? fail('no backup manifest at the destination');
  const manifest = JSON.parse(decrypt(await dest.get(latest), k));
  const dump = decrypt(await dest.get(manifest.dump.name), k);
  if (sha256(dump) !== manifest.dump.sha256) fail('dump digest does not match the manifest');

  // A disposable target: recreated from scratch every drill.
  const name = target.pathname.slice(1);
  const admin = new URL(target);
  admin.pathname = '/postgres';
  const a = new pg.Client({ connectionString: admin.toString() });
  await a.connect();
  await a.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await a.query(`CREATE DATABASE "${name}"`);
  await a.end();
  const work = mkdtempSync(join(tmpdir(), 'vault-restore-'));
  const dumpFile = join(work, 'db.dump');
  writeFileSync(dumpFile, dump);
  execFileSync('pg_restore', ['--no-owner', '--no-acl', '--exit-on-error', '--dbname', target.toString(), dumpFile], { stdio: ['ignore', 'ignore', 'inherit'] });
  rmSync(work, { recursive: true, force: true });

  const db = new pg.Client({ connectionString: target.toString() });
  await db.connect();
  const problems = [];
  for (const [t, n] of Object.entries(manifest.counts)) {
    const got = (await db.query(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0].n;
    if (got !== n) problems.push(`${t}: restored ${got}, backed up ${n}`);
  }
  const refs = (await db.query(refsSql)).rows.filter((r) => r.provider === 'RAILWAY');
  await db.end();
  rmSync(mediaDir, { recursive: true, force: true });
  mkdirSync(mediaDir, { recursive: true });
  const byKey = new Map(manifest.objects.map((o) => [o.key, o]));
  let served = 0;
  for (const r of refs) {
    const o = byKey.get(r.key);
    if (!o) {
      problems.push(`a restored ${r.table} row has no backed-up object`);
      continue;
    }
    const bytes = decrypt(await dest.get(o.name), k);
    if (bytes.length !== Number(r.size) || (o.sha256 && sha256(bytes) !== o.sha256)) problems.push(`a restored ${r.table} object does not match its row`);
    writeFileSync(join(mediaDir, o.name.slice('media/'.length, -'.enc'.length)), bytes);
    served++;
  }
  const summary = `${Object.keys(manifest.counts).length} tables, ${refs.length} live media rows, ${served} objects restored and checked; not covered ${JSON.stringify(manifest.notCovered)}`;
  if (problems.length) fail(`${summary}\n  ${problems.join('\n  ')}`);
  console.log(`[restore-drill] OK from ${latest}: ${summary}`);
}

const commands = { backup, 'restore-drill': restoreDrill };
const run = commands[process.argv[2]] ?? (() => fail('usage: vault-backup.mjs backup | restore-drill'));
// GCM refuses a tampered file or a wrong key here too; only the error class and message are shown (no data).
await run().catch((e) => fail(`${e.name}: ${e.message}`));
