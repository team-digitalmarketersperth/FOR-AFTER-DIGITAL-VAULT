import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../prisma/prisma.service.js';
import { AFTER_DEATH_POLICY_VERSION } from './billing-access.js';
import { BillingService } from './billing.service.js';
import { StripeGateway } from './stripe-gateway.js';

const config = (env: Record<string, string> = {}) => ({ get: (k: string) => ({ BILLING_REQUIRE_PLAN: 'false', ...env })[k] }) as unknown as ConfigService;
// Any database use fails the test: the disabled state must not even read.
const noDb = new Proxy({}, { get: () => { throw new Error('database used'); } }) as unknown as PrismaService;

describe('BillingService launch gate', () => {
  it('off by default: everyone keeps access, no trial or checkout can start, webhooks refused', async () => {
    const billing = new BillingService(noDb, new StripeGateway(config()), config());
    expect(billing.policy).toEqual({ enabled: false, enforceFrom: null });
    await expect(billing.hasAccess('u')).resolves.toBe(true);
    await expect(billing.startTrial('u', { type: 'CUSTOMER', userId: 'u' })).rejects.toThrow(NotFoundException);
    await expect(billing.checkout('u', 'COMPLETE', 'monthly', AFTER_DEATH_POLICY_VERSION)).rejects.toThrow(ServiceUnavailableException);
    await expect(billing.portal('u')).rejects.toThrow(ServiceUnavailableException);
    await expect(billing.webhook(Buffer.from('{}'), 't=1,v1=x')).rejects.toThrow(ServiceUnavailableException);
  });

  it('enabling requires an explicit enforcement date (existing accounts are never switched implicitly)', () => {
    expect(() => new BillingService(noDb, new StripeGateway(config()), config({ BILLING_ENABLED: 'true' }))).toThrow(/BILLING_ENFORCE_FROM/);
    expect(() => new BillingService(noDb, new StripeGateway(config()), config({ BILLING_ENABLED: 'true', BILLING_ENFORCE_FROM: 'soon' }))).toThrow();
  });

  it('live keys are refused at start-up until the after-death decision is recorded; test mode and billing off are unaffected', () => {
    const on = { BILLING_ENABLED: 'true', BILLING_ENFORCE_FROM: '2026-11-01T00:00:00Z', STRIPE_WEBHOOK_SECRET: 'whsec_x' };
    const build = (env: Record<string, string>) => new BillingService(noDb, new StripeGateway(config(env)), config(env));
    expect(() => build({ ...on, STRIPE_SECRET_KEY: 'sk_live_x' })).toThrow(/BILLING_AFTER_DEATH_POLICY_APPROVED/);
    expect(() => build({ ...on, STRIPE_SECRET_KEY: 'rk_live_x', BILLING_AFTER_DEATH_POLICY_APPROVED: 'yes' })).toThrow(/§7/);
    const live = { ...on, STRIPE_SECRET_KEY: 'sk_live_x', BILLING_AFTER_DEATH_POLICY_APPROVED: 'true' };
    // Live sales never open to everyone by omission, and a typo or a whole domain is refused.
    for (const list of [undefined, '', ' , ', '@example.test', 'qa', '*,qa@example.test', '*@example.test']) {
      expect(() => build({ ...live, ...(list === undefined ? {} : { BILLING_SALES_ALLOWLIST: list }) })).toThrow(/BILLING_SALES_ALLOWLIST/);
    }
    for (const list of ['qa@example.test', '*']) expect(build({ ...live, BILLING_SALES_ALLOWLIST: list }).policy.enabled).toBe(true);
    expect(build({ ...on, STRIPE_SECRET_KEY: 'sk_test_x' }).policy.enabled).toBe(true);
    expect(build({ STRIPE_SECRET_KEY: 'sk_live_x' }).policy.enabled).toBe(false);
  });

  it('the portal opens with the account default configuration: only the stored customer and the return URL are sent', async () => {
    const gateway = new StripeGateway(config({ STRIPE_SECRET_KEY: 'sk_test_x' }));
    const create = vi.fn(async () => ({ url: 'https://billing.stripe.example/p/x' }));
    Object.assign(gateway, { stripe: { billingPortal: { sessions: { create } } } });
    await gateway.createPortal('cus_x', 'https://app.example.test/settings/plan');
    expect(create.mock.calls).toEqual([[{ customer: 'cus_x', return_url: 'https://app.example.test/settings/plan' }]]);
  });

  it('Checkout and the portal return to the first FRONTEND_URL origin only', async () => {
    const env = { FRONTEND_URL: 'https://app.forafter.com.au/, https://other.example.test', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' };
    const gateway = new StripeGateway(config(env));
    const session = vi.fn(async () => ({ id: 'cs_x', url: 'https://checkout.stripe.example/c/x' }));
    const portal = vi.fn(async () => ({ url: 'https://billing.stripe.example/p/x' }));
    Object.assign(gateway, { createCheckout: session, createPortal: portal });
    const db = {
      checkoutAttempt: { updateMany: async () => ({ count: 1 }) },
      billingAccount: { findUnique: async () => ({ stripeCustomerId: 'cus_x', stripeSubscriptionId: 'sub_x', livemode: false }) },
    } as unknown as PrismaService;
    const billing = new BillingService(db, gateway, config(env));
    await billing['createSession']({ id: 'a', userId: 'u', priceId: 'price_x', expiresAt: new Date() } as never, 'cus_x');
    await billing.portal('u');
    expect(session.mock.calls).toMatchObject([[{ successUrl: 'https://app.forafter.com.au/settings/plan?checkout=success', cancelUrl: 'https://app.forafter.com.au/settings/plan?checkout=cancelled' }]]);
    expect(portal.mock.calls).toEqual([['cus_x', 'https://app.forafter.com.au/settings/plan']]);
  });

  it('test keys are test mode; only a live key is live mode', () => {
    expect(new StripeGateway(config({ STRIPE_SECRET_KEY: 'sk_test_x' })).livemode).toBe(false);
    expect(new StripeGateway(config({ STRIPE_SECRET_KEY: 'sk_live_x' })).livemode).toBe(true);
    expect(new StripeGateway(config({ STRIPE_SECRET_KEY: 'sk_test_x' })).configured).toBe(false); // no webhook secret
  });
});
