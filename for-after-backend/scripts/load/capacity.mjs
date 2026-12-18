// Step 3: bounded authenticated capacity test. Synthetic accounts only; never the owner's or a customer's data.
//
//   seed     CAPACITY_DATABASE_URL (database name must end in _capacity, or P24_ISOLATED=1 with DATABASE_URL)
//            creates --accounts verified synthetic Customers cap.<run>.<n>@example.test with CAPACITY_PASSWORD
//            (env, never printed or passed as an argument), each with 3 recipients (no email) and 3 draft text messages.
//   run      --target https://api-host  signs in --users of them (paced under the 5/min/IP login limit, never
//            bypassed) and drives the read mix for --duration seconds at most --rate requests/s in total.
//   cleanup  deletes the run's synthetic users (cascade) from the same database.
//
// The dataset (--accounts) is separate from the load (--users, --rate, --duration). No email, SMS, payment or AI
// route is called. Stop conditions: 5xx above 1% or p95 above --p95-ms in any 30 s window, or any network error
// burst (10 in a window): the run stops early and exits 1. 429s are counted on their own, never as server errors.
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';

const require = createRequire(import.meta.url);
const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    run: { type: 'string' },
    accounts: { type: 'string', default: '1000' },
    target: { type: 'string' },
    users: { type: 'string', default: '20' },
    rate: { type: 'string', default: '20' },
    duration: { type: 'string', default: '300' },
    'p95-ms': { type: 'string', default: '1500' },
  },
});
const cmd = positionals[0];
const password = process.env.CAPACITY_PASSWORD;
const email = (run, n) => `cap.${run}.${n}@example.test`;

function database() {
  const url = process.env.CAPACITY_DATABASE_URL ?? (process.env.P24_ISOLATED === '1' ? process.env.DATABASE_URL : undefined);
  if (!url) throw new Error('Set CAPACITY_DATABASE_URL (a *_capacity database) or run through isolated-env.mjs.');
  const name = new URL(url).pathname.slice(1);
  if (!process.env.P24_ISOLATED && !name.endsWith('_capacity')) throw new Error('Refusing: the database name must end in _capacity.');
  const { Client } = require('pg');
  return new Client({ connectionString: url });
}

async function seed() {
  if (!password || password.length < 12) throw new Error('Set CAPACITY_PASSWORD (12+ characters) in the environment.');
  const run = opt.run ?? Date.now().toString(36);
  const total = Number(opt.accounts);
  const hash = await require('argon2').hash(password, { type: require('argon2').argon2id });
  const db = database();
  await db.connect();
  try {
    for (let n = 0; n < total; n += 100) {
      await db.query('BEGIN');
      for (let i = n; i < Math.min(n + 100, total); i++) {
        const id = randomUUID();
        await db.query(
          `INSERT INTO "User" (id, email, "passwordHash", role, "firstName", "emailVerifiedAt", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, 'CUSTOMER', 'Capacity', now(), now(), now())`,
          [id, email(run, i), hash],
        );
        for (let k = 0; k < 3; k++) {
          await db.query(
            `INSERT INTO "Recipient" (id, "ownerUserId", "firstName", "createdAt", "updatedAt") VALUES ($1, $2, $3, now(), now())`,
            [randomUUID(), id, `Synthetic ${k}`],
          );
          await db.query(
            `INSERT INTO "Message" (id, "ownerUserId", title, "textContent", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, now(), now())`,
            [randomUUID(), id, `Synthetic draft ${k}`, 'Synthetic capacity-test text.'],
          );
        }
      }
      await db.query('COMMIT');
    }
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await db.end();
  }
  console.log(`seeded ${total} synthetic accounts, run ${run}`);
}

async function cleanup() {
  if (!opt.run) throw new Error('--run is required');
  const db = database();
  await db.connect();
  try {
    const { rowCount } = await db.query(`DELETE FROM "User" WHERE email LIKE $1`, [`cap.${opt.run}.%@example.test`]);
    console.log(`deleted ${rowCount} synthetic users of run ${opt.run}`);
  } finally {
    await db.end();
  }
}

const MIX = [
  ['/api/v1/auth/me', 3],
  ['/api/v1/messages?page=1&limit=25', 3],
  ['/api/v1/recipients?page=1&limit=25', 2],
  ['/api/v1/memory-vault?page=1&limit=25', 2],
  ['/api/v1/billing', 1],
];
const pick = () => {
  let r = Math.random() * MIX.reduce((s, [, w]) => s + w, 0);
  for (const [path, w] of MIX) if ((r -= w) < 0) return path;
  return MIX[0][0];
};
const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function load() {
  if (!opt.target || !opt.run || !password) throw new Error('--target, --run and CAPACITY_PASSWORD are required');
  const base = opt.target.replace(/\/+$/, '');
  const users = Number(opt.users);
  const rate = Number(opt.rate);
  const p95Limit = Number(opt['p95-ms']);
  const counts = { ok: 0, client: 0, throttled: 0, server: 0, network: 0 };
  // Sign in at 4 per minute: below the 5/min/IP login limit, so a 429 here is a finding, not the test's own doing.
  const cookies = [];
  for (let i = 0; i < users; i++) {
    if (i) await sleep(15_000);
    const res = await fetch(`${base}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: email(opt.run, i), password }),
    });
    if (res.status === 429) counts.throttled++;
    const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    if (res.ok && cookie) cookies.push(cookie);
    console.log(`signed in ${cookies.length}/${users} (status ${res.status})`);
  }
  if (!cookies.length) throw new Error('no session: nothing to load');

  const end = Date.now() + Number(opt.duration) * 1000;
  let window = { lat: [], server: 0, total: 0, network: 0 };
  const all = [];
  let stopped = null;
  const one = async (cookie) => {
    const t = performance.now();
    try {
      const res = await fetch(base + pick(), { headers: { cookie }, signal: AbortSignal.timeout(15_000) });
      await res.arrayBuffer();
      const ms = performance.now() - t;
      all.push(ms);
      window.lat.push(ms);
      window.total++;
      if (res.status === 429) counts.throttled++;
      else if (res.status >= 500) {
        counts.server++;
        window.server++;
      }
      else if (res.status >= 400) counts.client++;
      else counts.ok++;
    } catch {
      counts.network++;
      window.network++;
    }
  };
  const checker = setInterval(() => {
    const lat = window.lat.sort((a, b) => a - b);
    const p95 = pct(lat, 95);
    console.log(`window: ${window.total} req, p95 ${p95.toFixed(0)} ms, 5xx ${window.server}, network ${window.network}`);
    if (window.total && window.server / window.total > 0.01) stopped = '5xx above 1%';
    else if (p95 > p95Limit) stopped = `p95 above ${p95Limit} ms`;
    else if (window.network >= 10) stopped = 'network errors';
    window = { lat: [], server: 0, total: 0, network: 0 };
  }, 30_000);
  // Open model capped at --rate: one request every 1000/rate ms, spread over the signed-in sessions.
  const inflight = new Set();
  for (let i = 0; Date.now() < end && !stopped; i++) {
    const p = one(cookies[i % cookies.length]).finally(() => inflight.delete(p));
    inflight.add(p);
    await sleep(1000 / rate);
  }
  await Promise.all(inflight);
  clearInterval(checker);
  const sorted = all.sort((a, b) => a - b);
  console.log(
    JSON.stringify({ stopped, counts, p50: pct(sorted, 50), p95: pct(sorted, 95), p99: pct(sorted, 99), max: sorted.at(-1) ?? 0 }),
  );
  if (stopped) process.exitCode = 1;
}

if (cmd === 'seed') await seed();
else if (cmd === 'run') await load();
else if (cmd === 'cleanup') await cleanup();
else throw new Error('usage: capacity.mjs seed|run|cleanup [options]');
