
-- CreateEnum
CREATE TYPE "BillingNoticeKind" AS ENUM ('PAYMENT_FAILED', 'GRACE_REMINDER', 'GRACE_ENDED', 'PAYMENT_RECOVERED', 'CANCELLED_NONPAYMENT');

-- CreateEnum
CREATE TYPE "BillingNoticeStatus" AS ENUM ('PENDING', 'SENT', 'SUPPRESSED', 'FAILED');

-- CreateTable
CREATE TABLE "BillingNotice" (
    "id" UUID NOT NULL,
    "billingAccountId" UUID NOT NULL,
    "kind" "BillingNoticeKind" NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "status" "BillingNoticeStatus" NOT NULL DEFAULT 'PENDING',
    "suppressedReason" TEXT,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "lastErrorCode" TEXT,
    "providerMessageId" TEXT,
    "claimedAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BillingNotice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BillingNotice_status_dueAt_idx" ON "BillingNotice"("status", "dueAt");

-- CreateIndex
CREATE UNIQUE INDEX "BillingNotice_billingAccountId_kind_periodEnd_key" ON "BillingNotice"("billingAccountId", "kind", "periodEnd");

-- AddForeignKey
ALTER TABLE "BillingNotice" ADD CONSTRAINT "BillingNotice_billingAccountId_fkey" FOREIGN KEY ("billingAccountId") REFERENCES "BillingAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
