// Starts the API under browser e2e test from the same E2E_* identities the Playwright fixtures check, so the API, the
// database, Redis and the bucket the tests clean up are one stack by construction. Refuses (before starting
// anything) unless scripts/e2e/isolation.cjs accepts the target and the test Redis carries its marker.
//
//   node scripts/e2e/isolated-api.mjs <path/to/main.js>
//
// Never the development or demo services: every bucket, database and Redis setting is replaced (none is left to the
// backend .env), email and SMS are console-only, AI is off. Billing follows BILLING_ENABLED from the caller (unset: as
// the .env): general media runs may set it false, which makes them billing-off evidence only.
// Build outside dist/ (npm run build wipes it and stops a running watch API), e.g.
//   npx nest build -p <tsconfig extending tsconfig.build.json with outDir build-e2e/dist>
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const { requireIsolation, redisMarked } = createRequire(import.meta.url)('./isolation.cjs');

const main = process.argv[2];
if (!main) {
  console.error('[e2e-api] usage: node scripts/e2e/isolated-api.mjs <path/to/main.js>');
  process.exit(2);
}
let target;
try {
  target = requireIsolation();
  if (!(await redisMarked(target.redisUrl))) throw new Error('E2E_REDIS_URL has no dedicated-test marker (run scripts/phase24/isolated-env.mjs setup)');
} catch (err) {
  console.error(`[e2e-api] ${err.message}`);
  process.exit(2);
}

const app = process.env.E2E_BASE_URL?.trim() || 'http://localhost:3000';
const child = spawn(process.execPath, ['--enable-source-maps', main], {
  stdio: 'inherit',
  env: {
    ...process.env,
    PORT: new URL(target.api).port,
    DATABASE_URL: target.databaseUrl,
    REDIS_URL: target.redisUrl,
    QUEUE_REDIS_URL: target.redisUrl,
    MEDIA_STORAGE_PROVIDER: 'RAILWAY',
    ...Object.fromEntries(Object.entries(target.bucket).map(([k, v]) => [`MEDIA_BUCKET_${k}`, v])),
    EMAIL_PROVIDER: 'console',
    SMS_VERIFY_PROVIDER: 'console',
    SMS_MESSAGING_PROVIDER: 'console',
    GROQ_API_KEY: '',
    OPS_ALERT_RECONCILE_INTERVAL_SECONDS: '0',
    FRONTEND_URL: app,
    APP_BASE_URL: app,
    THROTTLE_KEY_PREFIX: 'for_after:e2e:',
  },
});
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
