# Task 28: pricing cutover

Built, not deployed. Each step below needs the owner's go-ahead. Billing and public registration stay off throughout.

Final ordinary totals in AUD, with no tax or fee added and no GST wording: Premium 6.59 a month, 64.90 a year; Complete 21.99 a
month, 108.90 a year. They apply to new purchases only.

## What the release contains

- The four approved amounts. Checkout refuses a configured price with any other amount, currency or interval, or with tax on top.
- An open Checkout session at a replaced price is expired, not reused, when the customer asks for that plan again.
- The purchase notice names all three reminders (7, 3 and 1 days). New version `2026-12-27` in the API and frontend.
- No migration and no new dependency.

## Settings (API service)

| Setting | Value |
|---|---|
| `STRIPE_PRICE_{PREMIUM,COMPLETE}_{MONTHLY,ANNUAL}` | the four new price ids |
| the same four names + `_PREVIOUS` | the four old price ids |

Both sets are needed. Without `_PREVIOUS`, a purchase completed late on an old price would have no paid access.

Apply all eight as one set. An id in both a main and a `_PREVIOUS` setting stops the API from starting, so never apply `_PREVIOUS` while the main settings still hold
the old ids. Railway then keeps the running version, because the new one never becomes healthy.

## How the settings and the code go live together

The services have no connected repository: merging deploys nothing, and code arrives only through `railway up`. Railway doesn't document whether `railway up` includes uncommitted staged
changes, so this order does not depend on it.

1. Merge. Build the release copy with `git archive` from the merge commit.
2. Add the four `_PREVIOUS` values to the staged changes. The set must then be exactly eight, all on the API.
3. Commit the staged changes **without a redeploy**: hold Alt while clicking Deploy (documented by Railway). A plain click would redeploy the old code.
4. Check before going on: nothing staged, all eight applied values correct, `BILLING_ENABLED` still `false`, and the running deployment unchanged.
5. Deploy the API, then the frontend, from the same release copy.
6. Check readiness, the worker heartbeat, errors, revisions, the eight settings and the flags.
7. Publish the four website prices.
8. Only then deal with the old Stripe prices.

If step 3 redeploys the old code by mistake, nothing can be sold: billing is off, and the old code refuses the new amounts. Continue with step 5.

## Recovery

- Prefer a fix forward. Never go back to a version without the Task 25 security fixes: `2b716ed` is the oldest allowed API.
- Before any sale: swap the two sets of ids (old ids in the main settings, new ids in `_PREVIOUS`) and deploy `2b716ed` to the API. The frontend must go back with it, because the notice versions must match before billing opens.
- Railway's own Rollback also restores the old settings, without `_PREVIOUS`. Use it only if no new price was ever sold, then set the ids as above.
- After any sale: every id ever sold stays in a main or `_PREVIOUS` setting.
- Website prices go back whenever the API prices do.

## Not in this task

A real payment, portal use and the final invoice total (Task 22); opening billing; Stripe's 7-day email after a verified death.
