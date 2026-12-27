-- Tasks 22 + 27: evidence for the one controlled purchase. One read-only SELECT; it shows no name, email or content.
-- Put the QA account's address in the WITH part before running, and never commit the real one. Times are UTC.
-- No row for part 1 means the address is wrong: then ignore the rest.
WITH q AS (
  SELECT u.id, u.status::text AS status, u.role::text AS role, u."emailVerifiedAt" IS NOT NULL AS verified
  FROM "User" u WHERE lower(u.email) = lower('QA_EMAIL')
)
SELECT 1 AS part, 'qa account' AS what, NULL::timestamp AS at,
  json_build_object('status', q.status, 'role', q.role, 'email verified', q.verified,
    'trial ends', (SELECT t."endsAt" FROM "CustomerTrial" t WHERE t."userId" = q.id)) AS details
FROM q
UNION ALL
SELECT 2, 'everyone else', NULL, json_build_object(
  'accounts with a subscription', (SELECT count(*) FROM "BillingAccount" b WHERE b."stripeSubscriptionId" IS NOT NULL AND b."userId" NOT IN (SELECT id FROM q)),
  'open checkouts', (SELECT count(*) FROM "CheckoutAttempt" c WHERE c.status IN ('PENDING', 'OPEN') AND c."userId" NOT IN (SELECT id FROM q)))
UNION ALL
SELECT 3, 'subscription', b."syncedAt", json_build_object(
  'customer', b."stripeCustomerId", 'subscription', b."stripeSubscriptionId", 'live', b.livemode, 'price', b."stripePriceId",
  'tier', b.tier, 'interval', b.plan, 'status', b."subscriptionStatus", 'will end', b."cancelAtPeriodEnd",
  'period end', b."currentPeriodEnd", 'price unresolved', b."priceUnresolved", 'other subscriptions', cardinality(b."additionalSubscriptionIds"))
FROM "BillingAccount" b JOIN q ON q.id = b."userId"
UNION ALL
SELECT 4, 'checkout', c."createdAt", json_build_object('session', c."stripeSessionId", 'price', c."priceId", 'status', c.status,
  'notice version', c."afterDeathPolicyVersion", 'notice accepted', c."afterDeathPolicyAcceptedAt")
FROM "CheckoutAttempt" c JOIN q ON q.id = c."userId"
UNION ALL
SELECT 5, 'saved Stripe event', e."processedAt", json_build_object('id', e.id, 'type', e.type, 'live', e.livemode)
FROM "StripeEvent" e WHERE e."processedAt" > now() AT TIME ZONE 'UTC' - interval '2 days'
UNION ALL
SELECT 6, 'sync', a."createdAt", json_build_object('event type', a.metadata->>'stripeEvent', 'from', a.metadata->>'previousStatus',
  'to', a.metadata->>'newStatus', 'tier', a.metadata->>'tier', 'will end', a.metadata->>'cancelAtPeriodEnd')
FROM "AuditLog" a JOIN q ON a."subjectType" = 'User' AND a."subjectId" = q.id::text
WHERE a."eventType" = 'SUBSCRIPTION_SYNCED'
ORDER BY part, at;
