// Real-subprocess rehearsal of scripts/supervise.mjs with stand-in children. POSIX signals: run it on Linux
// (Windows cannot deliver SIGTERM to a handler), e.g.
//   docker run --rm -v "$PWD/scripts:/s:ro" node:22-alpine node /s/supervise.check.mjs
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'supervise-'));
const supervisor = fileURLToPath(new URL('./supervise.mjs', import.meta.url)); // .pathname breaks on Windows (/D:/...)
// A child that logs its pid, drains for DRAIN ms on SIGTERM (or ignores it), or exits on its own after CRASH ms.
const child = (name, { drain = 100, crash, ignore = false } = {}) => {
  const file = join(dir, `${name}.mjs`);
  writeFileSync(
    file,
    `console.log('${name} up ' + process.pid);
     setInterval(() => {}, 1000);
     process.on('SIGTERM', () => { console.log('${name} got SIGTERM');
       ${ignore ? '' : `setTimeout(() => { console.log('${name} drained'); process.exit(0); }, ${drain});`} });
     ${crash ? `setTimeout(() => process.exit(3), ${crash});` : ''}`,
  );
  return `${name}=${file}`;
};
const run = (children, { signalAfter, grace = 2000 } = {}) =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, [supervisor, ...children], { env: { ...process.env, SUPERVISOR_GRACE_MS: String(grace) } });
    let out = '';
    const t0 = Date.now();
    let signalled = false;
    // Counted from when every child is up (has its SIGTERM handler): a slow start must not race the signal.
    const onData = (d) => {
      out += d;
      if (signalAfter && !signalled && (out.match(/ up \d+/g) ?? []).length === children.length) {
        signalled = true;
        setTimeout(() => p.kill('SIGTERM'), signalAfter);
      }
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('exit', (code) => resolve({ code, out, ms: Date.now() - t0 }));
  });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pids = (out) => [...out.matchAll(/ up (\d+)/g)].map((m) => Number(m[1]));

// 1. SIGTERM reaches both; both drain; clean exit after the slower drain, well inside the grace period.
let r = await run([child('api', { drain: 600 }), child('worker', { drain: 900 })], { signalAfter: 500 });
assert.equal(r.code, 0, r.out);
for (const s of ['api got SIGTERM', 'worker got SIGTERM', 'api drained', 'worker drained']) assert.match(r.out, new RegExp(s));
assert.ok(r.ms < 500 + 900 + 1000, `took ${r.ms} ms`);

// 2. The worker dies on its own: the API is stopped (no API without a worker) and the exit code is the failure's.
r = await run([child('api', { drain: 200 }), child('worker', { crash: 400 })]);
assert.equal(r.code, 3, r.out);
assert.match(r.out, /worker exited unexpectedly/);
assert.match(r.out, /api got SIGTERM/);

// 3. The API dies on its own: the worker is stopped, not orphaned.
r = await run([child('api', { crash: 400 }), child('worker', { drain: 200 })]);
assert.equal(r.code, 3, r.out);
assert.match(r.out, /worker drained/);
for (const pid of pids(r.out)) assert.ok(!alive(pid), `pid ${pid} left running`);

// 4. A child that ignores SIGTERM is killed after the grace period, and that is a failure.
r = await run([child('api', { drain: 100 }), child('worker', { ignore: true })], { signalAfter: 300, grace: 700 });
assert.equal(r.code, 1, r.out);
assert.match(r.out, /worker still running 700 ms after SIGTERM: killing it/);
for (const pid of pids(r.out)) assert.ok(!alive(pid), `pid ${pid} left running`);

// 5. A startup failure (missing entry file) is visible and fails the container.
r = await run([child('api'), `worker=${join(dir, 'missing.mjs')}`]);
assert.equal(r.code, 1, r.out);
assert.match(r.out, /worker exited unexpectedly \(code 1/);

console.log('supervise.check: 5 scenarios passed');
