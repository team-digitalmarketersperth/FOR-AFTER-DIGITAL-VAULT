import type { RedisService } from './redis.service.js';

type Client = RedisService['client'];

/**
 * Readiness F (Step 1 residual): a fixed-window reservation is given back only to the window it was taken from.
 * The window is identified by its absolute expiry (PEXPIRETIME, Redis 7+), read in the same MULTI as the INCR. If
 * that window has ended and a new one started meanwhile, the refund is skipped instead of taking a count from the
 * new window (an extra guess). Atomic in Redis. Errors propagate: callers treat a failed refund as "not refunded",
 * which is stricter, never looser.
 */
const REFUND = `
if redis.call('PEXPIRETIME', KEYS[1]) ~= tonumber(ARGV[1]) then return 0 end
if ARGV[2] == '' then redis.call('DECR', KEYS[1]) else redis.call('HINCRBY', KEYS[1], ARGV[2], -1) end
return 1`;

/** INCR (or HINCRBY on one field) and its window expiry together; returns the count and that window's identity. */
export async function reserveInWindow(client: Client, key: string, windowSeconds: number, field?: string) {
  const tx = client.multi();
  if (field === undefined) tx.incr(key);
  else tx.hIncrBy(key, field, 1);
  const [count, , windowEndsAt] = (await tx.expire(key, windowSeconds, 'NX').pExpireTime(key).exec()) as unknown as [
    number,
    unknown,
    number,
  ];
  return { count, windowEndsAt };
}

/** Gives one reservation back, only if `windowEndsAt` is still the key's window. True when it was refunded. */
export async function refundInWindow(client: Client, key: string, windowEndsAt: number, field?: string) {
  const done = await client.eval(REFUND, { keys: [key], arguments: [String(windowEndsAt), field ?? ''] });
  return done === 1;
}
