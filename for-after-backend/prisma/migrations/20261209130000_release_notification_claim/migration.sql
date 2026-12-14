-- Readiness F: a send lease for "a message is waiting" emails. Microsoft
-- Graph has no idempotency key; a worker claims the row before the provider
-- call, so concurrent or stalled-job retries wait instead of sending again.
-- Additive, nullable: existing rows are unclaimed.

-- AlterTable
ALTER TABLE "ReleaseNotification" ADD COLUMN "claimedAt" TIMESTAMP(3);
