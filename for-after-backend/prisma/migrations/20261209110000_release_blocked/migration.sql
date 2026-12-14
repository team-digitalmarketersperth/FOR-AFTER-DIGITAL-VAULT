-- Readiness S2-005: a release refused for a reason only the Customer can fix (no
-- live recipient left) is recorded on its schedule, so the reconciler stops
-- re-queuing it every run. Additive, nullable: existing schedules are unblocked
-- and are evaluated once more by the next reconcile (any that are still blocked
-- are recorded then).

-- AlterTable
ALTER TABLE "MessageSchedule" ADD COLUMN "releaseBlockedAt" TIMESTAMP(3),
ADD COLUMN "releaseBlockedReason" TEXT;
