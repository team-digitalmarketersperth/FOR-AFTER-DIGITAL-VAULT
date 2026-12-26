import { expect, test } from '@playwright/test';
import { adminSignIn, db } from './death-helpers';
import { API, newAccount, registerViaApi } from './helpers';

// Task 24, local only, with a worker running (isolated console-email stack): a verified death does not stop a scheduled
// message; it is released at its own time. Staff see why another one is held. The case is seeded READY_FOR_REVIEW in the
// local database. Fictional people only; deleted afterwards.
const LOG = process.env.E2E_BACKEND_LOG;
test.skip(!LOG, 'Set E2E_BACKEND_LOG (isolated console-email API with a worker).');

test('verified death: the scheduled message is still shared; a held one shows staff the reason', async ({ browser }) => {
  test.setTimeout(180_000);
  const [customer, admin] = [newAccount(), newAccount()];
  try {
    const context = await browser.newContext();
    await registerViaApi(context.request, customer);
    await registerViaApi(context.request, admin);
    await db(`UPDATE "User" SET role = 'ADMIN' WHERE email = $1`, [admin.email]);
    expect((await context.request.post(`${API}/auth/login`, { data: { email: customer.email, password: customer.password } })).status()).toBe(200);
    const post = async (path: string, data: object) => {
      const res = await context.request.post(`${API}${path}`, { data });
      expect(res.ok(), `${path} → ${res.status()}`).toBe(true);
      return (await res.json()).id as string;
    };
    const rita = await post('/recipients', { firstName: 'Rita' }); // no contact details: no release email exists
    const schedule = async (title: string) => {
      const id = await post('/messages', { title, textContent: 'Fictional.', recipientIds: [rita] });
      await context.request.post(`${API}/messages/${id}/schedule`, { data: { triggerType: 'FIXED_DATE', scheduledFor: '2031-06-01T00:00:00Z' } });
      return id;
    };
    const [going, held] = [await schedule('Goes out'), await schedule('Held')];
    const [owner] = await db<{ id: string }>(`SELECT id FROM "User" WHERE email = $1`, [customer.email]);
    const past = new Date(Date.now() - 24 * 3_600_000); // a day: pg writes a Date in local time
    const [contact] = await db<{ id: string }>(
      `INSERT INTO "TrustedContact" (id, "ownerUserId", "firstName", email, "updatedAt") VALUES (gen_random_uuid(), $1, 'Tess', $2, now()) RETURNING id`,
      [owner.id, `e2e-tc-${Date.now()}@example.com`],
    );
    const [kase] = await db<{ id: string }>(
      `INSERT INTO "DeathVerificationCase" (id, "ownerUserId", status, "safetyNoticeSentAt", "safeguardStartedAt", "safeguardEndsAt", "requiredConfirmations", "updatedAt")
       VALUES (gen_random_uuid(), $1, 'READY_FOR_REVIEW', $2, $2, $2, 1, now()) RETURNING id`,
      [owner.id, past],
    );
    await db(
      `INSERT INTO "DeathReport" (id, "deathVerificationCaseId", "reportedByTrustedContactId", "reporterFirstNameSnapshot", "reporterEmailNormalized")
       VALUES (gen_random_uuid(), $1, $2, 'Tess', 'tess@example.com')`,
      [kase.id, contact.id],
    );

    const page = await adminSignIn(browser, admin.email, admin.password);
    await page.goto(`/admin/death-verifications/${kase.id}`);
    await page.getByRole('button', { name: 'Verify death…' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('shared at their own times while the subscription lasts');
    await dialog.getByLabel('Date', { exact: true }).fill('2026-10-01');
    await dialog.getByLabel('Time', { exact: true }).fill('09:00');
    await dialog.getByRole('checkbox').check();
    await dialog.getByRole('button', { name: 'Verify death' }).click();
    await expect(page.getByText('Verified', { exact: true }).first()).toBeVisible();

    // Its time comes: the worker releases it although the death is verified.
    await db(`UPDATE "MessageSchedule" SET "releaseBlockedAt" = now(), "releaseBlockedReason" = 'RELEASE_FAILED' WHERE "messageId" = $1`, [held]);
    await db(`UPDATE "MessageSchedule" SET "scheduledFor" = $2 WHERE "messageId" = ANY($1)`, [[going, held], past]);
    const status = async (id: string) => (await db<{ status: string }>(`SELECT status FROM "Message" WHERE id = $1`, [id]))[0].status;
    await expect.poll(() => status(going), { timeout: 90_000 }).toBe('RELEASED');
    expect(await status(held)).toBe('SCHEDULED');

    await page.goto(`/admin/releases/${held}`);
    await expect(page.getByText(/^Held for review: it kept failing for a day/)).toBeVisible();
    await page.goto('/admin/releases?pastDue=true');
    await expect(page.getByText(/^Held for review: it kept failing for a day/).first()).toBeVisible();
  } finally {
    await db(`DELETE FROM "User" WHERE email = ANY($1)`, [[customer.email, admin.email]]);
  }
});
