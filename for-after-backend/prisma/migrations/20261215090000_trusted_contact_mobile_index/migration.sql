-- Trusted Contact eligibility and portal lookups after SMS sign-in filter by mobile.
CREATE INDEX "TrustedContact_mobile_idx" ON "TrustedContact"("mobile");
