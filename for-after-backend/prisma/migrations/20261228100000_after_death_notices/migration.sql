-- Task 26: emails to staff after a verified death, saved with the event and retried until sent. Additive: a new table only.
CREATE TABLE "AfterDeathNotice" (
  "id" UUID NOT NULL,
  "cancellationId" UUID NOT NULL,
  "key" TEXT NOT NULL,
  "subject" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "nextAttemptAt" TIMESTAMP(3),
  "failures" INTEGER NOT NULL DEFAULT 0,
  "lastErrorCode" TEXT,
  "sentAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AfterDeathNotice_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AfterDeathNotice_cancellationId_key_key" ON "AfterDeathNotice"("cancellationId", "key");
CREATE INDEX "AfterDeathNotice_sentAt_nextAttemptAt_idx" ON "AfterDeathNotice"("sentAt", "nextAttemptAt");
ALTER TABLE "AfterDeathNotice" ADD CONSTRAINT "AfterDeathNotice_cancellationId_fkey"
  FOREIGN KEY ("cancellationId") REFERENCES "AfterDeathCancellation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
