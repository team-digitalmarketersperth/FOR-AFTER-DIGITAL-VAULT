// Stripe SANDBOX billing test: runs the built API (:4001) against the throwaway database and Redis with Stripe test
// credentials, plus a small relay (:4002) for a tunnel. The relay passes on one route only, the Stripe webhook.
// Steps and the browser part: README.md beside this file. Run from for-after-backend, after `npx nest build`:
//   P24_DB_NAME=for_after_sandbox_test node scripts/phase24/isolated-env.mjs setup
//   P24_DB_NAME=for_after_sandbox_test node scripts/phase24/isolated-env.mjs -- node docs/evidence/stripe-sandbox/sandbox-api.mjs [--billing-off]
//
// - Settings come only from for-after-backend/.env.stripe-sandbox.local (git-ignored; filled in by a person). They are
//   never printed or put in a command's arguments. The Stripe CLI and its saved login are not used at all.
// - The API gets a clean environment and an empty working directory: nothing from .env or this shell reaches it (no
//   email, SMS, storage or AI credentials).
// - Refuses: anything but a test-mode key of the pinned sandbox account, prices that differ from the approved amounts,
//   a database that isn't the throwaway one. Live-mode events are refused by the relay and again by the API.
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SANDBOX_ACCOUNT = 'acct_1UQk4nKIvQF9DeZB';
export const WEBHOOK_PATH = '/api/v1/webhooks/stripe'; // StripeWebhookController + global prefix api/v1
const API = 'http://127.0.0.1:4001';
const APP = 'http://localhost:3001';
const BUYER = 'sandbox.buyer@example.test'; // on the sales list
const OTHER = 'sandbox.other@example.test'; // not on it
const PRICES = [
  ['STRIPE_PRICE_PREMIUM_MONTHLY', 'PREMIUM', 'monthly'],
  ['STRIPE_PRICE_PREMIUM_ANNUAL', 'PREMIUM', 'annual'],
  ['STRIPE_PRICE_COMPLETE_MONTHLY', 'COMPLETE', 'monthly'],
  ['STRIPE_PRICE_COMPLETE_ANNUAL', 'COMPLETE', 'annual'],
];

/** The settings file → the few values used. Messages name settings, never values. */
export function readSettings(text) {
  const file = Object.fromEntries(
    text.split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim().replace(/^"|"$/g, '')]),
  );
  if (/(sk|rk|pk)_live_/.test(text)) throw new Error('the settings file holds a live-mode key');
  if (!/^(sk|rk)_test_\w+$/.test(file.STRIPE_SECRET_KEY ?? '')) throw new Error('STRIPE_SECRET_KEY must be a test-mode key');
  if (!/^whsec_\w+$/.test(file.STRIPE_WEBHOOK_SECRET ?? '')) throw new Error('STRIPE_WEBHOOK_SECRET must be the sandbox destination’s signing secret');
  const settings = { STRIPE_SECRET_KEY: file.STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET: file.STRIPE_WEBHOOK_SECRET };
  for (const [name] of PRICES) {
    if (!/^price_\w+$/.test(file[name] ?? '')) throw new Error(`${name} is missing or not a price id`);
    settings[name] = file[name];
  }
  return settings;
}

/** Only a localhost throwaway database, reached through isolated-env.mjs. */
export function checkDatabase(env) {
  const url = env.P24_ISOLATED === '1' && env.DATABASE_URL ? new URL(env.DATABASE_URL) : null;
  if (!url || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || !/_(p24|test)$/.test(url.pathname)) {
    throw new Error('run this through scripts/phase24/isolated-env.mjs');
  }
}

/** `get` reads one Stripe path with the test key; `priceProblem` is the app's own price rule (approved amounts). */
export async function checkStripe(settings, get, priceProblem) {
  if ((await get('/v1/account')).id !== SANDBOX_ACCOUNT) throw new Error('the key belongs to another Stripe account');
  for (const [name, tier, interval] of PRICES) {
    const problem = priceProblem(await get(`/v1/prices/${settings[name]}`), tier, interval, false);
    if (problem) throw new Error(`${name}: ${problem}`);
  }
}

/** The API's whole environment. */
export function apiEnv(settings, env, billing = true) {
  const secret = () => randomBytes(32).toString('hex');
  return {
    ...Object.fromEntries(['PATH', 'SystemRoot', 'TEMP', 'TMP'].filter((k) => env[k]).map((k) => [k, env[k]])),
    NODE_ENV: 'development',
    PORT: '4001',
    DATABASE_URL: env.DATABASE_URL,
    REDIS_URL: env.REDIS_URL,
    QUEUE_REDIS_URL: env.QUEUE_REDIS_URL,
    APP_BASE_URL: APP,
    FRONTEND_URL: APP,
    SESSION_SECRET: secret(),
    RECIPIENT_OTP_PEPPER: secret(),
    TRUSTED_CONTACT_OTP_PEPPER: secret(),
    ADMIN_TOTP_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    EMAIL_PROVIDER: 'disabled',
    SMS_VERIFY_PROVIDER: 'disabled',
    SMS_MESSAGING_PROVIDER: 'disabled',
    // The API won't start without a scanner and storage; .invalid never resolves, so uploads simply fail here.
    CLAMAV_HOST: 'scanner.invalid',
    MEDIA_BUCKET_ENDPOINT: 'https://storage.invalid',
    MEDIA_BUCKET_NAME: 'none',
    MEDIA_BUCKET_REGION: 'auto',
    MEDIA_BUCKET_ACCESS_KEY_ID: 'none',
    MEDIA_BUCKET_SECRET_ACCESS_KEY: 'none',
    BILLING_ENABLED: String(billing),
    BILLING_ENFORCE_FROM: '2026-12-27T00:00:00Z',
    BILLING_SALES_ALLOWLIST: BUYER,
    ...settings,
  };
}

/** Public side of the tunnel: signed, test-mode Stripe events for the webhook route; everything else is refused. */
export const relay = (target, log = console.log) =>
  createServer(async (req, res) => {
    const end = (status, body = '') => res.writeHead(status).end(body);
    try {
      if (req.method !== 'POST' || req.url !== WEBHOOK_PATH || !req.headers['stripe-signature']) return end(404);
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        if ((size += c.length) > 1_000_000) return end(413);
        chunks.push(c);
      }
      const body = Buffer.concat(chunks); // exact bytes: the API verifies the signature over them
      const event = JSON.parse(body.toString('utf8'));
      const shown = [event?.type, event?.id, req.headers.host].map((v) => (/^[\w.:-]{1,120}$/.test(v) ? v : '?')).join(' ');
      if (event?.livemode !== false) {
        log(`[relay] refused, not a test-mode event: ${shown}`);
        return end(400);
      }
      const r = await fetch(target + WEBHOOK_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'stripe-signature': req.headers['stripe-signature'] },
        body,
      });
      log(`[relay] ${new Date().toISOString()} ${shown} -> ${r.status}`);
      end(r.status, await r.text());
    } catch (err) {
      log(`[relay] failed: ${err?.name ?? 'error'}`);
      if (!res.headersSent) end(err instanceof SyntaxError ? 400 : 502); // Stripe retries a 502
    }
  });

/** Two made-up, already verified customers in the throwaway database, with new passwords each start. */
export async function seed(databaseUrl) {
  const [{ default: pg }, { default: argon2 }] = await Promise.all([import('pg'), import('argon2')]);
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  const made = [];
  for (const email of [BUYER, OTHER]) {
    const password = randomBytes(12).toString('base64url');
    await db.query(
      `INSERT INTO "User" (id, email, "passwordHash", "firstName", "lastName", "emailVerifiedAt", "createdAt", "updatedAt")
       SELECT $1, $2, $3, 'Sandbox', 'Test', t, t, t FROM (SELECT now() AT TIME ZONE 'UTC' AS t) x
       ON CONFLICT (email) DO UPDATE SET "passwordHash" = excluded."passwordHash"`,
      [randomUUID(), email, await argon2.hash(password)],
    );
    made.push({ email, password });
  }
  await db.end();
  return made;
}

export const startApi = (env) =>
  spawn(process.execPath, [fileURLToPath(new URL('../../../dist/main.js', import.meta.url))], {
    env,
    cwd: mkdtempSync(join(tmpdir(), 'fa-sandbox-')), // no .env here
    stdio: ['ignore', 'pipe', 'pipe'],
  });

async function main() {
  checkDatabase(process.env);
  const settings = readSettings(readFileSync(new URL('../../../.env.stripe-sandbox.local', import.meta.url), 'utf8'));
  const { priceProblem } = await import('../../../dist/billing/stripe-prices.js');
  const get = async (path) => {
    const r = await fetch(`https://api.stripe.com${path}`, { headers: { Authorization: `Bearer ${settings.STRIPE_SECRET_KEY}` } });
    if (!r.ok) throw new Error(`Stripe answered ${r.status} for ${path.split('/')[2]}`);
    return r.json();
  };
  await checkStripe(settings, get, priceProblem);
  const billing = !process.argv.includes('--billing-off');
  console.log(`[sandbox] ${SANDBOX_ACCOUNT}, test mode, approved prices, billing ${billing ? 'on' : 'off'}`);
  // Throwaway local accounts: these passwords open nothing else.
  for (const a of await seed(process.env.DATABASE_URL)) console.log(`[sandbox] ${a.email}  ${a.password}`);
  const api = startApi(apiEnv(settings, process.env, billing));
  const show = (buf) =>
    String(buf).replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)
      .filter((l) => /API started|ERROR|WARN|billing_/.test(l) && !/whsec_|(sk|rk)_test_/.test(l))
      .forEach((l) => console.log(`[api] ${l}`));
  api.stdout.on('data', show);
  api.stderr.on('data', show);
  const server = relay(API).listen(4002, '127.0.0.1');
  const stop = () => (api.kill(), server.close());
  api.on('exit', (code) => (server.close(), (process.exitCode = code ?? 0)));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main().catch((err) => {
    console.error(`[sandbox] refused: ${err.message}`);
    process.exit(2);
  });
}
