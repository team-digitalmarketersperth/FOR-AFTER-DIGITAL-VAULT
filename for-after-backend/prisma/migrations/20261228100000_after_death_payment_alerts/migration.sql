-- Task 26: which paid renewals staff were already told about after a verified death. Additive.
ALTER TABLE "AfterDeathCancellation" ADD COLUMN "alertedPaymentIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
