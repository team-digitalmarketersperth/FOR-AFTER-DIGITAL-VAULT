import { expect, test } from '@playwright/test';
import { API } from './helpers';

// After-death policy: the notice before every purchase. Needs an API with billing on and synthetic test prices (never a
// real Stripe key). Stripe is never reached: the one accepted request is answered in the browser, and the API refuses
// the others before it would call Stripe. That the acceptance is stored: backend test/after-death-policy.e2e-spec.ts.
test.use({ storageState: 'e2e/.auth/a.json' });

test('Checkout: the after-death notice is shown, starts unticked and must be accepted', async ({ page }) => {
  const billing = await (await page.request.get(`${API}/billing`)).json();
  test.skip(!billing.checkoutOptions?.length, 'Start the API with BILLING_ENABLED=true and synthetic STRIPE_* test settings.');
  const sent: Record<string, unknown>[] = [];
  await page.route('**/billing/checkout', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    sent.push(route.request().postDataJSON());
    await route.fulfill({
      status: 503,
      headers: { 'access-control-allow-origin': new URL(page.url()).origin, 'access-control-allow-credentials': 'true' },
      json: { statusCode: 503, message: 'Stopped by the test.' },
    });
  });

  await page.goto('/settings/plan/choose');
  const notice = page.getByRole('region', { name: 'After-death cancellation and scheduled messages' });
  await expect(notice).toContainText(
    'If an authorised For After administrator verifies your death, your subscription will be scheduled to end at the close of your current paid billing period and will not renew.',
  );
  await expect(notice).toContainText(
    'Any scheduled messages that have not already been released will not be released after verification, even during the remaining paid period.',
  );
  const box = notice.getByRole('checkbox', { name: /^I understand that if an authorised For After administrator verifies my death/ });
  await expect(box).not.toBeChecked();
  // The notice comes before every way to buy, and none works until it is accepted.
  const buy = page.getByRole('main').getByRole('listitem').getByRole('button');
  const count = await buy.count();
  expect(count).toBeGreaterThan(0);
  expect((await notice.boundingBox())!.y).toBeLessThan((await buy.first().boundingBox())!.y);
  for (let i = 0; i < count; i++) await expect(buy.nth(i)).toBeDisabled();
  await expect(page.getByText('Tick the after-death notice above to continue.').first()).toBeVisible();

  await box.check();
  for (let i = 0; i < count; i++) await expect(buy.nth(i)).toBeEnabled();
  await box.uncheck();
  await expect(buy.first()).toBeDisabled();
  expect(sent).toEqual([]);
  await box.check();
  await buy.first().click();
  await expect.poll(() => sent).toEqual([{ ...billing.checkoutOptions[0], afterDeathPolicyVersion: '2026-12-23' }]);

  // A new visit asks again.
  await page.reload();
  await expect(box).not.toBeChecked();
});

test('Checkout: the API refuses a purchase without the current notice', async ({ page }) => {
  for (const extra of [{}, { afterDeathPolicyVersion: '' }, { afterDeathPolicyVersion: '2020-01-01' }, { afterDeathPolicyVersion: true }]) {
    const res = await page.request.post(`${API}/billing/checkout`, { data: { tier: 'PREMIUM', interval: 'monthly', ...extra } });
    expect(res.status(), JSON.stringify(extra)).toBe(400);
    expect(JSON.stringify(await res.json())).toMatch(/after-death/i);
  }
});
