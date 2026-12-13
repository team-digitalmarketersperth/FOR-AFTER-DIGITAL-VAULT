-- Readiness S2-001: one tracked purchase attempt per account, and visibility of
-- every live subscription a customer holds. Additive only: existing rows keep
-- their behaviour; additionalSubscriptionIds fills in at each account's next sync.

-- CreateEnum
CREATE TYPE "CheckoutAttemptStatus" AS ENUM ('PENDING', 'OPEN', 'COMPLETED', 'EXPIRED', 'ABANDONED');

-- AlterTable
ALTER TABLE "BillingAccount" ADD COLUMN "additionalSubscriptionIds" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateTable
CREATE TABLE "CheckoutAttempt" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "tier" "PaidTier" NOT NULL,
    "interval" TEXT NOT NULL,
    "priceId" TEXT NOT NULL,
    "status" "CheckoutAttemptStatus" NOT NULL DEFAULT 'PENDING',
    "stripeSessionId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CheckoutAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CheckoutAttempt_stripeSessionId_key" ON "CheckoutAttempt"("stripeSessionId");

-- CreateIndex
CREATE INDEX "CheckoutAttempt_userId_status_idx" ON "CheckoutAttempt"("userId", "status");

-- At most one attempt in flight or payable per account, across every API process.
CREATE UNIQUE INDEX "CheckoutAttempt_one_active_per_user" ON "CheckoutAttempt"("userId") WHERE "status" IN ('PENDING', 'OPEN');

-- AddForeignKey
ALTER TABLE "CheckoutAttempt" ADD CONSTRAINT "CheckoutAttempt_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
