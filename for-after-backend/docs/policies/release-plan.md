# Release plan, rollback and browser handoff (internal)

The decision ledger and the before/after wording for live pages are internal and kept outside this public repository.

Nothing here has been run. Each step needs the owner's go-ahead. Billing stays off and registration stays restricted throughout.

## Proposed release scope

Everything on the Task 24 branch, in one release: API (with the worker) and frontend from the same commit. Two additive migrations:
`20261226100000_renewal_reminders` and `20261226110000_after_death_lifecycle` (new columns and list values). One existing-row change: the second one **holds** the unreleased
messages of accounts already marked `PASSED`, so messages stopped under the old rule can't start going out. It releases, deletes and emails nothing.

**Off after the release:** billing, public registration, `BILLING_AFTER_DEATH_POLICY_APPROVED`, `BILLING_PRICE_INCREASE`, `RETENTION_NOTICES_ENABLED`. No new
variable has to be set.

**What was seen in production on 26 December 2026** (database statistics, approximate, read-only): 6 accounts, 4 messages, 1 schedule, 0 Trusted Contacts. Only a Trusted Contact can
report a death, so no verified death is expected and the hold should touch 0 rows. Step 2 confirms it exactly.

**Not included:** the new prices, any content deletion, timing that starts from a death, Terms acceptance at sign-up, and the live purchase test (Task 22).

## Order

1. Merge after CI passes.
2. **Before the API**, run [`../after-death-preflight.sql`](../after-death-preflight.sql) (one SELECT) and see a fresh backup in the log. Stop and ask the owner if:
   - any account is `PASSED`: write down the number of its unreleased messages. The migration must hold exactly that many; what happens to them is the owner's decision;
   - "scheduled without cover" is above 0: messages of people whose trial ended or who never had a plan will be **held or skipped** when they come due. Decide first
     whether those people should be told;
   - "yearly without a last year" is above 0: they still go out while a plan runs, but never keep a plan renewing after a verified death.
3. Ask administrators not to verify a death until step 5 is done.
4. **API** (both migrations run before the new version starts). Check the two migrations are recorded, then check readiness, the worker heartbeat and that no release errors appear.
5. **Frontend**, straight after. In between, the old scheduling form cannot save a yearly message (it has no last year) and gets a clear error.
6. **Policies and website** only after 4 and 5 are live, and only wording whose condition in the internal list is met. The publication date is the effective date.

## Rollback limits

- **Do not roll back the API once a death is verified on the new version.** The old code would stop that person's remaining messages, and would show no trace of a paused
  invoice. Fix forward: ask administrators to stop verifying, correct the code on a branch, run the after-death tests, deploy the API again.
- If a migration fails, the old version keeps running. Fix the cause, mark it rolled back with `prisma migrate resolve` (needs approval), deploy again.
- Restoring a backup is the last resort: it loses everything written since, and can't recall an email or a Stripe change.
- Before that, API and frontend can go back together. The new columns stay and are ignored. The new list values stay too: once an audit entry
  or an email row uses one, the old API fails on pages that list it, so prefer a fix forward.
- An email or a released message cannot be recalled. A held message stays held until its owner picks a new time.
- Rolling back brings back sending after a plan or trial ends, and stops the reminders.
- A paused invoice, a paused subscription, a charge, a refund or a cancellation in Stripe is not undone by a rollback.

## Handoff for Claude in Chrome (Stripe Dashboard and website)

No live API keys and no customer details in the record.

1. **API key permissions** (view, then change with the owner's approval). The live restricted key needs **Invoices: Write** (new: to pause an unpaid invoice) and
   **Subscriptions: Write** (already needed). Without the first, a verified death with an unpaid invoice raises an alert and stays unresolved.
2. **Upcoming-renewal email (7 days before): turn it off.** For After sends the only renewal reminders, 3 days and 1 day before. Capture before and after. Do it when this release is live and
   before billing starts, so there is never a time with neither.
3. **Cancellation:** at the end of the period, no fee; the portal shows the renewal date and amount.
4. **Failed payments:** the subscription is cancelled after retries end, as already saved for Task 21. Confirm only.
5. **New prices, once the owner has confirmed the tax setup:** four AUD, tax-inclusive, recurring prices with quantity 1: Premium 6.59 a month and 64.90 a year; Complete 21.99 a month and 108.90 a year. **Send back:** the four
   price ids, product ids, amounts, interval and tax behaviour. Do not archive the old prices and do not move any subscription. The app still refuses these
   amounts; its price check, the settings and the website change together in the pricing task, never one at a time.
6. **Reviewing a paused invoice:** in Stripe, open the subscription and its invoice. To collect, resume both. To correct, void or credit the invoice. To write off, mark it uncollectible. Record who decided.
   Pausing is not payment: messages stop 7 days after the last paid period either way.
7. **Countries for the Privacy Policy:** Singapore is verified for the application, database, sessions, stored files and backups. Read the data location in the Microsoft 365, Twilio, Stripe and Groq
   accounts. Report only what each page shows.
8. **Website:** apply wording whose condition is met, publish the policies, and link them in the footer and beside the paid plans. Capture each page signed out, with its URL, date and version, and
   compare it with [policy-pack.md](policy-pack.md) line by line, including that no internal comment was copied.

Task 24 is complete only when the approved behaviour is live, the published pages match it and the read-back is recorded.
