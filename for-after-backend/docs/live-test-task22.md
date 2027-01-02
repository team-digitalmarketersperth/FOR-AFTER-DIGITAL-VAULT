# Tasks 22 and 27: controlled live purchase

**Status: prepared, not started.** Each numbered stage needs the owner's go-ahead. One Premium monthly purchase at AUD 5.99 by one
QA account on `https://app.forafter.com.au`. Public registration stays closed. No second purchase, trial or plan change.

## What must be true first

| Needed for this test | Who |
|---|---|
| The API release with `BILLING_SALES_ALLOWLIST` is live, billing still off | Owner approves, then CLI |
| One existing, email-verified customer account chosen as the QA account: no subscription, not an admin, no open death report | Owner |
| A card whose holder agrees to one real charge of AUD 5.99 | Owner |
| `BILLING_AFTER_DEATH_POLICY_APPROVED=true` for the length of the test. The API refuses live billing without it. It is one switch for the whole API, not for one account: see below. It is removed at the end | Owner |
| Stripe, read only: webhook endpoint Active at `https://app.forafter.com.au/api/v1/webhooks/stripe`, sending `checkout.session.completed`, `checkout.session.expired`, `customer.subscription.created`, `.updated`, `.deleted`, `invoice.paid` and `invoice.payment_failed`; portal allows cancelling at period end; no subscription exists | Chrome |
| [`live-test-evidence.sql`](live-test-evidence.sql) run once: right account, nobody else has a subscription or an open checkout | Chrome, in Railway's database view |

## What `BILLING_AFTER_DEATH_POLICY_APPROVED` does

The code reads it in one place: at start-up, an API with billing on and a live Stripe key stops unless it is exactly `true`. It changes nothing
else. It does not switch the after-death handling on (that runs already, also with billing off), and it does not limit anything to the QA account.
What keeps other accounts out is `BILLING_SALES_ALLOWLIST`, a separate setting. If the list were `*`, this flag would let live sales open to everyone.

Setting it for the test is an operational step. It is **not** a legal or policy approval, and the legal check stays open. Record it that way.

## 1. Open billing for the QA account only (API service)

| Setting | Value |
|---|---|
| `BILLING_SALES_ALLOWLIST` | the QA account's exact email |
| `BILLING_ENFORCE_FROM` | the activation time, ISO, UTC |
| `BILLING_AFTER_DEATH_POLICY_APPROVED` | `true` |
| `BILLING_ENABLED` | `true` |

Save all four in one `railway variable set … --skip-deploys`, read them back, then redeploy the same API build. `REGISTRATION_ALLOWLIST`, prices
and reminders do not change. Check: healthy; the QA account's plan page offers plans; a second account outside the list still sees that plans aren't
available. If the second account is offered a plan, go to "Close" at once.

## 2. Purchase (QA account, owner present)

1. Settings → Plan → choose Premium monthly, tick the notice, continue to Stripe.
2. **Before paying:** the page is Stripe's, the total is A$5.99 now and A$5.99 a month, with no tax, GST or fee line. Anything else: stop and close.
3. Use Stripe's back link. Expect `/settings/plan?checkout=cancelled`, no subscription and no access.
4. Choose Premium monthly again (the same session is reused). Pay **once**. Expect `/settings/plan?checkout=success`, then the active plan.
5. If the page is slow, wait and refresh. **Never pay again.**

## 3. Prove it

| Check | Expected |
|---|---|
| Stripe invoice | One, paid: subtotal 5.99, no tax or fee, total and amount paid AUD 5.99 |
| Stripe subscription | One, active, one item at the id in `STRIPE_PRICE_PREMIUM_MONTHLY`, one month |
| Webhook deliveries | Each event for this purchase answered 200 at the app domain |
| Saved events (query part 5) | The same event ids as in Stripe, live |
| Saved subscription (part 3) | Same customer, subscription, price and period end as Stripe; `PREMIUM`, `monthly`, `active`, price resolved, no other subscription |
| Checkout (part 4) | One session, `COMPLETED`, notice version `2026-12-27` |
| Access | Plan page shows Premium and 2 GB; one short text memory saves; video is refused |
| Second purchase | Not offered while the plan is active. Do not try to force it |

## 4. Portal, and stop the second renewal (same sitting)

1. Settings → Plan → Manage billing. The portal opens, shows the 5.99 invoice and both policy links.
2. Cancel the plan there. Expect the end of the paid month, not an immediate end. Return to `/settings/plan`.
3. Confirm in three places: the plan page shows the end date and no renewal; Stripe shows the subscription cancelling on that date with **no upcoming
   invoice**; the query shows `will end: true`, with the matching `customer.subscription.updated` event.
4. **If any of the three is missing, do not leave it.** Chrome sets the subscription to cancel at period end in Stripe, and it is checked again.
   If that fails too, the owner cancels it immediately in Stripe.
5. Do not press "Renew plan" or "Don't cancel" in the portal afterwards.

## 5. Close

Set `BILLING_ENABLED=false`, delete the other three settings from stage 1, redeploy, and check that the QA account is no longer offered plans. The paid month,
webhooks and Manage billing keep working with billing off. The periodic re-read of Stripe does not, so a missed webhook would not repair itself.

**One day after the period end:** the subscription is `canceled`, there is still exactly one paid invoice, `customer.subscription.deleted` is saved and
the account is read-only. Record that date when the purchase is made. The test is not finished before this check.

## If something goes wrong

- Before payment: close (stage 5). Nothing was charged.
- Paid, but no access or no saved event: do not buy again. Keep billing on, read the delivery in Stripe and the API log. Stripe retries by itself; the API
  also reads the Checkout back about 65 minutes after it was opened, and every account every six hours.
- Wrong total: cancel in Stripe, close, and the owner decides about a refund. A refund is not part of this test.
- **Turn billing off before any API rollback.** Builds before this release ignore `BILLING_SALES_ALLOWLIST` and would open sales to every account.

## What stays for the public launch, not for this test

- Legal check of charging after a death, the 90 days and how long evidence is kept; legal name, ABN and state; provider countries; the other open facts.
- Tax and GST position confirmed by the owner's adviser.
- Stripe's own 7-day renewal email after a verified death. The QA account has no death report, and it is cancelled long before that email is due.
- Removing "not open yet" from the Policies page; `BILLING_SALES_ALLOWLIST=*`; opening registration (Task 26).
- A real renewal, failed payment, retry exhaustion and reminder delivery. This test cancels before any of them, so it proves none.
