import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { API, json, mockFetch, renderWithClient, router } from '@/test/utils';
import { RegisterForm } from './register-form';

vi.mock('next/navigation', () => ({ useRouter: () => router }));

async function fill(password = 'a long enough phrase') {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText('First name'), ' Ada ');
  await user.type(screen.getByLabelText('Last name'), 'Lovelace');
  await user.type(screen.getByLabelText('Email'), 'ada@example.com');
  await user.type(screen.getByLabelText('Password'), password);
  await user.click(screen.getByRole('button', { name: 'Create account' }));
}

describe('RegisterForm', () => {
  beforeEach(() => renderWithClient(<RegisterForm />));

  it('shows the real backend password rule as a hint', () => {
    expect(screen.getByLabelText('Password')).toHaveAccessibleDescription(
      'At least 12 characters. A short phrase works well.',
    );
  });

  it('validates required fields and password length before calling the API', async () => {
    const fetchMock = mockFetch();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText('Enter your first name.')).toBeInTheDocument();
    expect(screen.getByText('Enter your last name.')).toBeInTheDocument();
    expect(screen.getByText('Enter your email address.')).toBeInTheDocument();

    await user.type(screen.getByLabelText('Password'), 'short');
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText('Password must be at least 12 characters.')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends exactly the RegisterDto fields, then goes to sign-in (no auto-login)', async () => {
    // PROD-006: 202 with one message for new and existing emails alike.
    const fetchMock = mockFetch(json(202, { message: 'Check your email to finish setting up your account.' }));
    await fill();
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/login?registered=1'));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${API}/auth/register`);
    expect(JSON.parse(String(init?.body))).toEqual({
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.com',
      password: 'a long enough phrase',
      productNews: false,
      productNewsWording: 'product-news-v2',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('marketing consent is optional, never pre-ticked, and sent as true only when the person ticks it', async () => {
    const fetchMock = mockFetch(json(202, { message: 'Check your email to finish setting up your account.' }));
    const box = screen.getByRole('checkbox', { name: /Email me news, product updates and offers from For After/ });
    expect(box).not.toBeChecked();
    expect(box).not.toBeRequired();
    // The exact text of product-news-v2, the version sent with the tick.
    expect(box).toHaveAccessibleName(/^Email me news, product updates and offers from For After/);
    expect(box).toHaveAccessibleDescription('Optional. You can turn this off in Account settings or unsubscribe from any of these emails.');
    await userEvent.click(box);
    await fill();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ productNews: true, productNewsWording: 'product-news-v2' });
  });

  it('links to the live Terms and Privacy Policy without asking for acceptance, and keeps the form open', () => {
    for (const [name, href] of [
      [/^Terms and Conditions/, 'https://forafter.com.au/terms-conditions/'],
      [/^Privacy Policy/, 'https://forafter.com.au/privacy-policy/'],
    ] as const) {
      const link = screen.getByRole('link', { name });
      expect(link).toHaveAttribute('href', href);
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    }
    expect(screen.getAllByRole('checkbox')).toHaveLength(1); // marketing only
    expect(screen.queryByText(/agree/i)).not.toBeInTheDocument();
  });

  it('a refused request (rate limit) shows the friendly limit message and stays on the form', async () => {
    mockFetch(json(429, { statusCode: 429, message: 'Too many requests. Please try again later.' }));
    await fill();
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many attempts. Please try again shortly.');
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('lists backend validation messages', async () => {
    mockFetch(json(400, { statusCode: 400, message: ['email must be an email', 'password is too weak'] }));
    await fill();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('email must be an email');
    expect(alert).toHaveTextContent('password is too weak');
  });
});
