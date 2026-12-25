import fs from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { API, emailFromLog, newAccount, signIn, type Account } from './helpers';

// Website choice → registration → emailed link → sign-in → the chosen action. Nothing here starts a trial or a Checkout:
// any such request fails the test. Needs an API with console email (E2E_BACKEND_LOG); run it with billing on (synthetic
// STRIPE_* test settings) and off. Registering and signing in are limited to 5 a minute, so the groups wait.
const CHOICES = [
  { name: 'trial', query: 'plan=trial', path: '/settings/plan' },
  { name: 'Premium monthly', query: 'plan=premium&interval=monthly', tier: 'Premium', interval: 'Monthly' },
  { name: 'Premium annual', query: 'plan=premium&interval=annual', tier: 'Premium', interval: 'Annual' },
  { name: 'Complete monthly', query: 'plan=complete&interval=monthly', tier: 'Complete', interval: 'Monthly' },
  { name: 'Complete annual', query: 'plan=complete&interval=annual', tier: 'Complete', interval: 'Annual' },
].map((c) => ({ ...c, path: c.path ?? `/settings/plan/choose?${c.query}` }));
type Choice = (typeof CHOICES)[number];
const [TRIAL, PREMIUM_MONTHLY, , , COMPLETE_ANNUAL] = CHOICES;

const LOG = process.env.E2E_BACKEND_LOG ?? '';
const accounts: Account[] = [];
const nextMinute = () => new Promise((r) => setTimeout(r, 62_000));
const signOut = (page: Page) => page.context().clearCookies();

test.describe.configure({ mode: 'serial' });
// Every tab of the browser, including the one the emailed link opens.
let started: string[] = [];
const watch = (context: BrowserContext) =>
  context.route(/\/billing\/(trial|checkout|portal)$/, (route) => {
    started.push(`${route.request().method()} ${route.request().url()}`);
    return route.abort();
  });
test.beforeAll(nextMinute); // other specs may have used this minute's registrations
test.beforeEach(async ({ context }) => {
  expect(LOG, 'Set E2E_BACKEND_LOG').toBeTruthy();
  started = [];
  await watch(context);
});
test.afterEach(() => expect(started, 'A website choice must never start a trial, Checkout or portal by itself').toEqual([]));

async function register(page: Page, account: Account) {
  await page.getByLabel('First name').fill(account.firstName);
  await page.getByLabel('Last name').fill(account.lastName);
  await page.getByLabel('Email').fill(account.email);
  await page.getByLabel('Password', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/\/login\?registered=1$/);
}

/** Opens the emailed link in a second tab of the same browser, as a customer does, and carries on there. */
async function verifyInNewTab(page: Page, account: Account, from: number) {
  const token = (await emailFromLog(LOG, 'verify-email', account.email, from)).match(/token=([A-Za-z0-9_-]{43})/)?.[1];
  const tab = await page.context().newPage();
  await tab.goto(`/verify-email?token=${token}`);
  await tab.getByRole('link', { name: 'Continue to For After' }).click();
  await expect(tab).toHaveURL(/\/login$/);
  return tab;
}

/** The final page and what it offers, checked against what the server says this account may do. */
async function expectAction(page: Page, choice: Choice) {
  await expect.poll(() => new URL(page.url()).pathname + new URL(page.url()).search).toBe(choice.path);
  // Stays there: no late second redirect.
  await page.waitForTimeout(1500);
  expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(choice.path);
  const billing = await (await page.request.get(`${API}/billing`)).json();
  expect(billing.trial).toBeNull();
  expect(billing.subscription).toBeNull();
  expect(billing.hasAccess, 'the URL grants nothing').toBe(false);
  const main = page.getByRole('main');
  if (!billing.enabled) {
    await expect(main.getByText(/aren’t available right now/)).toBeVisible();
    await expect(main.getByRole('button', { name: /trial|checkout/i })).toHaveCount(0);
  } else if (choice === TRIAL) {
    expect(billing.trialEligible).toBe(true);
    await expect(main.getByRole('button', { name: 'Start free trial' })).toBeEnabled();
  } else {
    const card = main.getByRole('listitem').filter({ hasText: 'The plan you chose on our website.' });
    await expect(card).toHaveCount(1);
    await expect(card.getByRole('heading')).toContainText(choice.tier!);
    await expect(card.getByRole('radio', { name: choice.interval })).toBeChecked();
  }
  expect(await page.evaluate(() => localStorage.getItem('for-after:plan-intent'))).toBeNull();
}

for (const choice of CHOICES) {
  test(`new customer: ${choice.name}`, async ({ page }) => {
    const account = newAccount();
    const from = fs.statSync(LOG).size;
    await page.goto(`/register?${choice.query}`);
    await register(page, account);
    const tab = await verifyInNewTab(page, account, from);
    await signIn(tab, account);
    await expectAction(tab, choice);
    await tab.reload();
    await expectAction(tab, choice);
    accounts.push(account);
  });
}

test('existing verified customer: sign-in from the website link, with an older choice replaced', async ({ page }) => {
  test.setTimeout(240_000);
  await nextMinute();
  for (const [stale, fresh, i] of [
    [COMPLETE_ANNUAL, TRIAL, 0],
    [TRIAL, PREMIUM_MONTHLY, 1],
    [PREMIUM_MONTHLY, COMPLETE_ANNUAL, 2],
  ] as const) {
    await page.goto(`/register?${stale.query}`);
    await expect(page.getByLabel('First name')).toBeVisible();
    await page.goto(`/register?${fresh.query}`);
    await page.getByRole('main').getByRole('link', { name: 'Sign in' }).click();
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible(); // both pages have an Email field
    await signIn(page, accounts[i]);
    await expectAction(page, fresh);
    await signOut(page);
  }
  // Used once: the next plain sign-in is the ordinary one. An unknown choice is ignored.
  await page.goto('/login?plan=gold&next=https://evil.example');
  await signIn(page, accounts[3]);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.waitForTimeout(1500);
  await expect(page).toHaveURL(/\/dashboard$/);
});

test('already signed in: every website link opens its action without another sign-in; Back is safe', async ({ page }) => {
  test.setTimeout(240_000);
  await nextMinute();
  await page.goto('/login');
  await signIn(page, accounts[4]);
  await expect(page).toHaveURL(/\/dashboard$/);
  for (const choice of CHOICES) {
    await page.goto(`/register?${choice.query}`);
    await expectAction(page, choice);
  }
  await page.goBack();
  await expectAction(page, CHOICES[3]);
});

test('unverified customer verifies first; an expired choice is forgotten; another browser starts at the dashboard', async ({ page, browser }) => {
  test.setTimeout(240_000);
  await nextMinute();
  const account = newAccount();
  const start = fs.statSync(LOG).size;
  await page.goto('/register');
  await register(page, account);
  await emailFromLog(LOG, 'verify-email', account.email, start);
  // Comes back later from the website, still unverified: refused, and that refusal emails a new link.
  const from = fs.statSync(LOG).size;
  await page.goto(`/login?${TRIAL.query}`);
  await signIn(page, account);
  await expect(page.getByRole('alert').filter({ hasText: 'Invalid email or password.' })).toBeVisible();
  expect((await page.request.get(`${API}/auth/me`)).status()).toBe(401);
  const tab = await verifyInNewTab(page, account, from);
  await signIn(tab, account);
  await expectAction(tab, TRIAL);
  await signOut(tab);

  await tab.goto(`/register?${COMPLETE_ANNUAL.query}`);
  await expect(tab.getByLabel('First name')).toBeVisible();
  await tab.evaluate(() => {
    const key = 'for-after:plan-intent';
    localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)!), at: Date.now() - 8 * 86_400_000 }));
  });
  await tab.goto('/login');
  await signIn(tab, account);
  await expect(tab).toHaveURL(/\/dashboard$/);

  // Another browser has no choice to restore: the dashboard, with the way to the plan page.
  const other = await browser.newContext();
  await watch(other);
  const elsewhere = await other.newPage();
  await elsewhere.goto(new URL('/login', page.url()).href);
  await signIn(elsewhere, account);
  await expect(elsewhere).toHaveURL(/\/dashboard$/);
  await expect(elsewhere.locator('a[href^="/settings/plan"]').first()).toBeVisible();
  await other.close();
});
