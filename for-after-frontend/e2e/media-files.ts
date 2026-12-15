import fs from 'node:fs';
import { createRequire } from 'node:module';
import { parseEnv } from 'node:util';
import { test as base, type Response } from '@playwright/test';

export { expect } from '@playwright/test';

// The local API stores media in its private Railway bucket (ImageKit and B2 are retired), so every test that uploads
// leaves synthetic objects there. This fixture records the staged key of each upload the current test was issued
// (the `upload.fields.key` of every `.../upload-url` response the browser receives; Chromium does not expose file
// upload bodies, so the POST itself cannot be read) and deletes exactly those objects afterwards: the staged object
// and the final one the API copied it to. It never lists or enumerates the bucket. For uploads made with
// page.request (no browser event), pass the upload target to `bucketFiles.track(target.upload)`.

const BACKEND = '../for-after-backend';
const STAGING = 'staging/';

// Same bucket settings the local API uses; read only, never printed.
function backendEnv(): Record<string, string | undefined> {
  const file = `${BACKEND}/.env`;
  return { ...(fs.existsSync(file) ? parseEnv(fs.readFileSync(file, 'utf8')) : {}), ...process.env };
}

const bucketHost = () => {
  try {
    return new URL(backendEnv().MEDIA_BUCKET_ENDPOINT ?? '').host;
  } catch {
    return '';
  }
};

/** A browser upload to the bucket: a POST whose host is (or ends with) the bucket endpoint's host. */
export function isBucketUpload(url: string, method = 'POST') {
  const host = bucketHost();
  if (method !== 'POST' || !host) return false;
  try {
    const h = new URL(url).host;
    return h === host || h.endsWith(`.${host}`);
  } catch {
    return false;
  }
}

/** The staged key an API `.../upload-url` response issued, if this is one. */
export async function issuedKey(response: Response): Promise<string | null> {
  if (response.request().method() !== 'POST' || !/\/upload-url$/.test(new URL(response.url()).pathname) || !response.ok()) return null;
  const body = (await response.json().catch(() => null)) as { upload?: { fields?: { key?: unknown } } } | null;
  const key = body?.upload?.fields?.key;
  return typeof key === 'string' && key.startsWith(STAGING) ? key : null;
}

/** Deletes these keys (staged and final); returns the keys that could not be deleted. A missing object counts as deleted. */
export async function deleteBucketObjects(stagedKeys: string[]) {
  if (!stagedKeys.length) return [];
  const env = backendEnv();
  const need = ['MEDIA_BUCKET_ENDPOINT', 'MEDIA_BUCKET_NAME', 'MEDIA_BUCKET_REGION', 'MEDIA_BUCKET_ACCESS_KEY_ID', 'MEDIA_BUCKET_SECRET_ACCESS_KEY'];
  if (need.some((k) => !env[k])) return stagedKeys;
  const { S3Client, DeleteObjectCommand } = createRequire(`${process.cwd()}/${BACKEND}/package.json`)('@aws-sdk/client-s3');
  const s3 = new S3Client({
    endpoint: env.MEDIA_BUCKET_ENDPOINT,
    region: env.MEDIA_BUCKET_REGION,
    credentials: { accessKeyId: env.MEDIA_BUCKET_ACCESS_KEY_ID, secretAccessKey: env.MEDIA_BUCKET_SECRET_ACCESS_KEY },
  });
  const failed: string[] = [];
  for (const staged of stagedKeys) {
    const final = staged.startsWith(STAGING) ? staged.slice(STAGING.length) : staged;
    for (const Key of new Set([staged, final])) {
      await s3.send(new DeleteObjectCommand({ Bucket: env.MEDIA_BUCKET_NAME, Key })).catch(() => failed.push(Key));
    }
  }
  return failed;
}

/**
 * Phase 13B: files the API copies server-side (a message made from a memory) never pass through the browser, so
 * their keys come from the local database: exactly these messages' bucket media rows, nothing listed. Test-only.
 */
export async function messageMediaKeys(messageIds: string[]): Promise<string[]> {
  const url = process.env.DATABASE_URL ?? parseEnv(fs.readFileSync(`${BACKEND}/.env`, 'utf8')).DATABASE_URL;
  const { Client } = createRequire(`${process.cwd()}/${BACKEND}/package.json`)('pg');
  const db = new Client({ connectionString: url });
  await db.connect();
  try {
    const { rows } = await db.query(
      `SELECT "storageKey" FROM "MediaAsset" WHERE "messageId" = ANY($1::uuid[]) AND "storageProvider" = 'RAILWAY'`,
      [messageIds],
    );
    return rows.map((r: { storageKey: string }) => STAGING + r.storageKey.replace(/^\/+/, ''));
  } finally {
    await db.end();
  }
}

type Tracker = Set<string> & { track(upload: { fields: Record<string, string> }): void };

export const test = base.extend<{ bucketFiles: Tracker }>({
  bucketFiles: [
    async ({ context }, use, testInfo) => {
      const keys = new Set<string>() as Tracker;
      keys.track = (upload) => void (upload.fields.key && keys.add(upload.fields.key));
      const pending: Promise<void>[] = [];
      const record = (res: Response) => void pending.push(issuedKey(res).then((key) => void (key && keys.add(key))));
      context.on('response', record);
      await use(keys);
      context.off('response', record);
      await Promise.all(pending);

      // Runs after a failed test too. A cleanup failure is reported, and fails an
      // otherwise passing test, without replacing the test's own error.
      const failed = await deleteBucketObjects([...keys]);
      if (!failed.length) return;
      const message = `Bucket cleanup: ${failed.length} synthetic object(s) not deleted (${failed.join(', ')})`;
      testInfo.annotations.push({ type: 'bucket-cleanup-failed', description: message });
      if (testInfo.status === testInfo.expectedStatus) throw new Error(message);
      console.error(message);
    },
    { auto: true },
  ],
});
