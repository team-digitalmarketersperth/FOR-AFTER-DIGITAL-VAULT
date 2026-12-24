import type { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { of } from 'rxjs';
import type { PrismaService } from '../prisma/prisma.service.js';
import { RecipientsController } from '../recipients/recipients.controller.js';
import { StorageQuota } from '../media/storage-quota.service.js';
import { accessState, billingAccessPolicy, billingPolicy, entitledPaidTier, entitlements, planTier } from './billing-access.js';
import { BillingAccessInterceptor } from './billing-access.interceptor.js';
import { BillingService } from './billing.service.js';
import { StripeGateway } from './stripe-gateway.js';

const NOW = new Date('2026-12-24T00:00:00Z');
const FUTURE = new Date('2027-01-24T00:00:00Z');
const env = { BILLING_ENABLED: 'false' }; // BILLING_REQUIRE_PLAN unset: the default must already restrict
const get = (key: string) => (env as Record<string, string>)[key];
const config = { get } as unknown as ConfigService;
const input = { userCreatedAt: new Date('2025-01-01'), trial: null, account: null };

describe('Require a plan independently of selling one', () => {
  it('keeps sales disabled but removes free access for both old and new unpaid accounts', () => {
    expect(billingPolicy(get)).toEqual({ enabled: false, enforceFrom: null });
    for (const userCreatedAt of [new Date('2025-01-01'), NOW]) {
      const a = accessState({ ...input, userCreatedAt }, billingAccessPolicy(get), NOW);
      expect(a).toMatchObject({ enforced: true, hasAccess: false, state: 'trial_available' });
      expect(planTier(a, billingAccessPolicy(get), null)).toMatchObject({ tier: null, exemption: null });
    }
  });

  it('fails closed: only an explicit "false" restores the exemptions', () => {
    const access = (value?: string) => accessState(input, billingAccessPolicy((k) => ({ BILLING_REQUIRE_PLAN: value })[k as 'BILLING_REQUIRE_PLAN']), NOW).hasAccess;
    expect([undefined, '', 'true', 'FALSE', '0', 'no'].map(access)).toEqual([false, false, false, false, false, false]);
    expect(access('false')).toBe(true);
  });

  it('does not start a trial automatically and preserves a still-active trial', () => {
    const policy = billingAccessPolicy(get);
    expect(accessState(input, policy, NOW).hasAccess).toBe(false);
    const trial = { startedAt: NOW, endsAt: FUTURE };
    const a = accessState({ ...input, trial }, policy, NOW);
    expect(a).toMatchObject({ state: 'trial_active', hasAccess: true });
    expect(entitlements(a, 5_000_000_000).storageBytes).toBe(100_000_000);
  });

  it('preserves Premium, Complete and scheduled-cancellation access until coverage ends, without inventing a tier', () => {
    const policy = billingAccessPolicy(get);
    for (const tier of ['PREMIUM', 'COMPLETE'] as const) {
      const account = { plan: 'monthly', tier, priceUnresolved: false, subscriptionStatus: 'active', cancelAtPeriodEnd: true, currentPeriodEnd: FUTURE };
      const a = accessState({ ...input, account }, policy, NOW);
      expect(a).toMatchObject({ state: 'cancellation_scheduled', hasAccess: true });
      expect(planTier(a, policy, account).tier).toBe(tier);
      expect(entitlements({ ...a, paidTier: entitledPaidTier(a, tier) }, 99).storageBytes).toBe(tier === 'PREMIUM' ? 2_000_000_000 : 5_000_000_000);
      expect(accessState({ ...input, account }, policy, FUTURE).hasAccess).toBe(false);
    }
  });

  it('returns read-only status and blocks the real content interceptor, while purchases and new trials remain disabled', async () => {
    const user = { ...input, id: 'synthetic-customer', createdAt: input.userCreatedAt, billingAccount: null, afterDeathCancellation: null };
    const prisma = {
      user: { findUniqueOrThrow: vi.fn(async () => user) },
      $queryRaw: vi.fn(async () => [{ n: 0 }]),
      memoryVaultItem: { count: vi.fn(async () => 0) },
      recipient: { count: vi.fn(async () => 0) },
      trustedContact: { count: vi.fn(async () => 0) },
    } as unknown as PrismaService;
    const billing = new BillingService(prisma, new StripeGateway(config), config);
    expect(await billing.status('synthetic-customer', NOW)).toMatchObject({ enabled: false, enforced: true, hasAccess: false, trialEligible: false, checkoutOptions: [] });
    const next = { handle: vi.fn(() => of('should not run')) };
    await expect(new BillingAccessInterceptor(billing, new Reflector()).intercept({
      getHandler: () => () => undefined,
      getClass: () => RecipientsController,
      switchToHttp: () => ({ getRequest: () => ({ method: 'POST', user: { id: 'synthetic-customer', role: 'CUSTOMER' } }) }),
    } as never, next)).rejects.toMatchObject({ status: 402 });
    expect(next.handle).not.toHaveBeenCalled();
    await expect(billing.startTrial('synthetic-customer', { type: 'CUSTOMER', userId: 'synthetic-customer' })).rejects.toMatchObject({ status: 404 });
  });

  it('returns zero allowance and finite usage and refuses even one uploaded byte; existing bytes remain counted', async () => {
    const user = { createdAt: input.userCreatedAt, trial: null, billingAccount: null };
    const prisma = {
      user: { findUniqueOrThrow: vi.fn(async () => user) },
      $queryRaw: vi.fn(async () => [{ status: 'READY', source: 'MESSAGE', bytes: 1200n }]),
    } as unknown as PrismaService;
    const quota = new StorageQuota(prisma, config);
    expect(await quota.usage('synthetic-customer')).toMatchObject({ allowanceApplies: false, limitBytes: 0, usedBytes: 1200, remainingBytes: 0, percentage: 0 });
    await expect(quota.reserve(prisma, 'synthetic-customer', 1)).rejects.toThrow('Your storage is full');
  });
});
