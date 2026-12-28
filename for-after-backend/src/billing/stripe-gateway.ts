import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';

/**
 * The only place Stripe is called (docs/billing.md §4). Replaced by a fake in
 * tests; no live call is made without keys. Keys and secrets never leave here
 * and are never logged.
 */
@Injectable()
export class StripeGateway {
  private readonly stripe: Stripe | null;
  private readonly webhookSecret: string;
  /** sk_live_… = live; anything else = test. Events from the other mode are rejected. */
  readonly livemode: boolean;

  constructor(config: ConfigService) {
    const key = config.get<string>('STRIPE_SECRET_KEY')?.trim() ?? '';
    this.webhookSecret = config.get<string>('STRIPE_WEBHOOK_SECRET')?.trim() ?? '';
    this.livemode = key.startsWith('sk_live_') || key.startsWith('rk_live_');
    this.stripe = key ? new Stripe(key, { maxNetworkRetries: 1, timeout: 20_000 }) : null;
  }

  get configured() {
    return !!this.stripe && !!this.webhookSecret;
  }

  private client() {
    if (!this.stripe) throw new Error('Stripe is not configured');
    return this.stripe;
  }

  /** Verifies the Stripe-Signature over the exact raw body; throws on any mismatch. */
  constructEvent(rawBody: Buffer, signature: string) {
    return Stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
  }

  createCustomer(userId: string) {
    // Metadata only: Checkout collects the email itself. Idempotent per account.
    return this.client().customers.create({ metadata: { forAfterUserId: userId } }, { idempotencyKey: `customer-${userId}` });
  }

  /**
   * Readiness S2-001: one session per purchase attempt. The idempotency key is the attempt id and every parameter
   * (expires_at included) comes from the stored attempt, so a replay after a timeout or restart returns the session
   * Stripe already created (or creates it, if the first request never ran) instead of a second payable one.
   */
  createCheckout(input: {
    customer: string;
    price: string;
    userId: string;
    attemptId: string;
    expiresAt: Date;
    successUrl: string;
    cancelUrl: string;
    idempotencyKey: string;
  }) {
    return this.client().checkout.sessions.create(
      {
        mode: 'subscription',
        customer: input.customer,
        client_reference_id: input.userId,
        line_items: [{ price: input.price, quantity: 1 }],
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        expires_at: Math.floor(input.expiresAt.getTime() / 1000),
        metadata: { forAfterCheckoutAttemptId: input.attemptId },
        // Owner decision 2026-12-22: For After is the seller. The live account defaults this on, and Stripe then refuses
        // adaptive_pricing off. Session-scoped; the account default is unchanged.
        managed_payments: { enabled: false },
        // Approved 2026-12-14: AUD only. Session-scoped, so the account's Adaptive Pricing default is left alone.
        adaptive_pricing: { enabled: false },
      },
      { idempotencyKey: input.idempotencyKey },
    );
  }

  retrieveCheckout(id: string) {
    return this.client().checkout.sessions.retrieve(id);
  }

  /** Stripe refuses unless the session is open; afterwards it can no longer be completed. */
  expireCheckout(id: string) {
    return this.client().checkout.sessions.expire(id);
  }

  /** Updated Plans Step 6: Checkout only (never on an entitlement read). */
  retrievePrice(id: string) {
    return this.client().prices.retrieve(id);
  }

  createPortal(customer: string, returnUrl: string) {
    return this.client().billingPortal.sessions.create({ customer, return_url: returnUrl });
  }

  retrieveSubscription(id: string) {
    return this.client().subscriptions.retrieve(id);
  }

  /**
   * After a verified death: no renewal and no renewal invoice; the current period runs out.
   * No proration, refund or immediate cancellation, and any
   * open invoice is left as it is. Repeating it changes nothing, so no idempotency key: a replayed answer could hide that
   * the cancellation was undone since.
   */
  cancelAtPeriodEnd(id: string) {
    return this.client().subscriptions.update(id, { cancel_at_period_end: true });
  }

  /** Task 24: lets a subscription this app held renew again. Stripe refuses once the period is over. */
  resumeRenewal(id: string) {
    return this.client().subscriptions.update(id, { cancel_at_period_end: false });
  }

  /** Task 24: renewal invoices Stripe has made but not charged yet (it finalises them about an hour later). */
  async draftRenewals(subscription: string) {
    const { data } = await this.client().invoices.list({ subscription, status: 'draft', limit: 100 });
    return data.filter((i) => i.auto_advance && i.billing_reason === 'subscription_cycle');
  }

  /** Task 24: the subscription's unpaid, finalised invoices. shortcut: first 100, far more than retries ever leave open. */
  async openInvoices(subscription: string) {
    return (await this.client().invoices.list({ subscription, status: 'open', limit: 100 })).data;
  }

  /** Stops Stripe's retries and reminders for this invoice. It stays open and owed: not voided, not written off. */
  pauseInvoice(id: string) {
    return this.client().invoices.update(id, { auto_advance: false });
  }

  /** Later renewals stay as uncollected drafts until someone resumes collection in Stripe. */
  pauseCollection(id: string) {
    return this.client().subscriptions.update(id, { pause_collection: { behavior: 'keep_as_draft' } });
  }

  /** S2-002: the subscription's paid invoices, newest first. shortcut: newest 10, ample to reach the last renewal. */
  async paidInvoices(subscription: string, limit = 10) {
    return (await this.client().invoices.list({ subscription, status: 'paid', limit })).data;
  }

  /** Newest first, every status. shortcut: first 100 only, far more than one customer should ever hold. */
  async listSubscriptions(customer: string) {
    return (await this.client().subscriptions.list({ customer, status: 'all', limit: 100 })).data;
  }
}
