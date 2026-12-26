-- Task 24. Additive, and one hold (last statement).
-- A yearly schedule's last year (NULL only on schedules made before this).
ALTER TABLE "MessageSchedule" ADD COLUMN "lastYear" INTEGER, ADD COLUMN "releaseFailingSince" TIMESTAMP(3);
ALTER TABLE "MessageSchedule" ADD CONSTRAINT "MessageSchedule_lastYear_check" CHECK ("lastYear" IS NULL OR "triggerType" IN ('BIRTHDAY', 'ANNIVERSARY'));
-- A yearly release that keeps failing is held for review.
ALTER TABLE "MessageRecipientRelease" ADD COLUMN "failingSince" TIMESTAMP(3), ADD COLUMN "failedAt" TIMESTAMP(3);
-- Collection of unpaid invoices paused for review after a verified death.
ALTER TABLE "AfterDeathCancellation" ADD COLUMN "collectionPausedAt" TIMESTAMP(3), ADD COLUMN "pausedInvoiceIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TYPE "AuditEventType" ADD VALUE 'AFTER_DEATH_COLLECTION_PAUSED';
-- Price-increase and retention notices.
ALTER TABLE "BillingAccount" ADD COLUMN "stripePriceId" TEXT;
ALTER TYPE "BillingNoticeKind" ADD VALUE 'PRICE_INCREASE';
ALTER TYPE "BillingNoticeKind" ADD VALUE 'RETENTION_30_DAYS';
ALTER TYPE "BillingNoticeKind" ADD VALUE 'RETENTION_7_DAYS';
-- A death verified before this release stopped every unreleased message for good. Held, so the new rule never releases them by itself.
UPDATE "MessageSchedule" s SET "releaseBlockedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC', "releaseBlockedReason" = 'DEATH_REVIEW'
FROM "Message" m JOIN "User" u ON u.id = m."ownerUserId"
WHERE m.id = s."messageId" AND m.status = 'SCHEDULED' AND u.status = 'PASSED';
