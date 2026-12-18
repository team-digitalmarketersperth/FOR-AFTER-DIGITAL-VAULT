// Self-check for scripts/e2e/isolation.cjs: node scripts/e2e/isolation.check.mjs (no services, no .env read).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { isolationProblems, requireIsolation } = createRequire(import.meta.url)('./isolation.cjs');

const dev = {
  PORT: '4000',
  DATABASE_URL: 'postgresql://u:p@localhost:5432/for_after',
  REDIS_URL: 'redis://localhost:6379',
  MEDIA_BUCKET_ENDPOINT: 'https://t3.storageapi.dev',
  MEDIA_BUCKET_NAME: 'for-after-media-lrwhbyncr',
  MEDIA_BUCKET_ACCESS_KEY_ID: 'dev-key',
};
const good = {
  NEXT_PUBLIC_API_BASE_URL: 'http://localhost:4001/api/v1',
  E2E_DATABASE_URL: 'postgresql://u:p@localhost:5432/for_after_p24',
  E2E_REDIS_URL: 'redis://127.0.0.1:6390',
  E2E_MEDIA_BUCKET_ENDPOINT: 'http://127.0.0.1:9020',
  E2E_MEDIA_BUCKET_NAME: 'for-after-e2e',
  E2E_MEDIA_BUCKET_REGION: 'us-east-1',
  E2E_MEDIA_BUCKET_ACCESS_KEY_ID: 'e2e-key',
  E2E_MEDIA_BUCKET_SECRET_ACCESS_KEY: 'e2e-secret',
};
const refused = (over, pattern, d = dev) => {
  const problems = isolationProblems({ ...good, ...over }, d);
  assert.ok(problems.some((p) => pattern.test(p)), `expected ${pattern} in ${JSON.stringify(problems)}`);
  assert.throws(() => requireIsolation({ ...good, ...over }, d), /nothing was written/);
};

assert.deepEqual(isolationProblems(good, dev), []);
assert.equal(requireIsolation(good, dev).bucket.NAME, 'for-after-e2e');
// Missing settings: every one is named, nothing falls back to .env.
assert.equal(isolationProblems({}, dev).length, Object.keys(good).length);
for (const k of Object.keys(good)) refused({ [k]: '' }, new RegExp(`${k} is not set`));
// Demo bucket: refused by name even with no backend .env (CI), and by endpoint/key against the dev .env.
refused({ E2E_MEDIA_BUCKET_NAME: 'for-after-media-lrwhbyncr' }, /demo\/development bucket/, {});
refused({ E2E_MEDIA_BUCKET_ENDPOINT: 'https://t3.storageapi.dev' }, /local S3 emulator/);
refused({ E2E_MEDIA_BUCKET_ACCESS_KEY_ID: 'dev-key' }, /development bucket key/);
// Owner/development database, Redis and API.
refused({ E2E_DATABASE_URL: 'postgresql://u:p@localhost:5432/for_after' }, /_test, _p24 or _e2e/);
refused({ E2E_DATABASE_URL: 'postgresql://u:p@db.example.com:5432/x_test' }, /local database/);
refused({ E2E_DATABASE_URL: dev.DATABASE_URL.replace('for_after', 'for_after_test') }, /development database/, {
  ...dev,
  DATABASE_URL: dev.DATABASE_URL.replace('for_after', 'for_after_test'),
});
refused({ E2E_REDIS_URL: 'redis://localhost:6379' }, /development Redis/);
refused({ NEXT_PUBLIC_API_BASE_URL: 'http://localhost:4000/api/v1' }, /development API port/);
refused({ NEXT_PUBLIC_API_BASE_URL: 'https://frontend-demo.up.railway.app/api/v1' }, /local URL/);
// Problems never echo values.
assert.ok(!JSON.stringify(isolationProblems({ ...good, E2E_MEDIA_BUCKET_ACCESS_KEY_ID: 'dev-key' }, dev)).includes('dev-key'));
console.log('isolation.check: ok');
