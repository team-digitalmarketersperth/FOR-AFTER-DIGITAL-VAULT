# Stripe sandbox billing test

The real app on this machine, a throwaway database, Stripe **test** money. Production, live Stripe, real people, email and SMS are not involved.
A pass does not prove the live key, the live webhook destination or the live portal settings.

Who does what: the terminal runs the local app; a person or Claude in Chrome does everything in the Stripe sandbox. The Stripe CLI is not used.
Starting the runner makes five read-only Stripe calls with the test key (account, four prices), and the local app calls the sandbox when the
buyer opens Checkout or the portal.

## 1. Settings (a person, once)

`for-after-backend/.env.stripe-sandbox.local` is git-ignored. It needs these names. Type the two secrets in an editor: never in chat, a command or a commit.

| Name | Value |
|---|---|
| `STRIPE_SECRET_KEY` | the sandbox's test-mode secret key |
| `STRIPE_WEBHOOK_SECRET` | signing secret of the destination made in step 3 |
| `STRIPE_PRICE_PREMIUM_MONTHLY`, `_ANNUAL` | sandbox prices: A$6.59 a month, A$64.90 a year |
| `STRIPE_PRICE_COMPLETE_MONTHLY`, `_ANNUAL` | sandbox prices: A$21.99 a month, A$108.90 a year |

## 2. Tunnel (terminal)

Stripe must reach this machine. A tunnel points at the relay on port 4002, never at the API or the app:

    cloudflared tunnel --no-autoupdate --url http://127.0.0.1:4002

It prints a random `https://….trycloudflare.com` address, valid until it stops. A restart gives a new address: update the destination.
The relay answers 404 to everything except a signed POST to `/api/v1/webhooks/stripe`, and refuses live-mode events.

## 3. Webhook destination (browser, sandbox only)

Address: the tunnel's address + `/api/v1/webhooks/stripe`. Events: `checkout.session.completed`, `checkout.session.expired`,
`customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`.
Never the production address.

## 4. Start (terminal, from `for-after-backend`)

    export P24_DB_NAME=for_after_sandbox_test
    npx nest build
    node scripts/phase24/isolated-env.mjs setup
    node scripts/phase24/isolated-env.mjs -- node docs/evidence/stripe-sandbox/sandbox-api.mjs

It refuses a live key, another Stripe account, a price that isn't the approved amount, and any other database. It prints two made-up accounts:
`sandbox.buyer@example.test` (on the sales list) and `sandbox.other@example.test` (not on it). `--billing-off` starts it with sales closed;
restarting makes new passwords.

The app, in a second terminal from `for-after-frontend`:

    API_PROXY_TARGET=http://127.0.0.1:4001 NEXT_PUBLIC_API_BASE_URL=/api/v1 npx next dev -p 3001

Then use `http://localhost:3001`.

## 5. Evidence

The relay prints one line per event: time (UTC), type, event id, the public host it arrived on, and the API's answer. `docs/live-test-evidence.sql`
works here with the buyer's address. Read times as text (`column::text`): the columns are UTC with no zone, and a tool in another zone shifts them.

## 6. Clean up

Stop the runner, the app and the tunnel. Delete the sandbox destination and its secret from the settings file. Then
`node scripts/phase24/isolated-env.mjs teardown`.
