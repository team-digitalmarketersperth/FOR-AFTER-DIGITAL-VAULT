import type { PrismaService } from '../src/prisma/prisma.service.js';

// Deterministic interleavings for real-service concurrency tests. pausedPrisma
// returns a PrismaService whose interactive transactions pause just before the
// first `tx.<model>.<method>` call (after the row locks taken before it), and
// reports that transaction's backend pid. blockedOrSettled then waits until
// PostgreSQL shows another backend blocked BY that pid (pg_blocking_pids) or
// the competing call finished without waiting. No sleep decides the order.
export type Barrier = { db: PrismaService; reached: Promise<number>; open: () => void };

const bind = (target: object, key: PropertyKey) => {
  const v = Reflect.get(target, key) as unknown;
  return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
};

export const pausedPrisma = (prisma: PrismaService, model: string, method: string): Barrier => {
  let hit!: (pid: number) => void;
  let open!: () => void;
  const reached = new Promise<number>((r) => (hit = r));
  const gate = new Promise<void>((r) => (open = r));
  let armed = true;
  const wrapTx = (tx: { $queryRaw: PrismaService['$queryRaw'] }) =>
    new Proxy(tx, {
      get: (t, k) =>
        k !== model
          ? bind(t, k)
          : new Proxy(Reflect.get(t, k) as object, {
              get: (m, mk) => {
                const fn = bind(m, mk) as (...a: unknown[]) => unknown;
                if (mk !== method || !armed) return fn;
                return async (...args: unknown[]) => {
                  armed = false;
                  const [{ pid }] = await t.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
                  hit(pid);
                  await gate;
                  return fn(...args);
                };
              },
            }),
    });
  const db = new Proxy(prisma, {
    get: (t, k) =>
      k === '$transaction'
        ? (fn: (tx: object) => unknown, opts?: object) =>
            t.$transaction((tx) => fn(wrapTx(tx)) as Promise<unknown>, opts)
        : bind(t, k),
  });
  return { db, reached, open };
};

export const settle = <T>(p: Promise<T>) =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

/** 'blocked': some backend waits on `pid`; 'settled': `competing` finished without ever waiting. */
export const blockedOrSettled = async (prisma: PrismaService, pid: number, competing: Promise<unknown>) => {
  let done = false;
  void competing.finally(() => (done = true));
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
    if (n > 0) return 'blocked' as const;
    if (done) return 'settled' as const;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('the competing call neither waited on the paused transaction nor finished');
};
