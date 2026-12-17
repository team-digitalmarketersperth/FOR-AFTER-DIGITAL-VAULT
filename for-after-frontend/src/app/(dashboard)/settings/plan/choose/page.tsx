import { ChoosePlanPage } from '@/components/account/plan';
import { parsePlanIntent } from '@/lib/plan-intent';

export const metadata = { title: 'Choose a plan' };

// Authenticated purchase route (Updated Plans Step 8). Checkout returns to /settings/plan, which waits for the server.
// ?plan=&interval= (allowlisted) only preselects an option: the customer still chooses and the server sets the price.
export default async function Page({ searchParams }: PageProps<'/settings/plan/choose'>) {
  const { plan, interval } = await searchParams;
  const one = (v: string | string[] | undefined) => (typeof v === 'string' ? v : '');
  return <ChoosePlanPage intent={parsePlanIntent(new URLSearchParams({ plan: one(plan), interval: one(interval) || 'monthly' }))} />;
}
