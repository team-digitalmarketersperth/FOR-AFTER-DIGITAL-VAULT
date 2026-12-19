// Step 3 / Task 4: authenticated virtual-user capacity runner. One verified synthetic account and session per
// virtual user (cap.<run>.<n>@example.test, password from CAPACITY_PASSWORD; never printed or passed as an argument).
//
//   node scripts/load/journeys.mjs --target https://<frontend origin> --run <id> \
//     --stages 10:60:5,30:90:10,50:120:15,100:180:20 [--warmup 3:20:2] [--control-port 7341]
//
// Each stage is users:seconds:max-requests-per-second (the cap is for the whole generator, not per user).
// Requests follow the pages the frontend really loads (observed in DevTools), in parallel per page like a browser,
// then 3–8 s think time. ~15% of requests save the user's own draft through the revision fence (baseRevision).
// Every response body is checked: the session's own email, only the user's own ids in lists, the saved text and
// revision read back. Any cross-account or revision mismatch stops the run at once.
// A stage's seconds are the window in which new journeys start; journeys under way then finish through the rate cap,
// so elapsed time (reported, and used for achievedRps) is a few seconds longer. The cap is per stage, for the whole
// generator. Latency is send to body read: the wait for a rate slot is reported apart (pacingMs), never inside it.
// Stops: integrity failure; 5xx > 2% over a rolling minute; p95 > 3 s over a rolling two minutes; 10 network
// errors in a minute; generator pressure (host free memory < 200 MB, runner RSS > 500 MB, or the 10 s check
// running > 2 s late). Between stages it waits for POST /continue (or /abort) on 127.0.0.1:<control-port>, so
// resources can be checked first; GET /status reports progress. Sessions end with POST /auth/logout.
// Sign-in is paced under the 5/min/IP limit before any measurement and prepares each account through the API
// (trial when offered, 1 recipient, 2 drafts, 1 memory: within Trial limits). No email, SMS, payment, AI or media route.
import { createServer } from 'node:http';
import { freemem } from 'node:os';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({
  options: {
    target: { type: 'string' },
    run: { type: 'string' },
    stages: { type: 'string', default: '10:60:5,30:90:10,50:120:15,100:180:20' },
    warmup: { type: 'string', default: '3:20:2' },
    'control-port': { type: 'string', default: '7341' },
    'login-interval-ms': { type: 'string', default: '20000' },
    'think-min-ms': { type: 'string', default: '3000' },
    'think-max-ms': { type: 'string', default: '8000' },
  },
});
const password = process.env.CAPACITY_PASSWORD;
if (!opt.target || !opt.run || !password) throw new Error('--target, --run and CAPACITY_PASSWORD are required');
const base = opt.target.replace(/\/+$/, '');
const ORIGIN = new URL(base).origin;
const api = `${base}/api/v1`;
const parseStage = (s, name) => { const [users, seconds, rate] = s.split(':').map(Number); return { name, users, seconds, rate }; };
const stages = opt.stages.split(',').map((s, i) => parseStage(s, String.fromCharCode(65 + i)));
const warmup = opt.warmup ? parseStage(opt.warmup, 'warm-up') : null;
const maxUsers = Math.max(...stages.map((s) => s.users), warmup?.users ?? 0);
const email = (n) => `cap.${opt.run}.${n}@example.test`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : null);
const round = (n) => (n == null ? null : Math.round(n));

// ---- control: /status, /continue, /abort (loopback only)
let aborted = null, release = null, status = { phase: 'starting' };
createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/abort') { aborted = 'aborted by operator'; release?.(); return res.end('aborting\n'); }
  if (req.method === 'POST' && req.url === '/continue') { release?.(); return res.end('continuing\n'); }
  if (req.url === '/status') return res.end(JSON.stringify(status) + '\n');
  res.statusCode = 404; res.end();
}).listen(Number(opt['control-port']), '127.0.0.1').unref();
process.on('SIGINT', () => { aborted = 'SIGINT'; release?.(); });

// ---- global rate cap (whole generator): each request takes the next free slot; the wait is recorded as pacing.
let rate = 1, nextSlot = 0;
const slot = async () => { const now = Date.now(); const t = Math.max(now, nextSlot); nextSlot = t + 1000 / rate; if (t > now) await sleep(t - now); return t - now; };

// ---- one request: measured from send (after pacing) to body read; classified; body validated by `check`.
let stage = null;
const record = (s) => { if (!stage) return; stage.samples.push(s); };
async function call(vu, cls, method, path, { body, check } = {}) {
  const pacing = await slot();
  if (stage) stage.pacingMs.push(pacing);
  const headers = { cookie: vu.cookie, accept: 'application/json' };
  if (method !== 'GET') Object.assign(headers, { origin: ORIGIN, 'content-type': 'application/json' });
  const t0 = performance.now();
  let res, json = null, kind;
  try {
    res = await fetch(api + path, { method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    const text = await res.text();
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  } catch (e) {
    kind = e?.name === 'TimeoutError' ? 'timeout' : 'network';
  }
  const ms = performance.now() - t0;
  if (!kind) {
    const s = res.status;
    kind = s >= 500 ? '5xx' : s === 429 ? '429' : s === 401 ? '401' : s === 403 ? '403' : s === 409 ? '409' : s >= 400 ? '4xx' : 'ok';
    if (kind === 'ok' && check) {
      const problem = check(json);
      if (problem) { kind = 'invalid'; integrity(`${vu.email.split('@')[0]} ${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')}: ${problem}`); }
    }
    if (kind === '401') integrity(`${vu.email.split('@')[0]} lost its session (401 on ${path.replace(/[0-9a-f-]{36}/g, ':id')})`);
  }
  record({ at: Date.now(), cls, ms, kind, route: `${method} ${path.replace(/[0-9a-f-]{36}/g, ':id').replace(/\?.*/, '')}` });
  vu.requests++;
  return { kind, json };
}
const integrity = (why) => { if (!aborted) aborted = `INTEGRITY: ${why}`; stage?.integrity.push(why); };

// ---- body checks
const ownList = (ids) => (j) => {
  const items = Array.isArray(j) ? j : j?.items ?? j?.data;
  if (!Array.isArray(items)) return 'no list in body';
  const foreign = items.filter((x) => !ids.has(x.id));
  return foreign.length ? `${foreign.length} item(s) not owned by this user` : null;
};
const isObject = (j) => (j && typeof j === 'object' ? null : 'no JSON object');
const meCheck = (vu) => (j) => (j?.email === vu.email || j?.user?.email === vu.email ? null : 'auth/me is another account');
const shared = (vu) => [
  call(vu, 'read', 'GET', '/auth/me', { check: meCheck(vu) }),
  call(vu, 'read', 'GET', '/death-verification/me', { check: isObject }),
  call(vu, 'read', 'GET', '/billing', { check: isObject }),
];

// ---- journeys = pages as the frontend loads them (DevTools, 2026-12-18), parallel within a page
const J = {
  dashboard: (vu) => Promise.all([...shared(vu),
    call(vu, 'read', 'GET', '/users/me/readiness', { check: isObject }),
    call(vu, 'read', 'GET', '/users/me/attention', { check: isObject }),
    call(vu, 'read', 'GET', '/users/me/delivery-timeline', { check: isObject }),
    call(vu, 'read', 'GET', '/users/me/activity?page=1&limit=5', { check: isObject })]),
  messages: (vu) => Promise.all([...shared(vu),
    call(vu, 'read', 'GET', '/messages?page=1&limit=100', { check: ownList(vu.messageIds) }),
    call(vu, 'read', 'GET', '/users/me/delivery-timeline', { check: isObject })]),
  openDraft: (vu) => Promise.all([...shared(vu),
    call(vu, 'read', 'GET', `/messages/${vu.draftId}`, { check: (j) => (j?.id !== vu.draftId ? 'wrong message' : j.revision !== vu.revision ? `revision ${j.revision}, expected ${vu.revision}` : null) }),
    call(vu, 'read', 'GET', `/messages/${vu.draftId}/media`, { check: (j) => (Array.isArray(j) ? null : 'no media list') })]),
  people: (vu) => Promise.all([...shared(vu),
    call(vu, 'read', 'GET', '/recipients?page=1&limit=25', { check: ownList(vu.recipientIds) })]),
  memoryVault: async (vu) => {
    await Promise.all([...shared(vu),
      call(vu, 'read', 'GET', '/memory-vault', { check: ownList(vu.memoryIds) }),
      call(vu, 'read', 'GET', '/memory-vault/tags', { check: (j) => (Array.isArray(j) || Array.isArray(j?.items) ? null : 'no tags list') })]);
    return call(vu, 'read', 'GET', `/memory-vault/${vu.memoryId}`, { check: (j) => (j?.id === vu.memoryId ? null : 'wrong memory') });
  },
  settings: (vu) => Promise.all([...shared(vu),
    call(vu, 'read', 'GET', '/users/me/storage', { check: (j) => (typeof j?.usedBytes === 'number' ? null : 'no usedBytes') }),
    call(vu, 'read', 'GET', '/users/me/communication-preferences', { check: isObject })]),
  // "Save draft" on the open draft, then the page's refetch. One writer per draft, so a 409 is a finding.
  saveDraft: async (vu) => {
    const text = `Capacity ${opt.run} ${vu.n} save ${vu.revision + 1}`;
    const r = await call(vu, 'write', 'PATCH', `/messages/${vu.draftId}`, {
      body: { baseRevision: vu.revision, textContent: text },
      check: (j) => (j?.textContent !== text ? 'saved text not returned' : j?.revision !== vu.revision + 1 ? `revision ${j?.revision}, expected ${vu.revision + 1}` : null),
    });
    if (r.kind === 'ok') { vu.revision++; vu.text = text; }
    else if (r.kind === '409') integrity(`${vu.email.split('@')[0]} save refused 409 with its own current revision`);
    return call(vu, 'read', 'GET', `/messages/${vu.draftId}`, { check: (j) => (j?.revision === vu.revision && j?.textContent === vu.text ? null : 'read-back differs from the last save') });
  },
};
// Weights: 45% page views (5.5 requests on average), 55% saves (1 write + 1 read): ~15% of requests are writes.
const WEIGHTS = [['dashboard', 0.09], ['messages', 0.09], ['openDraft', 0.07], ['people', 0.06], ['memoryVault', 0.07], ['settings', 0.07], ['saveDraft', 0.55]];
const pick = () => { let r = Math.random(); for (const [k, w] of WEIGHTS) if ((r -= w) < 0) return k; return 'dashboard'; };

// ---- sign in (paced) and learn each user's own ids; prepare the one draft and one memory it uses
const vus = [];
async function signIn() {
  for (let n = 0; n < maxUsers && !aborted; n++) {
    if (n) await sleep(Number(opt['login-interval-ms']));
    const res = await fetch(`${api}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN }, body: JSON.stringify({ email: email(n), password }) });
    const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    if (!res.ok || !cookie) throw new Error(`sign-in ${n} failed with ${res.status}; nothing measured`);
    const vu = { n, email: email(n), cookie, requests: 0, journeys: 0, stageJourneys: 0 };
    vus.push(vu); // before preparing: a failed preparation still signs this session out
    const get = async (p) => (await fetch(api + p, { headers: { cookie } })).json();
    // Prepare the account through the normal API (idempotent; Trial limits apply): the trial when billing offers
    // it, 1 recipient (no email or phone), 2 text drafts and 1 memory. Only what is missing is created.
    const post = async (p, body) => {
      const r = await fetch(api + p, { method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
      if (!r.ok) throw new Error(`prepare ${email(n).split('@')[0]} POST ${p} failed with ${r.status}`);
      return r.json();
    };
    const billing = await get('/billing');
    if (billing.enabled && billing.state === 'trial_available') await post('/billing/trial');
    let recipients = (await get('/recipients?page=1&limit=25')).items ?? [];
    if (!recipients.length) recipients = [await post('/recipients', { firstName: 'Synthetic' })];
    let msgs = (await get('/messages?page=1&limit=100')).items ?? [];
    for (let k = msgs.filter((m) => m.status === 'DRAFT').length; k < 2; k++) {
      await post('/messages', { title: `Capacity ${opt.run} draft ${k}`, contentType: 'TEXT', textContent: 'Synthetic capacity-test text.', recipientIds: [recipients[0].id] });
    }
    msgs = (await get('/messages?page=1&limit=100')).items ?? [];
    const draft = msgs.find((m) => m.status === 'DRAFT');
    vu.messageIds = new Set(msgs.map((m) => m.id));
    vu.draftId = draft.id;
    const full = await get(`/messages/${draft.id}`);
    vu.revision = full.revision; vu.text = full.textContent;
    vu.recipientIds = new Set(recipients.map((r) => r.id));
    let memories = (await get('/memory-vault')).items ?? [];
    if (!memories.length) memories = [await post('/memory-vault', { title: `Capacity ${opt.run} memory`, category: 'FAMILY', textContent: 'Synthetic capacity-test memory.' })];
    vu.memoryIds = new Set(memories.map((m) => m.id)); vu.memoryId = memories[0].id;
    status = { phase: 'signing in', signedIn: vus.length, of: maxUsers };
    console.log(`signed in ${vus.length}/${maxUsers}`);
  }
}

// ---- a stage: closed model, each VU loops journey → think time until the stage ends
// Percentiles are of successful responses; every other outcome is counted by kind.
function summarize(st) {
  const by = (cls) => st.samples.filter((s) => s.cls === cls && s.kind === 'ok').map((s) => s.ms).sort((a, b) => a - b);
  const lat = (arr) => ({ n: arr.length, p50: round(pct(arr, 50)), p95: round(pct(arr, 95)), p99: round(pct(arr, 99)), max: round(arr.at(-1)) });
  const kinds = {}; for (const s of st.samples) kinds[s.kind] = (kinds[s.kind] ?? 0) + 1;
  const pacing = st.pacingMs.sort((a, b) => a - b);
  const total = st.samples.length;
  const unexpected = total - (kinds.ok ?? 0) - (kinds['429'] ?? 0);
  const part = st.vus.map((v) => v.stageJourneys);
  return {
    stage: st.name, users: st.users, participating: part.filter((j) => j > 0).length, seconds: round((st.ended - st.started) / 1000), rateCap: st.rate,
    requests: total, achievedRps: +(total / ((st.ended - st.started) / 1000)).toFixed(2), journeys: part.reduce((a, b) => a + b, 0),
    journeysPerUser: { min: Math.min(...part), max: Math.max(...part) },
    writes: st.samples.filter((s) => s.cls === 'write').length, read: lat(by('read')), write: lat(by('write')),
    kinds, unexpectedErrorPct: total ? +((100 * unexpected) / total).toFixed(2) : 0,
    pacingMs: { p50: round(pct(pacing, 50)), p95: round(pct(pacing, 95)), max: round(pacing.at(-1)) },
    stopped: st.stopped, integrity: st.integrity,
  };
}
async function runStage(def) {
  rate = def.rate; nextSlot = 0;
  const st = { ...def, samples: [], pacingMs: [], integrity: [], started: Date.now(), vus: vus.slice(0, def.users), stopped: null };
  if (st.vus.length < def.users) throw new Error(`stage ${def.name} needs ${def.users} sessions, have ${st.vus.length}`);
  st.vus.forEach((v) => (v.stageJourneys = 0));
  stage = st;
  const end = st.started + def.seconds * 1000;
  let tick = Date.now();
  const watch = setInterval(() => {
    const now = Date.now();
    const lagMs = now - tick - 10_000; tick = now;
    const last = (ms) => st.samples.filter((s) => s.at > now - ms);
    const m1 = last(60_000), m2 = last(120_000).filter((s) => s.kind === 'ok').map((s) => s.ms).sort((a, b) => a - b);
    const p95 = pct(m2, 95);
    if (m1.length >= 20 && m1.filter((s) => s.kind === '5xx').length / m1.length > 0.02) st.stopped = '5xx above 2% over a minute';
    else if (m2.length >= 20 && p95 > 3000) st.stopped = 'p95 above 3 s over two minutes';
    else if (m1.filter((s) => s.kind === 'network' || s.kind === 'timeout').length >= 10) st.stopped = 'network errors';
    else if (freemem() < 200e6 || process.memoryUsage().rss > 500e6 || lagMs > 2000) st.stopped = `generator pressure (free ${round(freemem() / 1e6)} MB, rss ${round(process.memoryUsage().rss / 1e6)} MB, lag ${lagMs} ms)`;
    if (aborted) st.stopped ??= aborted;
    status = { phase: `stage ${def.name}`, users: def.users, elapsedS: round((now - st.started) / 1000), requests: st.samples.length, p95LastTwoMin: round(p95), freeMB: round(freemem() / 1e6), rssMB: round(process.memoryUsage().rss / 1e6), lagMs, stopped: st.stopped };
    console.log(JSON.stringify(status));
  }, 10_000);
  const loop = async (vu, i) => {
    await sleep((i / st.vus.length) * Number(opt['think-max-ms'])); // spread the starts
    while (Date.now() < end && !st.stopped && !aborted) {
      await J[pick()](vu);
      vu.stageJourneys++; vu.journeys++;
      const think = Number(opt['think-min-ms']) + Math.random() * (Number(opt['think-max-ms']) - Number(opt['think-min-ms']));
      await sleep(Math.min(think, Math.max(0, end - Date.now())));
    }
  };
  // In-flight journeys finish (bounded by the 15 s request timeout); no new one starts after the end.
  await Promise.all(st.vus.map(loop));
  clearInterval(watch);
  st.ended = Date.now(); stage = null;
  // Saved state per user: the draft reads back as the last save, at the expected revision.
  for (const vu of st.vus) {
    const j = await (await fetch(`${api}/messages/${vu.draftId}`, { headers: { cookie: vu.cookie } })).json();
    if (j.revision !== vu.revision || j.textContent !== vu.text) st.integrity.push(`${vu.email.split('@')[0]} draft state differs after the stage`);
  }
  const s = summarize(st);
  console.log('STAGE ' + JSON.stringify(s));
  return s;
}

const results = [];
try {
  status = { phase: 'signing in' };
  await signIn();
  if (warmup && !aborted) results.push(await runStage(warmup));
  for (const def of stages) {
    if (aborted) break;
    status = { phase: `waiting for /continue before stage ${def.name}`, last: results.at(-1) };
    console.log(status.phase);
    const go = new Promise((r) => (release = r));
    const timeout = setTimeout(() => { aborted ??= 'no /continue within 30 min'; release?.(); }, 30 * 60_000);
    await go; clearTimeout(timeout); release = null;
    if (aborted) break;
    const s = await runStage(def);
    results.push(s);
    if (s.stopped || s.integrity.length) break;
  }
} catch (e) {
  aborted ??= `error: ${e.message}`;
  console.log(`RUN FAILED: ${e.message}`);
} finally {
  // End every task session through the normal sign-out.
  let out = 0;
  for (const vu of vus) {
    const r = await fetch(`${api}/auth/logout`, { method: 'POST', headers: { cookie: vu.cookie, origin: ORIGIN } }).catch(() => null);
    if (r && r.status < 400) out++;
  }
  console.log(`signed out ${out}/${vus.length} sessions`);
  console.log('RESULT ' + JSON.stringify({ aborted, stages: results.map((r) => ({ stage: r.stage, stopped: r.stopped, integrity: r.integrity.length })) }));
  process.exit(aborted || results.some((r) => r.stopped || r.integrity.length) ? 1 : 0);
}
