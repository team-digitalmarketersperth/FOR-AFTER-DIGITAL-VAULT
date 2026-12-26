-- Before moving anyone to a higher price (docs/billing.md §10). One SELECT; changes nothing. Edit the first line only:
-- the current Stripe price id and the date the new price applies from, exactly as in BILLING_PRICE_INCREASE.
WITH p AS (SELECT 'price_REPLACE'::text AS price_id, DATE '2000-01-01' AS applies_from)
SELECT b."stripeSubscriptionId" AS subscription, b."currentPeriodEnd" AS next_renewal_utc, n."sentAt" AS notice_accepted_utc,
  CASE
    WHEN u.status = 'PASSED' THEN 'DO NOT MOVE: verified death, the customer was not told'
    WHEN n.status IS DISTINCT FROM 'SENT' THEN 'DO NOT MOVE: no notice sent'
    WHEN n."sentAt" > p.applies_from - INTERVAL '30 days' THEN 'DO NOT MOVE: less than 30 days'
    ELSE 'may move, from the first renewal on or after ' || p.applies_from
  END AS verdict
FROM p JOIN "BillingAccount" b ON b."stripePriceId" = p.price_id
JOIN "User" u ON u.id = b."userId"
LEFT JOIN "BillingNotice" n ON n."billingAccountId" = b.id AND n.kind = 'PRICE_INCREASE' AND n."periodEnd" = p.applies_from
WHERE b."subscriptionStatus" IN ('active', 'past_due', 'unpaid')
ORDER BY verdict, next_renewal_utc;
