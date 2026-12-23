-- After-death policy (docs/billing.md §7). Additive: a table, two nullable columns and an audit event type.
ALTER TYPE "AuditEventType" ADD VALUE 'AFTER_DEATH_CANCELLATION_CONFIRMED';

-- AlterTable
ALTER TABLE "CheckoutAttempt" ADD COLUMN     "afterDeathPolicyAcceptedAt" TIMESTAMP(3),
ADD COLUMN     "afterDeathPolicyVersion" TEXT;

-- CreateTable
CREATE TABLE "AfterDeathCancellation" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "failingSince" TIMESTAMP(3),
    "alertedAt" TIMESTAMP(3),
    "confirmedAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),

    CONSTRAINT "AfterDeathCancellation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AfterDeathCancellation_userId_key" ON "AfterDeathCancellation"("userId");

-- CreateIndex
CREATE INDEX "AfterDeathCancellation_confirmedAt_nextAttemptAt_idx" ON "AfterDeathCancellation"("confirmedAt", "nextAttemptAt");

-- AddForeignKey
ALTER TABLE "AfterDeathCancellation" ADD CONSTRAINT "AfterDeathCancellation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Deaths verified before this policy get the same request (no verified case is ever reopened).
INSERT INTO "AfterDeathCancellation" ("id", "userId")
SELECT gen_random_uuid(), id FROM "User" WHERE status = 'PASSED';
