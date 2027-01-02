# Task 28: pricing cutover

> **Superseded, 2027-01-02:** the owner restored the original totals, 5.99 / 59.00 / 19.99 / 99.00. The code approves those
> amounts once this note is merged; production settings and website prices change in a separate, coordinated cutover. What
> follows is the history of the 6.59 / 64.90 / 21.99 / 108.90 release. Do not repeat its release steps.

**Status: pricing configuration and publication complete, 2026-12-27.** Billing and public registration are still off.
No real payment or invoice has been verified: that is Task 22.

## Result

| Plan | AUD total | Price on sale | Replaced price (archived, still recognised) |
|---|---|---|---|
| Premium monthly | 6.59 | `price_1UrGVfEG3fkiBvWSyLG59rHn` | `price_1UpN6sEG3fkiBvWSqjfgyX8x` |
| Premium annual | 64.90 | `price_1UrGXrEG3fkiBvWSmfMs75IF` | `price_1UpN9WEG3fkiBvWSuxG52N0g` |
| Complete monthly | 21.99 | `price_1UrGYaEG3fkiBvWSUfwIsvGl` | `price_1UpNApEG3fkiBvWShzgzTt8K` |
| Complete annual | 108.90 | `price_1UrGZNEG3fkiBvWSdsihRfA8` | `price_1UpNBDEG3fkiBvWS2S9Ksf0r` |

Checked directly:

- PR #28 merged as `7689de79e78959965d098e5af26bad45a2e24003` and deployed: API and worker
  `6be4daf1-bf7b-419d-ac49-a7bc8fea4c42`, frontend `3cb25644-255a-424f-b91e-f94705c8cdb4`. The live frontend reports this
  commit; the API's version page is not public, so its version rests on the uploaded copy.
- All eight settings applied and read back; no pending changes; readiness and worker heartbeat fine; billing off.
- Signed-out read of the normal Subscription page address, 14:16 UTC: the four new prices, no old ones. Both tabs were also
  rendered once in Chromium at an emulated phone size (390 px wide): right prices, no sideways scroll. No physical phone used.

Reported by the owner through Claude in Chrome, not checked from here:

- The four new prices are active and the new monthly prices are the product defaults.
- The four old prices are archived, not deleted.
- The website cache was purged through SiteGround.

Limits:

- Open Checkout sessions were not listed directly in Stripe. Keep the four `_PREVIOUS` settings: they give a late payment on
  an old price the plan it was sold as.
- The app sends no tax, tax rate or fee, but the total on a real invoice is unverified.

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

## How the settings and the code went live together

This was the plan. In the release, steps 2 and 3 were replaced by one `railway variable set` call with all eight values and
`--skip-deploys`, checked before the upload: it saved them without a redeploy. The upload did not use up the staged copies,
which were compared with the applied values and discarded.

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

- The old prices are archived, and Checkout refuses an inactive price. Going back to them now needs the owner to make them
  active in Stripe first.
- Prefer a fix forward. Never go back to a version without the Task 25 security fixes: `2b716ed` is the oldest allowed API.
- Before any sale: swap the two sets of ids (old ids in the main settings, new ids in `_PREVIOUS`) and deploy `2b716ed` to the API. The frontend must go back with it, because the notice versions must match before billing opens.
- Railway's own Rollback also restores the old settings, without `_PREVIOUS`. Use it only if no new price was ever sold, then set the ids as above.
- After any sale: every id ever sold stays in a main or `_PREVIOUS` setting.
- Website prices go back whenever the API prices do.

## Not in this task

A real payment, portal use and the final invoice total (Task 22); opening billing; Stripe's 7-day email after a verified death.
