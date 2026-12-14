-- Approved consent rules (Step 1): only an acceptance can end a decline. The
-- 20261208 backfill took an acceptance's time from updatedAt when it recorded
-- no acceptedAt; such a row is unclear evidence and must not restore authority.
-- respond() always records acceptedAt, so only imported or hand-edited rows are
-- affected. Restores the decline where no RECORDED acceptance follows it; never
-- clears one. Idempotent, and safe after 20261208 ran and the app has answered
-- invitations since (respond() keeps declinedAt in step and records acceptedAt).
UPDATE "TrustedContact" t
SET "declinedAt" = d.declined,
    "declinedAtEstimated" = NOT EXISTS (
      SELECT 1 FROM "TrustedContactInvitation" i
      WHERE i."trustedContactId" = t.id
        AND i.status = 'DECLINED'
        AND i."declinedAt" = d.declined
    )
FROM (
  SELECT "trustedContactId", max(COALESCE("declinedAt", "updatedAt")) AS declined
  FROM "TrustedContactInvitation"
  WHERE status = 'DECLINED'
  GROUP BY "trustedContactId"
) d
WHERE d."trustedContactId" = t.id
  AND t."declinedAt" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "TrustedContactInvitation" a
    WHERE a."trustedContactId" = t.id
      AND a.status = 'ACCEPTED'
      AND a."acceptedAt" > d.declined
  );
