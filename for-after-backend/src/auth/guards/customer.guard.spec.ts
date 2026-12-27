import { ThrottlerException } from '@nestjs/throttler';
import { CustomerGuard } from './customer.guard.js';

describe('CustomerGuard write limit (Task 25)', () => {
  const hits = new Map<string, number>();
  const guard = new CustomerGuard({
    increment: async (key: string, _ttl: number, limit: number) => {
      const totalHits = (hits.get(key) ?? 0) + 1;
      hits.set(key, totalHits);
      return { totalHits, timeToExpire: 30, isBlocked: totalHits > limit, timeToBlockExpire: 30 };
    },
  });
  const header = vi.fn();
  const call = async (method: string, id = 'u1', role = 'CUSTOMER') =>
    guard.canActivate({
      switchToHttp: () => ({ getRequest: () => ({ method, user: { id, role } }), getResponse: () => ({ header }) }),
    } as never);

  it('allows 300 writes a minute per account, then 429; reading and other accounts are unaffected', async () => {
    for (let i = 0; i < 300; i++) expect(await call('POST')).toBe(true);
    await expect(call('PATCH')).rejects.toBeInstanceOf(ThrottlerException);
    expect(header).toHaveBeenCalledWith('Retry-After', '30');
    expect(await call('GET')).toBe(true);
    expect(await call('POST', 'u2')).toBe(true);
  });

  it('refuses an admin before counting anything', async () => {
    expect(await call('POST', 'a1', 'ADMIN')).toBe(false);
    expect(hits.has('customer-writes:a1')).toBe(false);
  });
});
