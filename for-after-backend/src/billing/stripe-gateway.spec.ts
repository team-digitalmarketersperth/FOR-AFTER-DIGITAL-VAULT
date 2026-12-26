import { ConfigService } from '@nestjs/config';
import { StripeGateway } from './stripe-gateway.js';

describe('StripeGateway.createCheckout', () => {
  // Stripe refuses adaptive_pricing off while Managed Payments is on, and the live account turns it on by default.
  it('sends the approved session: For After as seller, AUD only, nothing else changed', async () => {
    const gateway = new StripeGateway(new ConfigService({ STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' }));
    const create = vi.spyOn(gateway['stripe']!.checkout.sessions, 'create').mockRejectedValue(new Error('no network in tests'));

    await expect(
      gateway.createCheckout({
        customer: 'cus_1',
        price: 'price_1',
        userId: 'user-1',
        attemptId: 'attempt-1',
        expiresAt: new Date('2026-12-22T10:00:00.900Z'),
        successUrl: 'https://app.test/ok',
        cancelUrl: 'https://app.test/no',
        idempotencyKey: 'checkout-attempt-attempt-1',
      }),
    ).rejects.toThrow('no network in tests');

    expect(create.mock.calls).toEqual([
      [
        {
          mode: 'subscription',
          customer: 'cus_1',
          client_reference_id: 'user-1',
          line_items: [{ price: 'price_1', quantity: 1 }],
          success_url: 'https://app.test/ok',
          cancel_url: 'https://app.test/no',
          expires_at: Date.parse('2026-12-22T10:00:00Z') / 1000,
          metadata: { forAfterCheckoutAttemptId: 'attempt-1' },
          managed_payments: { enabled: false },
          adaptive_pricing: { enabled: false },
        },
        { idempotencyKey: 'checkout-attempt-attempt-1' },
      ],
    ]);
  });
});

describe('StripeGateway renewal hold (Task 24)', () => {
  it('holds and resumes with one field, and finds only renewal invoices Stripe would still charge by itself', async () => {
    const gateway = new StripeGateway(new ConfigService({ STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' }));
    const update = vi.spyOn(gateway['stripe']!.subscriptions, 'update').mockResolvedValue({} as never);
    await gateway.cancelAtPeriodEnd('sub_1');
    await gateway.resumeRenewal('sub_1');
    expect(update.mock.calls).toEqual([['sub_1', { cancel_at_period_end: true }], ['sub_1', { cancel_at_period_end: false }]]);

    const renewal = { id: 'in_1', auto_advance: true, billing_reason: 'subscription_cycle' };
    const list = vi.spyOn(gateway['stripe']!.invoices, 'list').mockResolvedValue({
      data: [renewal, { ...renewal, id: 'in_2', auto_advance: false }, { ...renewal, id: 'in_3', billing_reason: 'manual' }],
    } as never);
    expect(await gateway.draftRenewals('sub_1')).toEqual([renewal]);
    expect(list).toHaveBeenCalledWith({ subscription: 'sub_1', status: 'draft', limit: 100 });
  });
});
