-- Trusted Contact SMS invitations: delivery as reported by Twilio's signed status callbacks.
CREATE TYPE "SmsDeliveryStatus" AS ENUM ('PENDING', 'DELIVERED', 'FAILED');

ALTER TABLE "TrustedContactInvitation"
  ADD COLUMN "smsSid" TEXT,
  ADD COLUMN "smsDelivery" "SmsDeliveryStatus",
  ADD COLUMN "smsDeliveryAt" TIMESTAMP(3),
  ADD COLUMN "smsErrorCode" TEXT;

CREATE UNIQUE INDEX "TrustedContactInvitation_smsSid_key" ON "TrustedContactInvitation"("smsSid");
