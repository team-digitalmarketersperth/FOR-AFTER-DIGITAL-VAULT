-- After-death release check (docs/billing.md §7, docs/policies/release-plan.md). One SELECT; changes nothing. Shows admin emails: do not paste the result into a ticket.
SELECT section, detail FROM (
  SELECT 1 AS n, 'users by role and status' AS section, role::text || ' / ' || status::text || ': ' || count(*) AS detail FROM "User" GROUP BY role, status
  UNION ALL SELECT 2, 'accounts marked PASSED', count(*)::text FROM "User" WHERE status = 'PASSED'
  UNION ALL SELECT 3, 'PASSED account', u.id || ' customer=' || coalesce(b."stripeCustomerId", 'none') || ' subscription=' || coalesce(b."stripeSubscriptionId", 'none') || ' status=' || coalesce(b."subscriptionStatus", 'none') || ' livemode=' || coalesce(b.livemode::text, '-') || ' unreleased=' || (SELECT count(*) FROM "Message" m WHERE m."ownerUserId" = u.id AND m.status = 'SCHEDULED') FROM "User" u LEFT JOIN "BillingAccount" b ON b."userId" = u.id WHERE u.status = 'PASSED'
  UNION ALL SELECT 4, 'death cases total', count(*)::text FROM "DeathVerificationCase"
  UNION ALL SELECT 5, 'death case', id || ' ' || status::text || ' owner=' || "ownerUserId" || ' opened=' || "openedAt" FROM "DeathVerificationCase"
  UNION ALL SELECT 6, 'billing accounts total', count(*)::text FROM "BillingAccount"
  UNION ALL SELECT 7, 'unreleased messages by timing', s."triggerType"::text || ': ' || count(*) FROM "MessageSchedule" s JOIN "Message" m ON m.id = s."messageId" WHERE m.status = 'SCHEDULED' AND m."deletedAt" IS NULL GROUP BY s."triggerType"
  UNION ALL SELECT 7, 'scheduled without cover (held or skipped when due)', count(*)::text FROM "Message" m LEFT JOIN "CustomerTrial" t ON t."userId" = m."ownerUserId" LEFT JOIN "BillingAccount" b ON b."userId" = m."ownerUserId" WHERE m.status = 'SCHEDULED' AND m."deletedAt" IS NULL AND NOT coalesce(t."endsAt" > now() at time zone 'utc', false) AND NOT coalesce(greatest(b."currentPeriodEnd", b."graceEndsAt") > now() at time zone 'utc', false)
  UNION ALL SELECT 7, 'yearly without a last year', count(*)::text FROM "MessageSchedule" s JOIN "Message" m ON m.id = s."messageId" WHERE m.status = 'SCHEDULED' AND m."deletedAt" IS NULL AND s."triggerType" IN ('BIRTHDAY', 'ANNIVERSARY')
  UNION ALL SELECT 8, 'admin who must pause', id || ' ' || role::text || ' ' || email FROM "User" WHERE role IN ('ADMIN', 'SUPER_ADMIN') AND status = 'ACTIVE'
  UNION ALL SELECT 9, 'newest verification', coalesce(max("createdAt")::text, 'none') FROM "AuditLog" WHERE "eventType" = 'DEATH_VERIFICATION_VERIFIED'
) q ORDER BY n, detail;
