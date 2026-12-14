-- Approved Trusted Contact consent rules (Step 1): a decline persists for the
-- Customer-contact relationship until that person accepts an invitation issued
-- after it. Resending or editing the address no longer clears it.

-- AlterTable
ALTER TABLE "TrustedContact" ADD COLUMN "declinedAt" TIMESTAMP(3);

-- Backfill: every relationship whose newest decline (to any address it was
-- ever sent to) was not followed by an acceptance keeps that decline. This
-- includes contacts that were eligible under the old rules only because of a
-- later resend or an address edit: they lose authority on deploy (release note).
UPDATE "TrustedContact" t
SET "declinedAt" = d.declined
FROM (
  SELECT "trustedContactId", max(COALESCE("declinedAt", "updatedAt")) AS declined
  FROM "TrustedContactInvitation"
  WHERE status = 'DECLINED'
  GROUP BY "trustedContactId"
) d
WHERE d."trustedContactId" = t.id
  AND NOT EXISTS (
    SELECT 1 FROM "TrustedContactInvitation" a
    WHERE a."trustedContactId" = t.id
      AND a.status = 'ACCEPTED'
      AND COALESCE(a."acceptedAt", a."updatedAt") > d.declined
  );
