-- After-death release check (docs/policies/release-plan.md). One SELECT, counts only: no name, email, id or message text. Changes nothing.
-- Run before the release, and again after the API is live. Works on both versions of the database.
SELECT n AS "check", what, total FROM (
  SELECT 1 AS n, 'accounts marked as deceased (PASSED)' AS what, (SELECT count(*) FROM "User" WHERE status = 'PASSED') AS total
  UNION ALL SELECT 2, 'verified death cases', (SELECT count(*) FROM "DeathVerificationCase" WHERE status = 'VERIFIED')
  UNION ALL SELECT 3, 'mismatch: only one of the two above', (SELECT count(*) FROM "User" u WHERE (u.status = 'PASSED') <> EXISTS (SELECT 1 FROM "DeathVerificationCase" c WHERE c."ownerUserId" = u.id AND c.status = 'VERIFIED'))
  UNION ALL SELECT 4, 'death cases still open', (SELECT count(*) FROM "DeathVerificationCase" WHERE status NOT IN ('VERIFIED', 'REJECTED', 'CANCELLED'))
  UNION ALL SELECT 5, 'deceased accounts with a Stripe subscription', (SELECT count(*) FROM "User" u JOIN "BillingAccount" b ON b."userId" = u.id WHERE u.status = 'PASSED' AND b."stripeSubscriptionId" IS NOT NULL)
  UNION ALL SELECT 6, 'unreleased messages of deceased accounts', (SELECT count(*) FROM "Message" m JOIN "User" u ON u.id = m."ownerUserId" WHERE u.status = 'PASSED' AND m.status = 'SCHEDULED')
  UNION ALL SELECT 7, 'of those, not on hold (after the release this must be 0)', (SELECT count(*) FROM "Message" m JOIN "User" u ON u.id = m."ownerUserId" LEFT JOIN "MessageSchedule" s ON s."messageId" = m.id WHERE u.status = 'PASSED' AND m.status = 'SCHEDULED' AND s."releaseBlockedAt" IS NULL)
  UNION ALL SELECT 8, 'scheduled messages, everyone', (SELECT count(*) FROM "Message" WHERE status = 'SCHEDULED' AND "deletedAt" IS NULL)
  UNION ALL SELECT 9, 'of those, timed from a death (never sent)', (SELECT count(*) FROM "Message" m JOIN "MessageSchedule" s ON s."messageId" = m.id WHERE m.status = 'SCHEDULED' AND m."deletedAt" IS NULL AND s."triggerType" IN ('ON_DEATH', 'AFTER_DEATH', 'ANNUAL_AFTER_DEATH'))
  UNION ALL SELECT 10, 'of those, owner has no plan or trial now (will be held or skipped when due)', (SELECT count(*) FROM "Message" m LEFT JOIN "CustomerTrial" t ON t."userId" = m."ownerUserId" LEFT JOIN "BillingAccount" b ON b."userId" = m."ownerUserId" WHERE m.status = 'SCHEDULED' AND m."deletedAt" IS NULL AND NOT coalesce(t."endsAt" > now() AT TIME ZONE 'utc', false) AND NOT coalesce(greatest(b."currentPeriodEnd", b."graceEndsAt") > now() AT TIME ZONE 'utc', false))
  UNION ALL SELECT 11, 'yearly messages (made before the last-year rule)', (SELECT count(*) FROM "Message" m JOIN "MessageSchedule" s ON s."messageId" = m.id WHERE m.status = 'SCHEDULED' AND m."deletedAt" IS NULL AND s."triggerType" IN ('BIRTHDAY', 'ANNIVERSARY'))
  UNION ALL SELECT 12, 'active administrators (each must pause verification)', (SELECT count(*) FROM "User" WHERE role IN ('ADMIN', 'SUPER_ADMIN') AND status = 'ACTIVE')
) q ORDER BY n;
