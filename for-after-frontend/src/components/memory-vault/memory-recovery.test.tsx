import { onlineManager } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoginForm } from '@/components/auth/login-form';
import { localDraftKey, readLocalDraft, writeLocalDraft } from '@/lib/local-drafts';
import { queryKeys, resetPrivateCache } from '@/lib/query/query-client';
import { BILLING_OFF, customer, json, renderWithClient, routeFetch, router } from '@/test/utils';
import { EditMemory, MemoryDetail, NewMemory } from './memories';

vi.mock('next/navigation', () => ({ useRouter: () => router, usePathname: () => '/memory-vault/v1/edit' }));

// The reported loss: the session ends while a memory is being edited, Save is answered 401, the sign-in redirect
// unmounts the form, and the words were gone. Now this tab keeps a copy for this account and this memory only.
const memory = { id: 'v1', title: 'Nana’s roast', category: 'RECIPES', textContent: 'Low and slow.', privateNote: null, tags: [{ id: 't1', name: 'Family' }], revision: 3, createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z' };
const KEY = localDraftKey(customer.id, 'MEMORY', 'v1');
const EDIT = 'Low and slow — four hours.\n\n  Gravy from the tray 🍖  ';
const expired = () => json(401, { statusCode: 401, message: 'Unauthorized' });
const routes = (extra: Parameters<typeof routeFetch>[0] = {}) =>
  routeFetch({
    'GET /auth/me': json(200, customer),
    'GET /billing': json(200, BILLING_OFF),
    'GET /memory-vault/v1': json(200, memory),
    'GET /memory-vault/tags': json(200, []),
    ...extra,
  });
const kept = () => Object.keys(sessionStorage).filter((k) => k.startsWith('for-after:unsaved:'));

async function editAndSave() {
  const box = await screen.findByLabelText(/^The memory/);
  await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Nana’s roast'));
  await userEvent.clear(box);
  await userEvent.click(box);
  await userEvent.paste(EDIT);
  await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
}

beforeEach(() => {
  router.replace.mockClear();
  router.push.mockClear();
});
afterEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
  onlineManager.setOnline(true);
});

describe('Memory Vault: edit survives an expired session', () => {
  it('Save answered 401 keeps the exact words for this account and memory; re-opening offers them; nothing is sent until Save', async () => {
    const api = routes({ 'PATCH /memory-vault/v1': expired });
    const first = renderWithClient(<EditMemory id="v1" />);
    await editAndSave();
    await waitFor(() => expect(api.called('PATCH', '/memory-vault/v1')).toHaveLength(1));
    // The expiry is recorded for sign-in (this account, this page), and the copy is kept (old code: nothing kept).
    await waitFor(() => expect(first.queryClient.getQueryData(queryKeys.sessionEnded)).toEqual({ userId: customer.id, path: expect.any(String) }));
    const copy = readLocalDraft<Record<string, unknown>>(KEY);
    expect(copy?.payload).toEqual({ title: 'Nana’s roast', category: 'RECIPES', textContent: EDIT, privateNote: '', tags: ['Family'], baseRevision: 3 });
    // Words only: no credentials, tokens, links or files.
    expect(JSON.stringify(copy)).not.toMatch(/password|token|https?:|cookie/i);
    first.unmount();

    // Signed in again as the same account: the copy is offered, never restored or submitted by itself.
    const again = routes({ 'PATCH /memory-vault/v1': json(200, { ...memory, textContent: EDIT, revision: 4 }) });
    renderWithClient(<EditMemory id="v1" />);
    const notice = await screen.findByRole('region', { name: 'Unsaved changes found' });
    expect(within(notice).getByText('Not saved to your account.')).toBeInTheDocument();
    expect(screen.getByLabelText(/^The memory/)).toHaveValue('Low and slow.');
    await userEvent.click(within(notice).getByRole('button', { name: 'Restore changes' }));
    expect(screen.getByLabelText(/^The memory/)).toHaveValue(EDIT);
    await new Promise((r) => setTimeout(r, 200));
    expect(again.called('PATCH', '/memory-vault/v1')).toHaveLength(0);
    expect(kept()).toEqual([KEY]); // restored, not yet saved
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(again.called('PATCH', '/memory-vault/v1')).toHaveLength(1));
    expect(again.called('PATCH', '/memory-vault/v1')[0].body).toMatchObject({ textContent: EDIT, baseRevision: 3 });
    await waitFor(() => expect(kept()).toEqual([]));
  });

  it('Discard removes the copy and sends nothing', async () => {
    writeLocalDraft(KEY, { ...memory, privateNote: '', tags: ['Family'], textContent: EDIT, baseRevision: 3 });
    const api = routes();
    renderWithClient(<EditMemory id="v1" />);
    await userEvent.click(within(await screen.findByRole('region', { name: 'Unsaved changes found' })).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(kept()).toEqual([]));
    expect(api.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('a copy from an older revision is shown but cannot be restored over the newer save', async () => {
    writeLocalDraft(KEY, { title: 'Nana’s roast', category: 'RECIPES', textContent: EDIT, privateNote: '', tags: ['Family'], baseRevision: 2 });
    routes();
    renderWithClient(<EditMemory id="v1" />);
    const notice = await screen.findByRole('region', { name: 'Unsaved changes found' });
    expect(within(notice).queryByRole('button', { name: 'Restore changes' })).not.toBeInTheDocument();
    expect(within(notice).getByText(/Gravy from the tray/)).toBeInTheDocument();
  });

  it('another account’s copy is never offered', async () => {
    writeLocalDraft(localDraftKey('someone-else', 'MEMORY', 'v1'), { textContent: 'Not yours.', baseRevision: 3 });
    routes();
    renderWithClient(<EditMemory id="v1" />);
    await screen.findByLabelText(/^The memory/);
    await new Promise((r) => setTimeout(r, 100));
    expect(screen.queryByRole('region', { name: 'Unsaved changes found' })).not.toBeInTheDocument();
    expect(screen.queryByText('Not yours.')).not.toBeInTheDocument();
  });

  it('read-only plan: the copy can be viewed or discarded on the memory page, never restored there', async () => {
    writeLocalDraft(KEY, { title: 'Nana’s roast', textContent: EDIT, baseRevision: 3 });
    routes({ 'GET /billing': json(200, { ...BILLING_OFF, enabled: true, enforced: true, state: 'trial_expired', hasAccess: false }), 'GET /memory-vault/v1/media': json(200, []) });
    renderWithClient(<MemoryDetail id="v1" />);
    const section = await screen.findByRole('region', { name: 'Unsaved draft in this tab' });
    expect(within(section).queryByRole('button', { name: /Restore/ })).not.toBeInTheDocument();
    await userEvent.click(within(section).getByRole('button', { name: 'View unsaved draft' }));
    expect(within(section).getByText(/Gravy from the tray/)).toBeInTheDocument();
  });

  it('offline: the held save says it is waiting, and is not reported as saved', async () => {
    routes();
    renderWithClient(<NewMemory />);
    await userEvent.type(await screen.findByLabelText('Title'), 'Offline memory');
    await userEvent.click(screen.getByRole('radio', { name: 'Family' }));
    onlineManager.setOnline(false);
    await userEvent.click(screen.getByRole('button', { name: 'Save memory' }));
    expect(await screen.findByRole('button', { name: 'Waiting for connection…' })).toBeDisabled();
    expect(screen.getByText(/Not saved yet\. It will be sent automatically/)).toBeInTheDocument();
  });
});

describe('Expiry versus sign-out', () => {
  it('expiry keeps only the expired account’s copies; sign-in by another account and sign-out remove them', async () => {
    const mine = localDraftKey(customer.id, 'MEMORY', 'v1');
    const other = localDraftKey('user-b', 'MEMORY', 'v9');
    writeLocalDraft(mine, { textContent: 'A' });
    writeLocalDraft(other, { textContent: 'B' });
    const { queryClient } = renderWithClient(<div />);
    queryClient.setQueryData(queryKeys.me, customer);
    await resetPrivateCache(queryClient, null, true); // the server ended the session
    expect(kept()).toEqual([mine]);
    await resetPrivateCache(queryClient, null, true); // a second 401, no account known: nothing more removed, flag kept
    expect(kept()).toEqual([mine]);
    expect(queryClient.getQueryData(queryKeys.sessionEnded)).toMatchObject({ userId: customer.id });
    await resetPrivateCache(queryClient, { id: 'user-b' }); // someone else signs in on this tab
    expect(kept()).toEqual([]);
    expect(queryClient.getQueryData(queryKeys.sessionEnded)).toBeUndefined();
    writeLocalDraft(mine, { textContent: 'A' });
    await resetPrivateCache(queryClient, null); // intentional sign-out
    expect(kept()).toEqual([]);
  });

  it('sign-in after expiry: says a temporary copy is waiting only when one was kept, and returns only the same account to its page', async () => {
    writeLocalDraft(KEY, { textContent: EDIT });
    let signedIn = false;
    const api = routeFetch({
      'POST /auth/login': () => { signedIn = true; return json(200, { success: true }); },
      'GET /auth/me': () => (signedIn ? json(200, customer) : json(401, { statusCode: 401, message: 'Unauthorized' })),
    });
    const { queryClient, unmount } = renderWithClient(<div />);
    unmount();
    queryClient.setQueryData(queryKeys.sessionEnded, { userId: customer.id, path: '/memory-vault/v1/edit' });
    const { QueryClientProvider } = await import('@tanstack/react-query');
    const { render } = await import('@testing-library/react');
    const { GuestGate } = await import('@/components/auth/auth-gates');
    render(<QueryClientProvider client={queryClient}><GuestGate><LoginForm /></GuestGate></QueryClientProvider>);
    await screen.findByLabelText('Email');
    expect(screen.getByRole('status')).toHaveTextContent('Not saved to your account. This tab kept a temporary copy');
    await userEvent.type(screen.getByLabelText('Email'), 'ada@example.com');
    await userEvent.type(screen.getByLabelText('Password'), 'pw-for-test');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/memory-vault/v1/edit'));
    expect(api.called('PATCH', '/memory-vault/v1')).toHaveLength(0); // never submitted after sign-in
    expect(kept()).toEqual([KEY]);
  });

  it('the sign-in page’s own gate returns the same account to its page; another account goes to the dashboard', async () => {
    const { queryClient } = renderWithClient(<div />);
    const ended = { userId: customer.id, path: '/memory-vault/v1/edit' };
    queryClient.setQueryData(queryKeys.sessionEnded, ended);
    await resetPrivateCache(queryClient, { id: 'someone-else' });
    expect(queryClient.getQueryData(queryKeys.returnTo)).toBeUndefined();
    queryClient.setQueryData(queryKeys.sessionEnded, ended);
    await resetPrivateCache(queryClient, customer);
    expect(queryClient.getQueryData(queryKeys.returnTo)).toBe('/memory-vault/v1/edit');
    routeFetch({ 'GET /auth/me': json(200, customer) });
    const { QueryClientProvider } = await import('@tanstack/react-query');
    const { render } = await import('@testing-library/react');
    const { GuestGate } = await import('@/components/auth/auth-gates');
    render(<QueryClientProvider client={queryClient}><GuestGate><p>form</p></GuestGate></QueryClientProvider>);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/memory-vault/v1/edit'));
    expect(router.replace).not.toHaveBeenCalledWith('/dashboard');
  });

  it('storage unavailable: nothing is promised', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    const api = routes({ 'PATCH /memory-vault/v1': expired });
    const { queryClient } = renderWithClient(<EditMemory id="v1" />);
    await editAndSave();
    await waitFor(() => expect(api.called('PATCH', '/memory-vault/v1')).toHaveLength(1));
    await waitFor(() => expect(queryClient.getQueryData(queryKeys.sessionEnded)).toBeTruthy());
    expect(kept()).toEqual([]);
    const { QueryClientProvider } = await import('@tanstack/react-query');
    const { render } = await import('@testing-library/react');
    render(<QueryClientProvider client={queryClient}><LoginForm /></QueryClientProvider>);
    expect(screen.getByRole('status')).toHaveTextContent('Please sign in again to continue.');
    expect(screen.queryByText(/temporary copy/)).not.toBeInTheDocument();
  });
});
