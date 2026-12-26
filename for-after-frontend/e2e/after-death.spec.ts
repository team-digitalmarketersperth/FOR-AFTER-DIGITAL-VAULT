import { expect, test } from '@playwright/test';
import { adminSignIn, db } from './death-helpers';
import { API, newAccount, registerViaApi } from './helpers';

// Task 24, local only, with a worker running (isolated console-email stack): a verified death does not stop a scheduled
// message; it is released at its own time. Staff see why another one is held, and an approved request stops a third. The case is seeded READY_FOR_REVIEW in the
// local database. Fictional people only; deleted afterwards.
const LOG = process.env.E2E_BACKEND_LOG;
test.skip(!LOG, 'Set E2E_BACKEND_LOG (isolated console-email API with a worker).');

test('verified death: nothing goes out by itself; the due message is shared, a held and a stopped one are not', async ({ browser }) => {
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
    const [going, held, stopped] = [await schedule('Goes out'), await schedule('Held'), await schedule('Stopped')];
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
    await expect(dialog).toContainText('shared at their own times while the plan is paid for');
    await dialog.getByLabel('Date', { exact: true }).fill('2026-10-01');
    await dialog.getByLabel('Time', { exact: true }).fill('09:00');
    await dialog.getByRole('checkbox').check();
    await dialog.getByRole('button', { name: 'Verify death' }).click();
    await expect(page.getByText('Verified', { exact: true }).first()).toBeVisible();

    const status = async (id: string) => (await db<{ status: string }>(`SELECT status FROM "Message" WHERE id = $1`, [id]))[0].status;
    // The case record: an ordinary admin can't approve a renewal; closing the account is only recorded.
    const panel = page.locator('section', { has: page.getByRole('heading', { name: 'After the verification' }) }).last();
    await expect(panel.getByText('Being put on hold')).toBeVisible();
    await expect(panel.getByText('Shown to super admins only')).toBeVisible();
    await panel.getByLabel('What happened').selectOption('RENEWAL');
    await panel.getByLabel('Decision').selectOption('APPROVED');
    await expect(panel.getByText(/Only a super admin can approve a renewal/)).toBeVisible();
    const approve = async (kind: string, note: string, messageId?: string) => {
      await panel.getByLabel('What happened').selectOption(kind);
      if (messageId) await panel.getByLabel('Message').selectOption(messageId);
      await panel.getByLabel('Decision').selectOption('APPROVED');
      await panel.getByLabel('Who asked').selectOption('EXECUTOR');
      await panel.getByLabel('Note').fill(note);
      await expect(panel.getByRole('button', { name: 'Save to the record' })).toBeDisabled(); // nothing verified yet
      for (const box of await panel.getByRole('checkbox').all()) await box.check();
      await panel.getByRole('button', { name: 'Save to the record' }).click();
      await expect(panel.getByRole('listitem').filter({ hasText: note })).toBeVisible();
    };
    await approve('ACCOUNT_CLOSURE', 'Fictional: asked to close the account.');
    await approve('STOP_DELIVERY', 'Fictional: asked to stop one message.', stopped);
    if (process.env.E2E_SHOTS) {
      for (const width of [1440, 820, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.screenshot({ path: `${process.env.E2E_SHOTS}/case-${width}.png`, fullPage: true });
      }
      await page.setViewportSize({ width: 1280, height: 720 });
    }
    // The verification and the record themselves shared nothing.
    expect([await status(going), await status(held), await status(stopped)]).toEqual(['SCHEDULED', 'SCHEDULED', 'SCHEDULED']);

    // Its time comes: the worker releases it although the death is verified.
    await db(`UPDATE "MessageSchedule" SET "releaseBlockedAt" = now(), "releaseBlockedReason" = 'RELEASE_FAILED' WHERE "messageId" = $1`, [held]);
    await db(`UPDATE "MessageSchedule" SET "scheduledFor" = $2 WHERE "messageId" = ANY($1)`, [[going, held, stopped], past]);
    await expect.poll(() => status(going), { timeout: 90_000 }).toBe('RELEASED');
    expect([await status(held), await status(stopped)]).toEqual(['SCHEDULED', 'SCHEDULED']);

    await page.goto(`/admin/releases/${held}`);
    await expect(page.getByText(/^Held for review: it kept failing for a day/)).toBeVisible();
    await page.goto('/admin/releases?pastDue=true');
    await expect(page.getByText(/^Held for review: it kept failing for a day/).first()).toBeVisible();
  } finally {
    await db(`DELETE FROM "User" WHERE email = ANY($1)`, [[customer.email, admin.email]]);
  }
});
