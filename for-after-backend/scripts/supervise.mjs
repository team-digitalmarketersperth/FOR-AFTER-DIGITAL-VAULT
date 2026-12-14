// Runs the API and the worker in one container (hosting plans that cap the service count) as one unit:
// - SIGTERM/SIGINT go to both, and this waits until both have drained (each handles the signal itself);
// - if either exits on its own, the other is stopped and this exits non-zero, so the platform restarts the
//   container: never an API without its worker, nor a worker orphaned by a dead API;
// - a child still running SUPERVISOR_GRACE_MS after the stop is killed. Keep it below the platform's
//   SIGTERM→SIGKILL window (Railway: RAILWAY_DEPLOYMENT_DRAINING_SECONDS).
//
//   node scripts/supervise.mjs                       api=dist/main.js worker=dist/worker.js
//   node scripts/supervise.mjs name=file name=file   (scripts/supervise.check.mjs)
import { spawn } from 'node:child_process';

const GRACE_MS = Number(process.env.SUPERVISOR_GRACE_MS ?? 25_000);
const args = process.argv.slice(2);
const entries = (args.length ? args : ['api=dist/main.js', 'worker=dist/worker.js']).map((a) => a.split('='));
const log = (msg) => console.log(`[supervisor] ${msg}`);

const children = new Map();
let stopping = false;
let exitCode = 0;

function stopAll(signal) {
  for (const child of children.values()) child.kill(signal);
  setTimeout(() => {
    for (const [name, child] of children) {
      log(`${name} still running ${GRACE_MS} ms after ${signal}: killing it`);
      child.kill('SIGKILL');
    }
  }, GRACE_MS).unref();
}

for (const [name, file] of entries) {
  const child = spawn(process.execPath, [file], { stdio: 'inherit' });
  children.set(name, child);
  log(`started ${name} (pid ${child.pid})`);
  child.on('exit', (code, signal) => {
    children.delete(name);
    if (!stopping) {
      stopping = true;
      exitCode = code || 1; // an unexpected exit is a failure even with code 0
      log(`${name} exited unexpectedly (code ${code}, signal ${signal}); stopping the rest`);
      stopAll('SIGTERM');
    } else {
      log(`${name} stopped (code ${code}, signal ${signal})`);
      if (!exitCode && (code || signal === 'SIGKILL')) exitCode = code || 1;
    }
    if (children.size === 0) {
      log(`exiting with code ${exitCode}`);
      process.exit(exitCode);
    }
  });
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    log(`${signal}: stopping ${[...children.keys()].join(' and ')}`);
    stopAll(signal);
  });
}
