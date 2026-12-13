import type { ConfigService } from '@nestjs/config';
import { transportSettings } from './transport.js';

const settings = (env: Record<string, string>) =>
  transportSettings({ get: (k: string) => env[k] } as unknown as ConfigService);

describe('transportSettings (SUS-01/02)', () => {
  it.each([
    ['local development over HTTP: nothing set', { NODE_ENV: 'development', FRONTEND_URL: 'http://localhost:3000' }, false, 0],
    ['https on localhost is still local', { FRONTEND_URL: 'https://localhost:3000' }, false, 0],
    ['local behind a test proxy, explicitly', { FRONTEND_URL: 'http://localhost:3000', TRUST_PROXY_HOPS: '1', COOKIE_SECURE: 'true' }, true, 1],
    ['production behind one edge', { NODE_ENV: 'production', FRONTEND_URL: 'https://app.forafter.com.au', TRUST_PROXY_HOPS: '1' }, true, 1],
    ['an explicitly secured staging deployment, two hops', { NODE_ENV: 'staging', FRONTEND_URL: 'https://demo.example.com', TRUST_PROXY_HOPS: '2', COOKIE_SECURE: 'true' }, true, 2],
  ])('%s', (_, env, secure, hops) => {
    expect(settings(env)).toEqual({ secureCookies: secure, trustProxyHops: hops, warning: null });
  });

  it('an https FRONTEND_URL outside production is not enforced (plain-HTTP tests use one) but warns', () => {
    const r = settings({ NODE_ENV: 'development', FRONTEND_URL: 'http://localhost:3000,https://app.example.test' });
    expect([r.secureCookies, r.trustProxyHops]).toEqual([false, 0]);
    expect(r.warning).toMatch(/set NODE_ENV=production and TRUST_PROXY_HOPS/);
  });

  it.each([
    ['production without a hop count', { NODE_ENV: 'production' }, /TRUST_PROXY_HOPS is required here \(NODE_ENV=production\)/],
    ['production with an https frontend and no hop count', { NODE_ENV: 'production', FRONTEND_URL: 'https://app.forafter.com.au' }, /TRUST_PROXY_HOPS is required here/],
    ['insecure cookies in public', { NODE_ENV: 'production', TRUST_PROXY_HOPS: '1', COOKIE_SECURE: 'false' }, /COOKIE_SECURE=false is not allowed/],
    ['Secure cookies with no trusted proxy (cookie never set)', { COOKIE_SECURE: 'true' }, /Secure cookies need TRUST_PROXY_HOPS of at least 1/],
    ['public with zero hops', { NODE_ENV: 'production', TRUST_PROXY_HOPS: '0' }, /Secure cookies need TRUST_PROXY_HOPS of at least 1/],
    ['a hop count that is not a small whole number', { TRUST_PROXY_HOPS: 'true' }, /TRUST_PROXY_HOPS must be a whole number/],
    ['a cookie flag that is not true/false', { COOKIE_SECURE: 'yes' }, /COOKIE_SECURE must be true or false/],
  ])('refuses %s with an actionable error', (_, env, message) => {
    expect(() => settings(env)).toThrow(message);
  });
});
