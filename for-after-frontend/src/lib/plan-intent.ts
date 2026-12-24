import type { CheckoutOption, PaidTier, PlanKey } from '@/lib/api/billing';

/**
 * What a visitor picked on the marketing site (?plan=premium|complete&interval=monthly|annual, or ?plan=trial, on
 * /register or /login), kept in this browser until they sign in, so the email-verification tab still finds it. The
 * newest choice replaces an older one. Only allowlisted values are stored and only fixed paths are ever built from
 * them: never a URL, price or redirect from the query. Checkout and the trial still need the customer's click, and
 * the server still decides the price and trial eligibility.
 */
const KEY = 'for-after:plan-intent';
const KEEP_MS = 7 * 86_400_000;
const TIERS: Record<string, PaidTier> = { premium: 'PREMIUM', complete: 'COMPLETE' };
const INTERVALS: readonly PlanKey[] = ['monthly', 'annual'];

export function parsePlanIntent(params: URLSearchParams): CheckoutOption | null {
  const tier = TIERS[params.get('plan')?.toLowerCase() ?? ''];
  const interval = params.get('interval')?.toLowerCase() ?? 'monthly';
  return tier && (INTERVALS as readonly string[]).includes(interval) ? { tier, interval: interval as PlanKey } : null;
}

export const planChoicePath = ({ tier, interval }: CheckoutOption) =>
  `/settings/plan/choose?plan=${tier.toLowerCase()}&interval=${interval}`;

export function rememberPlanIntent(search: string, now = Date.now()) {
  const params = new URLSearchParams(search);
  const intent = params.get('plan')?.toLowerCase() === 'trial' ? { tier: 'FREE_TRIAL' } : parsePlanIntent(params);
  if (!intent) return;
  try { localStorage.setItem(KEY, JSON.stringify({ ...intent, at: now })); } catch { /* storage off: plain sign-in */ }
}

/** Sign-in that returns to the plan page. A fixed marker, never a path from the query. */
export const SIGN_IN_FOR_PLAN = '/login?to=plan';
export const planReturn = () => (new URLSearchParams(window.location.search).get('to') === 'plan' ? '/settings/plan' : null);

/** The chosen action's path once, then forgotten; null when nothing valid and recent was kept. */
export function takePlanIntent(now = Date.now()): string | null {
  try {
    const raw = localStorage.getItem(KEY);
    localStorage.removeItem(KEY);
    const kept = raw ? (JSON.parse(raw) as { tier?: string; interval?: string; at?: number }) : null;
    if (!kept || typeof kept.at !== 'number' || now - kept.at > KEEP_MS || kept.at > now) return null;
    if (kept.tier === 'FREE_TRIAL') return '/settings/plan'; // offers the trial to eligible accounts only
    const intent = parsePlanIntent(new URLSearchParams({ plan: String(kept.tier), interval: String(kept.interval) }));
    return intent && planChoicePath(intent);
  } catch {
    return null;
  }
}
