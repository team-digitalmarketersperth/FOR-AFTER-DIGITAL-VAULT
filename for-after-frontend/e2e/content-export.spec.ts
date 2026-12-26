import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { db } from './death-helpers';
import { API, newAccount, registerViaApi } from './helpers';

// Task 24, local only: "Download your content" on Your plan. What the ZIP holds, other accounts, expiry and limits:
// backend test/content-export.e2e-spec.ts. Fictional account; deleted afterwards.
test.skip(!process.env.E2E_BACKEND_LOG, 'Set E2E_BACKEND_LOG (isolated console-email API).');

test('the owner downloads their content; the message stays exactly as it was', async ({ browser }) => {
  const customer = newAccount();
  const context = await browser.newContext({ acceptDownloads: true });
  try {
    await registerViaApi(context.request, customer);
    expect((await context.request.post(`${API}/auth/login`, { data: { email: customer.email, password: customer.password } })).status()).toBe(200);
    const create = async (path: string, data: object) => (await (await context.request.post(`${API}${path}`, { data })).json()).id as string;
    const rita = await create('/recipients', { firstName: 'Rita' });
    const id = await create('/messages', { title: 'For Rita', textContent: 'Fictional.', recipientIds: [rita] });
    await context.request.post(`${API}/messages/${id}/schedule`, { data: { triggerType: 'FIXED_DATE', scheduledFor: '2031-06-01T00:00:00Z' } });
    const state = () => db(`SELECT m.*, s."scheduledFor", s."releaseBlockedReason" FROM "Message" m JOIN "MessageSchedule" s ON s."messageId" = m.id WHERE m.id = $1`, [id]);
    const before = await state();

    const page = await context.newPage();
    await page.goto('/settings/plan');
    const card = page.locator('section', { has: page.getByRole('heading', { name: 'Download your content' }) }).last();
    await card.getByRole('button', { name: 'Prepare download' }).click();
    await expect(card.getByText(/^Ready until/)).toBeVisible();
    const [download] = await Promise.all([page.waitForEvent('download'), card.getByRole('button', { name: 'Download your content' }).click()]);
    expect(download.suggestedFilename()).toMatch(/^for-after-content-\d{4}-\d\d-\d\d-part-1-of-1\.zip$/);
    const zip = fs.readFileSync((await download.path())!);
    expect(zip.subarray(0, 2).toString()).toBe('PK');
    expect(zip.includes('READ-ME-FIRST.txt')).toBe(true);
    await expect(card.getByText(/^Sent /)).toBeVisible({ timeout: 15_000 });
    expect(page.url()).toMatch(/\/settings\/plan$/);
    expect(await state()).toEqual(before);
    if (process.env.E2E_SHOTS) {
      for (const width of [1440, 820, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await card.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${process.env.E2E_SHOTS}/export-${width}.png` });
      }
    }
  } finally {
    await db(`DELETE FROM "User" WHERE email = $1`, [customer.email]);
  }
});
