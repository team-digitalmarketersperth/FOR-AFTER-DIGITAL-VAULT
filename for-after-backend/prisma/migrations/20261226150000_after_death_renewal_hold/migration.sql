-- Task 24: after a verified death the plan does not renew unless staff approve that one renewal. Additive.
ALTER TABLE "AfterDeathCancellation"
  ADD COLUMN "assignedToUserId" UUID,
  ADD COLUMN "heldSubscriptionIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "renewalApprovedFor" TIMESTAMP(3),
  ADD COLUMN "renewalCancelledAt" TIMESTAMP(3),
  ADD COLUMN "renewalAmountCents" INTEGER,
  ADD COLUMN "renewalCurrency" TEXT;

CREATE TYPE "AfterDeathEntryKind" AS ENUM ('RENEWAL', 'CANCEL_RENEWAL', 'STOP_DELIVERY', 'ACCOUNT_CLOSURE', 'COMMUNICATION', 'ESCALATION', 'ASSIGNMENT');
CREATE TYPE "AfterDeathDecision" AS ENUM ('APPROVED', 'DECLINED', 'MORE_INFORMATION_NEEDED');
CREATE TYPE "AfterDeathAuthority" AS ENUM ('EXECUTOR', 'ESTATE_ADMINISTRATOR', 'OTHER_LEGAL_AUTHORITY');

CREATE TABLE "AfterDeathCaseEntry" (
  "id" UUID NOT NULL,
  "cancellationId" UUID NOT NULL,
  "kind" "AfterDeathEntryKind" NOT NULL,
  "decision" "AfterDeathDecision",
  "authority" "AfterDeathAuthority",
  "messageId" UUID,
  "effectiveAt" TIMESTAMP(3),
  "note" TEXT NOT NULL,
  "reviewerUserId" UUID NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AfterDeathCaseEntry_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AfterDeathCaseEntry_cancellationId_createdAt_idx" ON "AfterDeathCaseEntry"("cancellationId", "createdAt");
ALTER TABLE "AfterDeathCaseEntry" ADD CONSTRAINT "AfterDeathCaseEntry_cancellationId_fkey"
  FOREIGN KEY ("cancellationId") REFERENCES "AfterDeathCancellation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TYPE "AuditEventType" ADD VALUE 'AFTER_DEATH_CASE_UPDATED';

-- Cases verified before this release: whoever verified the death is responsible until someone else takes it.
UPDATE "AfterDeathCancellation" a SET "assignedToUserId" = c."verifiedByUserId"
FROM "DeathVerificationCase" c WHERE c."ownerUserId" = a."userId" AND c.status = 'VERIFIED';
