import { describe, expect, it, vi } from 'vitest';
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

  it('production CSP lets the browser reach a direct API origin as well as the same-origin proxy', async () => {
    const connectSrc = async (api: string) => {
      vi.resetModules();
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('NEXT_PUBLIC_API_BASE_URL', api);
      vi.stubEnv('CSP_MEDIA_ORIGINS', 'https://bucket.example.test');
      const config = (await import('../../next.config')).default;
      const csp = (await config.headers!())
        .flatMap((r) => r.headers)
        .find((h) => h.key === 'Content-Security-Policy')!.value;
      vi.unstubAllEnvs();
      return csp.split('; ').find((d) => d.startsWith('connect-src'));
    };
    expect(await connectSrc('https://api.example.test/api/v1')).toBe(
      "connect-src 'self' https://api.example.test https://bucket.example.test",
    );
    expect(await connectSrc('/api/v1')).toBe("connect-src 'self' https://bucket.example.test");
  });

  it('keeps the existing unconditional headers', async () => {
    const all = (await nextConfig.headers!()).find((r) => !r.has);
    expect(all?.headers.map((h) => h.key)).toEqual(['X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy']);
  });
});
