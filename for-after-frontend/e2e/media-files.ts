import { createRequire } from 'node:module';
import { test as base, type Response } from '@playwright/test';

export { expect } from '@playwright/test';

// The API under test stores media in an S3-compatible bucket, so every test that uploads leaves synthetic objects
// there. This fixture records the staged key of each upload the current test was issued (the `upload.fields.key` of
// every `.../upload-url` response the browser receives; Chromium does not expose file upload bodies, so the POST
// itself cannot be read) and deletes exactly those objects afterwards: the staged object and the final one the API
// copied it to. It never lists or enumerates the bucket. For uploads made with page.request (no browser event), pass
// the upload target to `bucketFiles.track(target.upload)`.

// Which bucket is explicit: E2E_MEDIA_BUCKET_{ENDPOINT,NAME,REGION,ACCESS_KEY_ID,SECRET_ACCESS_KEY}, the same values
// given to the API under test (a disposable test bucket). Never read from the backend .env: that bucket may be shared
// with a hosted environment, and deletes aimed at the wrong bucket "succeed" without removing anything.

const BACKEND = '../for-after-backend';
// The hosted demo's bucket(s), from the one e2e isolation gate (never duplicated here).
const { DEMO_BUCKETS } = createRequire(`${process.cwd()}/${BACKEND}/scripts/e2e/isolation.cjs`)('./isolation.cjs') as {
  DEMO_BUCKETS: Set<string>;
};
const STAGING = 'staging/';
const BUCKET_VARS = ['ENDPOINT', 'NAME', 'REGION', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY'] as const;

/**
 * The test bucket's settings, or null when not all are set. Read only, never printed.
 *
 * Fail closed: if any bucket variable is missing or resolves to the demo bucket,
 * the fixture aborts before any mutation, preventing accidental writes to shared/demo storage.
 */
function testBucket() {
  const v = Object.fromEntries(BUCKET_VARS.map((k) => [k, process.env[`E2E_MEDIA_BUCKET_${k}`]?.trim() ?? '']));

  // Check that all bucket variables are explicitly set
  if (!BUCKET_VARS.every((k) => v[k])) {
    return null;
  }

  const bucketName = v.NAME;

  // Fail closed: reject if bucket resolves to the known demo bucket
  if (DEMO_BUCKETS.has(bucketName)) {
    console.error(`STORAGE ISOLATION FAILURE: E2E_MEDIA_BUCKET_NAME resolves to demo bucket "${bucketName}". ` +
      'Set E2E_MEDIA_BUCKET_* to an explicitly isolated test bucket, not the shared demo bucket.');
    return null;
  }

  return v as Record<(typeof BUCKET_VARS)[number], string>;
}

const bucketHost = () => {
  try {
    return new URL(testBucket()?.ENDPOINT ?? '').host;
  } catch {
    return '';
  }
};

/** A browser upload to the test bucket: a POST whose host is (or ends with) the bucket endpoint's host. */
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

/**
 * Deletes these keys (staged and final) from the test bucket, then checks each is gone; returns the keys not
 * confirmed deleted. A missing object counts as deleted. Without the test bucket settings nothing is deleted.
 *
 * Fail closed: if testBucket() returns null (missing settings or demo bucket), no deletion occurs.
 */
export async function deleteBucketObjects(stagedKeys: string[]) {
  if (!stagedKeys.length) return [];
  const bucket = testBucket();
  if (!bucket) {
    // Isolation failure: nothing deleted to prevent accidental writes to wrong bucket
    return stagedKeys;
  }
  const { S3Client, DeleteObjectCommand, HeadObjectCommand } = createRequire(`${process.cwd()}/${BACKEND}/package.json`)('@aws-sdk/client-s3');
  const s3 = new S3Client({
    endpoint: bucket.ENDPOINT,
    region: bucket.REGION,
    credentials: { accessKeyId: bucket.ACCESS_KEY_ID, secretAccessKey: bucket.SECRET_ACCESS_KEY },
  });
  const gone = (Key: string) =>
    s3.send(new HeadObjectCommand({ Bucket: bucket.NAME, Key })).then(
      () => false,
      (e: { $metadata?: { httpStatusCode?: number } }) => e.$metadata?.httpStatusCode === 404,
    );
  const failed: string[] = [];
  for (const staged of stagedKeys) {
    const final = staged.startsWith(STAGING) ? staged.slice(STAGING.length) : staged;
    for (const Key of new Set([staged, final])) {
      const deleted = await s3.send(new DeleteObjectCommand({ Bucket: bucket.NAME, Key })).then(() => gone(Key), () => false);
      if (!deleted) failed.push(Key);
    }
  }
  return failed;
}

/**
 * Phase 13B: files the API copies server-side (a message made from a memory) never pass through the browser, so
 * their keys come from the database of the API under test (E2E_DATABASE_URL): exactly these messages' bucket media
 * rows, nothing listed. Test-only.
 */
export async function messageMediaKeys(messageIds: string[]): Promise<string[]> {
  const url = process.env.E2E_DATABASE_URL;
  if (!url) throw new Error('Set E2E_DATABASE_URL (the database of the API under test) to clean up copied message media.');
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
      // Isolation is already enforced by testBucket() above - if bucket is null/missing,
      // deleteBucketObjects returns stagedKeys (failure) without attempting deletion.
      const failed = await deleteBucketObjects([...keys]);
      if (!failed.length) return;
      const why = testBucket() ? 'not confirmed deleted' : 'not deleted: E2E_MEDIA_BUCKET_* not set or resolves to demo bucket';
      const message = `Bucket cleanup: ${failed.length} synthetic object(s) ${why} (${failed.join(', ')})`;
      testInfo.annotations.push({ type: 'bucket-cleanup-failed', description: message });
      if (testInfo.status === testInfo.expectedStatus) throw new Error(message);
      console.error(message);
    },
    { auto: true },
  ],
});
