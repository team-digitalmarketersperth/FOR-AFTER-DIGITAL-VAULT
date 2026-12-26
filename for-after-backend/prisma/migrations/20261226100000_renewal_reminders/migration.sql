-- Task 24: renewal reminders 3 days and 1 day before a subscription renews. Additive.
ALTER TYPE "BillingNoticeKind" ADD VALUE 'RENEWAL_REMINDER_3_DAYS';
ALTER TYPE "BillingNoticeKind" ADD VALUE 'RENEWAL_REMINDER_1_DAY';
