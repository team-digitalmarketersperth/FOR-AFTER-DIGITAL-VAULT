import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { APPROVED_AMOUNT_CENTS, priceProblem } from '../../../src/billing/stripe-prices.js';
// @ts-expect-error plain script, no types
import * as sandbox from './sandbox-api.mjs';

// The sandbox runner must fail closed. No Stripe call is made here: its reads are faked.
const good = {
  STRIPE_SECRET_KEY: 'sk_test_fictional',
  STRIPE_WEBHOOK_SECRET: 'whsec_fictional',
  STRIPE_PRICE_PREMIUM_MONTHLY: 'price_pm',
  STRIPE_PRICE_PREMIUM_ANNUAL: 'price_pa',
  STRIPE_PRICE_COMPLETE_MONTHLY: 'price_cm',
  STRIPE_PRICE_COMPLETE_ANNUAL: 'price_ca',
};
const file = (over: Record<string, string> = {}) => Object.entries({ ...good, ...over }).map(([k, v]) => `${k}=${v}`).join('\n');

describe('Stripe sandbox runner', () => {
  it('settings: test-mode only, complete, and never echoes a value', () => {
    expect(sandbox.readSettings(file({ DATABASE_URL: 'postgresql://elsewhere' }))).toEqual(good);
    const bad: Record<string, string>[] = [
      { STRIPE_SECRET_KEY: 'sk_live_SECRETVALUE' }, { STRIPE_SECRET_KEY: 'rk_live_SECRETVALUE' }, { STRIPE_SECRET_KEY: '' }, { STRIPE_SECRET_KEY: 'SECRETVALUE' },
      { OTHER: 'sk_live_SECRETVALUE' }, { STRIPE_WEBHOOK_SECRET: '' }, { STRIPE_WEBHOOK_SECRET: 'SECRETVALUE' }, { STRIPE_PRICE_PREMIUM_MONTHLY: '' },
    ];
    for (const over of bad) {
      expect(() => sandbox.readSettings(file(over))).toThrow();
      expect(() => sandbox.readSettings(file(over))).not.toThrow(/SECRETVALUE/);
    }
  });

  it('database: only a localhost throwaway one, through isolated-env', () => {
    const url = (host: string, db: string) => ({ P24_ISOLATED: '1', DATABASE_URL: `postgresql://u:p@${host}:5432/${db}` });
    expect(() => sandbox.checkDatabase(url('localhost', 'for_after_sandbox_test'))).not.toThrow();
    for (const env of [url('localhost', 'for_after'), url('db.example.test', 'for_after_sandbox_test'), { DATABASE_URL: url('localhost', 'x_test').DATABASE_URL }, {}]) {
      expect(() => sandbox.checkDatabase(env)).toThrow(/isolated-env/);
    }
  });

  it('Stripe: the pinned account and the approved amounts, or it refuses', async () => {
    const stripe = (over: { account?: string; price?: object } = {}) => async (path: string) => {
      if (path === '/v1/account') return { id: over.account ?? sandbox.SANDBOX_ACCOUNT };
      const id = path.split('/').pop()!;
      const tier = id[6] === 'p' ? 'PREMIUM' : 'COMPLETE';
      const interval = id[7] === 'm' ? 'monthly' : 'annual';
      return { active: true, livemode: false, type: 'recurring', currency: 'aud', unit_amount: APPROVED_AMOUNT_CENTS[tier][interval],
        recurring: { interval: interval === 'monthly' ? 'month' : 'year', interval_count: 1, usage_type: 'licensed' }, ...over.price };
    };
    await expect(sandbox.checkStripe(good, stripe(), priceProblem)).resolves.toBeUndefined();
    await expect(sandbox.checkStripe(good, stripe({ account: 'acct_other' }), priceProblem)).rejects.toThrow('another Stripe account');
    await expect(sandbox.checkStripe(good, stripe({ price: { livemode: true } }), priceProblem)).rejects.toThrow('wrong_mode');
    await expect(sandbox.checkStripe(good, stripe({ price: { unit_amount: 599 } }), priceProblem)).rejects.toThrow('STRIPE_PRICE_PREMIUM_MONTHLY: wrong_amount');
  });

  it('the API gets a clean environment: nothing else from this shell, email off, one listed buyer', () => {
    const shell = { PATH: 'p', DATABASE_URL: 'd', REDIS_URL: 'r', QUEUE_REDIS_URL: 'q', MS_CLIENT_SECRET: 'x', TWILIO_AUTH_TOKEN: 'x', MEDIA_BUCKET_SECRET_ACCESS_KEY: 'x', STRIPE_SECRET_KEY: 'sk_live_x', STRIPE_API_KEY: 'x' };
    const env = sandbox.apiEnv(good, shell);
    expect(env).toMatchObject({ ...good, EMAIL_PROVIDER: 'disabled', SMS_VERIFY_PROVIDER: 'disabled', SMS_MESSAGING_PROVIDER: 'disabled', BILLING_ENABLED: 'true', BILLING_SALES_ALLOWLIST: 'sandbox.buyer@example.test' });
    expect(Object.values(env).filter((v) => v === 'x' || String(v).includes('sk_live_'))).toEqual([]);
    expect(env.MEDIA_BUCKET_ENDPOINT).toBe('https://storage.invalid');
    expect(sandbox.apiEnv(good, shell, false).BILLING_ENABLED).toBe('false');
  });

  describe('relay', () => {
    const got: { url?: string; signature?: unknown; body: string }[] = [];
    const lines: string[] = [];
    let api: Server;
    let relay: Server;
    const at = (s: Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    beforeAll(async () => {
      api = createServer(async (req, res) => {
        let body = '';
        for await (const c of req) body += c;
        got.push({ url: req.url, signature: req.headers['stripe-signature'], body });
        res.writeHead(body.includes('evt_retry') ? 503 : 200).end('{"received":true}');
      });
      await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
      relay = sandbox.relay(at(api), (l: string) => lines.push(l));
      await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r));
    });
    afterAll(() => {
      relay.close();
      api.close();
    });
    const post = (body: string, path: string = sandbox.WEBHOOK_PATH, headers: Record<string, string> = { 'stripe-signature': 't=1,v1=x' }) =>
      fetch(at(relay) + path, { method: 'POST', body, headers }).then((r) => r.status);

    it('passes signed test-mode events on byte for byte, checkout.session.expired included, with the API’s own answer', async () => {
      const body = '{ "id":"evt_1",  "type":"checkout.session.expired","livemode":false }';
      expect(await post(body)).toBe(200);
      expect(got).toEqual([{ url: sandbox.WEBHOOK_PATH, signature: 't=1,v1=x', body }]);
      expect(lines[0]).toMatch(/checkout\.session\.expired evt_1 127\.0\.0\.1:\d+ -> 200$/);
      expect(await post('{"id":"evt_retry","type":"invoice.paid","livemode":false}')).toBe(503);
    });

    it('refuses live-mode events, other routes, unsigned, malformed and oversized requests; the API never sees them', async () => {
      const before = got.length;
      const event = (o: object) => JSON.stringify({ id: 'evt_2', type: 'invoice.paid', livemode: false, ...o });
      expect(await post(event({ livemode: true }))).toBe(400);
      expect(await post(event({ livemode: undefined }))).toBe(400);
      expect(await post('not json')).toBe(400);
      expect(await post(event({}), '/api/v1/auth/login')).toBe(404);
      expect(await post(event({}), sandbox.WEBHOOK_PATH, {})).toBe(404);
      expect((await fetch(at(relay) + sandbox.WEBHOOK_PATH)).status).toBe(404);
      expect(await post(event({ pad: 'x'.repeat(1_000_001) })).catch(() => 413)).toBe(413);
      expect(got.length).toBe(before);
    });
  });
});
