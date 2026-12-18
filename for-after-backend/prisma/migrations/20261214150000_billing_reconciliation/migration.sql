ALTER TABLE "BillingAccount" ADD COLUMN "reconciledAt" TIMESTAMP(3),
ADD COLUMN "reconcileClaimedUntil" TIMESTAMP(3),
ADD COLUMN "reconcileFailingSince" TIMESTAMP(3),
ADD COLUMN "reconcileFailures" INTEGER NOT NULL DEFAULT 0;

CREATE INDEX "BillingAccount_reconciledAt_idx" ON "BillingAccount"("reconciledAt");
