// The gate for browser e2e targets: scripts/e2e/isolated-api.mjs runs it in full before starting the API; the
// Playwright media fixture (for-after-frontend/e2e/media-files.ts) uses only DEMO_BUCKETS. Every identity must be
// given explicitly as E2E_* and be a disposable local test stack: nothing falls back to the backend .env, which is
// read here only to refuse its development database, Redis, API port and bucket (the bucket is the hosted demo's).
// Problems name variables only, never values.
const fs = require('node:fs');
const path = require('node:path');
const { parseEnv } = require('node:util');

// The hosted demo's Railway bucket "for-after-media" (S3 name). Refused even where no backend .env exists (CI).
const DEMO_BUCKETS = new Set(['for-after-media-lrwhbyncr']);
const LOCAL = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const BUCKET_VARS = ['ENDPOINT', 'NAME', 'REGION', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY'];
const REDIS_MARKER = 'for_after:p24:dedicated-test-redis'; // written by scripts/phase24/isolated-env.mjs setup

function devEnv(file = path.join(__dirname, '../../.env')) {
  try {
    return parseEnv(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

const url = (value) => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};
const port = (u, fallback) => u.port || fallback;

/** Problems with the E2E target in `env` (empty: isolated). `dev` is the backend .env, used only to refuse. */
function isolationProblems(env = process.env, dev = devEnv()) {
  const problems = [];
  const need = (name) => {
    const v = env[name]?.trim();
    if (!v) problems.push(`${name} is not set`);
    return v || null;
  };

  const api = need('NEXT_PUBLIC_API_BASE_URL');
  if (api) {
    const u = url(api);
    if (!u || !LOCAL.has(u.hostname)) problems.push('NEXT_PUBLIC_API_BASE_URL must be a local URL');
    else if (port(u, '80') === (dev.PORT || '4000')) problems.push('NEXT_PUBLIC_API_BASE_URL is the development API port');
  }

  const db = need('E2E_DATABASE_URL');
  if (db) {
    const u = url(db);
    const name = u?.pathname.slice(1);
    const devDb = url(dev.DATABASE_URL ?? '');
    if (!u || !LOCAL.has(u.hostname)) problems.push('E2E_DATABASE_URL must be a local database');
    else if (!/_(test|p24|e2e)$/.test(name)) problems.push('E2E_DATABASE_URL database name must end in _test, _p24 or _e2e');
    else if (devDb && devDb.pathname === u.pathname && port(devDb, '5432') === port(u, '5432'))
      problems.push('E2E_DATABASE_URL is the development database');
  }

  const redis = need('E2E_REDIS_URL');
  if (redis) {
    const u = url(redis);
    const devRedis = url(dev.REDIS_URL ?? '');
    if (!u || !LOCAL.has(u.hostname)) problems.push('E2E_REDIS_URL must be a local Redis');
    else if (port(u, '6379') === '6379' || (devRedis && port(devRedis, '6379') === port(u, '6379')))
      problems.push('E2E_REDIS_URL is the development Redis port');
  }

  const bucket = Object.fromEntries(BUCKET_VARS.map((k) => [k, need(`E2E_MEDIA_BUCKET_${k}`)]));
  if (bucket.ENDPOINT) {
    const u = url(bucket.ENDPOINT);
    const devEndpoint = url(dev.MEDIA_BUCKET_ENDPOINT ?? '');
    if (!u || !LOCAL.has(u.hostname)) problems.push('E2E_MEDIA_BUCKET_ENDPOINT must be a local S3 emulator');
    else if (devEndpoint && devEndpoint.origin === u.origin) problems.push('E2E_MEDIA_BUCKET_ENDPOINT is the development bucket endpoint');
  }
  if (bucket.NAME && (DEMO_BUCKETS.has(bucket.NAME) || bucket.NAME === dev.MEDIA_BUCKET_NAME))
    problems.push('E2E_MEDIA_BUCKET_NAME is the demo/development bucket');
  // Credential isolation, not only endpoint: the development (demo) key must never be the test key.
  if (bucket.ACCESS_KEY_ID && dev.MEDIA_BUCKET_ACCESS_KEY_ID && bucket.ACCESS_KEY_ID === dev.MEDIA_BUCKET_ACCESS_KEY_ID)
    problems.push('E2E_MEDIA_BUCKET_ACCESS_KEY_ID is the development bucket key');

  return problems;
}

/** Throws (before any write) unless the E2E target is isolated; returns the test bucket settings. */
function requireIsolation(env = process.env, dev = devEnv()) {
  const problems = isolationProblems(env, dev);
  if (problems.length) {
    throw new Error(`E2E isolation refused, nothing was written:\n- ${problems.join('\n- ')}`);
  }
  return {
    api: env.NEXT_PUBLIC_API_BASE_URL.trim(),
    databaseUrl: env.E2E_DATABASE_URL.trim(),
    redisUrl: env.E2E_REDIS_URL.trim(),
    bucket: Object.fromEntries(BUCKET_VARS.map((k) => [k, env[`E2E_MEDIA_BUCKET_${k}`].trim()])),
  };
}

/** The test Redis carries the dedicated-test marker (an empty or shared Redis never does). */
async function redisMarked(redisUrl) {
  const { createClient } = require(path.join(__dirname, '../../node_modules/redis'));
  const c = createClient({ url: redisUrl });
  await c.connect();
  try {
    return (await c.get(REDIS_MARKER)) === '1';
  } finally {
    await c.quit();
  }
}

module.exports = { isolationProblems, requireIsolation, redisMarked, DEMO_BUCKETS };
