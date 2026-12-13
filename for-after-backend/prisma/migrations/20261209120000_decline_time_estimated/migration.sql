-- Readiness F: the 20261208 backfill took a decline's time from the
-- invitation's updatedAt when the invitation recorded none. Those times are
-- kept as they are (history is not rewritten); this flag marks them as
-- estimated, so a report's order against them is shown as unknown.

-- AlterTable
ALTER TABLE "TrustedContact" ADD COLUMN "declinedAtEstimated" BOOLEAN NOT NULL DEFAULT false;

-- Exact only when some declined invitation of this contact recorded exactly
-- this time (respond() writes the same instant to both). Works whether or not
-- the backfill ran earlier on this database.
UPDATE "TrustedContact" t
SET "declinedAtEstimated" = true
WHERE t."declinedAt" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "TrustedContactInvitation" i
    WHERE i."trustedContactId" = t.id
      AND i.status = 'DECLINED'
      AND i."declinedAt" = t."declinedAt"
  );
