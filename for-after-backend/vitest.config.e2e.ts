import { defineConfig } from 'vitest/config';
import tsconfigPaths from 'vite-tsconfig-paths';

// Suites that boot the release workers (QueueWorkersModule / WorkerModule, Phase
// 17B) or produce release jobs. They share one database, and
// each release reconciler queues every due SCHEDULED message it finds at boot:
// a suite starting mid-test would release another suite's message from its own
// queues and email it through the 'disabled' provider. One file at a time.
const RELEASE_WORKER_SUITES = [
  'test/admin.e2e-spec.ts',
  'test/app.e2e-spec.ts',
  'test/dead-letters.e2e-spec.ts',
  'test/death-confirmations.e2e-spec.ts',
  'test/delivery-timeline.e2e-spec.ts',
  'test/death-evidence.e2e-spec.ts',
  'test/death-verification.e2e-spec.ts',
  'test/email-delivery.e2e-spec.ts',
  'test/error-boundary.e2e-spec.ts',
  'test/media.e2e-spec.ts',
  // Calls MediaCleanup.reconcile(), which scans every media table.
  'test/storage-lifecycle.e2e-spec.ts',
  'test/memory-to-message.e2e-spec.ts',
  'test/my-story-rich.e2e-spec.ts',
  'test/my-wishes-rich.e2e-spec.ts',
  'test/message-composition.e2e-spec.ts',
  'test/message-release.e2e-spec.ts',
  'test/message-schedules.e2e-spec.ts',
  'test/activity.e2e-spec.ts',
  'test/readiness.e2e-spec.ts',
  'test/attention.e2e-spec.ts',
  'test/recipient-portal.e2e-spec.ts',
  'test/recurring-schedules.e2e-spec.ts',
  // Phase 24: uses the production OTP limits, whose per-IP windows are
  // shared by every suite calling from loopback.
  'test/security-critical.e2e-spec.ts',
  'test/trusted-contact-portal.e2e-spec.ts',
  'test/trusted-contact-invitations.e2e-spec.ts',
  // PROD-001: raises only its own OTP per-IP limits, but the loopback counters are shared.
  'test/trusted-contact-decline.e2e-spec.ts',
  // Step 1 consent rules: same loopback OTP counters as the decline suite.
  'test/trusted-contact-consent.e2e-spec.ts',
  'test/worker-process.e2e-spec.ts',
  // EMAIL_PROVIDER=microsoft through AppModule + WorkerModule (stubbed Graph).
  'test/microsoft-email-wiring.e2e-spec.ts',
  // Notification centre broadcasts: one active broadcast run per database (by
  // design), so these two must never run at the same time.
  'test/announcement-broadcasts.e2e-spec.ts',
  'test/announcement-workflow.e2e-spec.ts',
  'test/announcement-pilot.e2e-spec.ts',
];

const EXCLUSIVE_SUITES = [
  'test/revision-fence-cutover.e2e-spec.ts',
  'test/announcement-audience.e2e-spec.ts',
  // BillingService.reconcileAccounts claims every billing account in the database.
  'test/stripe-reconciliation.e2e-spec.ts',
  // AfterDeathCancellationService.run claims every due cancellation request in the database.
  'test/after-death-policy.e2e-spec.ts',
  // Holds the database-wide backup fence: any suite purging bucket rows meanwhile would see its deletes deferred.
  'test/backup-fence.e2e-spec.ts',
];

export default defineConfig({
  plugins: [tsconfigPaths()],
  test: {
    globals: true,
    root: './',
    // Each file boots a real app (TS transform, PostgreSQL, Redis, BullMQ);
    // with 14 files in parallel the 10 s default hook timeout is too tight.
    hookTimeout: 60_000,
    testTimeout: 30_000,
    setupFiles: ['test/setup-e2e.ts'],
    // Keep test release jobs out of the dev server's queue (same local Redis).
    // Recipient OTP: a fixed dummy pepper (not a secret) and no console
    // delivery; tests capture codes with a fake delivery provider.
    env: {
      // Step 24: no email ever leaves a test run. Suites that check emails
      // override EmailProvider (or a delivery token) with a fake.
      EMAIL_PROVIDER: 'disabled',
      // No real SMS either, whatever .env holds (Twilio); suites fake SmsVerification.
      SMS_VERIFY_PROVIDER: 'disabled',
      EMAIL_QUEUE_NAME: 'test-email-delivery',
      EMAIL_RECONCILE_INTERVAL_SECONDS: '3600',
      RELEASE_QUEUE_NAME: 'test-message-release',
      RECIPIENT_OTP_PEPPER: 'e2e-test-pepper-not-a-real-secret-0000',
      TRUSTED_CONTACT_OTP_PEPPER: 'e2e-tc-test-pepper-not-a-real-secret-00',
      // Step 15: own queue; notices go through a fake provider in tests.
      DEATH_VERIFICATION_QUEUE_NAME: 'test-death-verification',
      // Step 16: a fixed, public test key (not a secret). Admin sign-in in
      // tests completes real TOTP via test/admin-sign-in.ts.
      ADMIN_TOTP_ENCRYPTION_KEY: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=',
      ADMIN_TOTP_VERIFY_IP_LIMIT: '10000',
      // Phase 12: no periodic media cleanup in tests. Suites share the dev
      // database and use a fake provider, which must never mark real rows'
      // files as deleted.
      MEDIA_CLEANUP_INTERVAL_SECONDS: '0',
      // Phase 17: no periodic ops-alert retries against the shared dev database.
      OPS_ALERT_RECONCILE_INTERVAL_SECONDS: '0',
      // Suites call BillingService.reconcileOpenCheckouts() themselves; a timer would touch other suites' attempts.
      BILLING_CHECKOUT_RECONCILE_INTERVAL_SECONDS: '0',
      // Phase 12B: suites that complete uploads override MalwareScanner with a
      // fake. Anything else reaches this closed port and fails closed.
      CLAMAV_HOST: '127.0.0.1',
      CLAMAV_PORT: '1',
      // The code-default upload limits, whatever .env says.
      MEDIA_PHOTO_MAX_BYTES: String(20 * 1024 * 1024),
      MEDIA_AUDIO_MAX_BYTES: String(25 * 1024 * 1024),
      MEDIA_VIDEO_MAX_BYTES: String(100 * 1024 * 1024),
      // General suites test behaviour other than billing: billing off, whatever
      // the developer .env says. Billing, trial, plan and Stripe suites enable it
      // explicitly (test/setup-e2e.ts refuses one that does not).
      BILLING_ENABLED: 'false',
      BILLING_REQUIRE_PLAN: 'false',
    },
    // Both projects run at the same time; only the release-worker suites are
    // serialised among themselves.
    projects: [
      {
        extends: true,
        test: {
          name: 'e2e',
          include: ['**/*.e2e-spec.ts'],
          exclude: ['**/node_modules/**', ...RELEASE_WORKER_SUITES, ...EXCLUSIVE_SUITES],
        },
      },
      {
        extends: true,
        test: {
          name: 'e2e-release-workers',
          include: RELEASE_WORKER_SUITES,
          fileParallelism: false,
        },
      },
      {
        // Whole-database by design, so nothing else may run beside them: the fence tool locks every fenced table
        // (deadlocking concurrent account deletes, PostgreSQL log 2026-12-13) and the audience review counts every
        // customer (a single-statement snapshot, so its totals hold; only another file's rows move the deltas).
        // groupOrder 1: starts once both projects above have finished.
        extends: true,
        test: {
          name: 'e2e-exclusive',
          include: EXCLUSIVE_SUITES,
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
