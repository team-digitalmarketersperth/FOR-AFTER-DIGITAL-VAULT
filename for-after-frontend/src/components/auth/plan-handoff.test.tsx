import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rememberPlanIntent } from '@/lib/plan-intent';
import { customer, json, renderWithClient, routeFetch, router } from '@/test/utils';
import { GuestGate } from './auth-gates';
import { LoginForm } from './login-form';

vi.mock('next/navigation', () => ({ useRouter: () => router, usePathname: () => window.location.pathname }));

// The sign-in page as it really renders: the form inside its gate. Both know where sign-in leads.
describe('website choice → sign-in → selected action', () => {
  beforeEach(() => {
    localStorage.clear();
    window.history.replaceState(null, '', '/login?registered=1');
  });
  afterEach(() => window.history.replaceState(null, '', '/'));

  it.each([
    ['?plan=trial', '/settings/plan'],
    ['?plan=premium&interval=monthly', '/settings/plan/choose?plan=premium&interval=monthly'],
    ['?plan=premium&interval=annual', '/settings/plan/choose?plan=premium&interval=annual'],
    ['?plan=complete&interval=monthly', '/settings/plan/choose?plan=complete&interval=monthly'],
    ['?plan=complete&interval=annual', '/settings/plan/choose?plan=complete&interval=annual'],
    ['', '/dashboard'],
  ])('%s ends at %s', async (search, path) => {
    rememberPlanIntent(search);
    let signedIn = false;
    routeFetch({
      'GET /auth/me': () => (signedIn ? json(200, customer) : json(401, { statusCode: 401, message: 'Unauthorized' })),
      'POST /auth/login': () => {
        signedIn = true;
        return json(200, customer);
      },
    });
    renderWithClient(
      <GuestGate>
        <LoginForm />
      </GuestGate>,
    );
    await userEvent.type(await screen.findByLabelText('Email'), 'ada@example.com');
    await userEvent.type(screen.getByLabelText('Password'), 'correct horse battery');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(screen.queryByLabelText('Email')).not.toBeInTheDocument());
    await act(() => new Promise((r) => setTimeout(r, 50)));
    // The last replace is where the browser ends up.
    expect(router.replace.mock.calls.at(-1)).toEqual([path]);
    expect(localStorage.getItem('for-after:plan-intent')).toBeNull();
  });
});
