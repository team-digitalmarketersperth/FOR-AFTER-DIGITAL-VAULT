import { describe, expect, it } from 'vitest';
import nextConfig from '../../next.config';

// Railway debug Step 2 (BUG-04): HSTS on HTTPS responses only; domain scope not confirmed, so no includeSubDomains/preload.
describe('next.config security headers', () => {
  it('sends HSTS only when the request arrived over HTTPS, without includeSubDomains or preload', async () => {
    const rules = await nextConfig.headers!();
    const hsts = rules.filter((r) => r.headers.some((h) => h.key === 'Strict-Transport-Security'));
    expect(hsts).toHaveLength(1);
    expect(hsts[0].has).toEqual([{ type: 'header', key: 'x-forwarded-proto', value: 'https' }]);
    expect(hsts[0].headers).toEqual([{ key: 'Strict-Transport-Security', value: 'max-age=31536000' }]);
  });

  it('keeps the existing unconditional headers', async () => {
    const all = (await nextConfig.headers!()).find((r) => !r.has);
    expect(all?.headers.map((h) => h.key)).toEqual(['X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy']);
  });
});
