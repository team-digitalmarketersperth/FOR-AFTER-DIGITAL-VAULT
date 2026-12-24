import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PromptEditor } from '@/components/prompts/prompts';
import { localDraftKey, readLocalDraft, writeLocalDraft } from '@/lib/local-drafts';
import { textRevision } from '@/lib/api/drafts';
import { resetPrivateCache } from '@/lib/query/query-client';
import { BILLING_OFF, customer, json, renderWithClient, routeFetch, router } from '@/test/utils';

vi.mock('next/navigation', () => ({ useRouter: () => router, usePathname: () => '/my-wishes', useSearchParams: () => new URLSearchParams() }));

// Session expiry in the autosave editors (My Story, My Wishes, Messages share useDraftEditor): words typed after the
// session ended exist only in the open page, so they are kept in this tab for the same account and offered (never
// restored or saved by themselves) after it signs in again, even over an older server draft of the same edit.
const PAID = { ...BILLING_OFF, enabled: true, enforced: true, state: 'paid_active', hasAccess: true, features: { media: true, memoryLinks: true } };
const WISH_KEY = localDraftKey(customer.id, 'MY_WISHES', 'ceremony.style');
const SAVED = 'Something small.';
const wish = { key: 'ceremony.style', category: 'CEREMONY', version: 1, prompt: 'What kind of ceremony would you like?', answered: true, response: { id: 'r1', promptKey: 'ceremony.style', textContent: SAVED, privateNote: null, createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z', mediaCount: 0 } };
const expired = () => json(401, { statusCode: 401, message: 'Unauthorized' });
const DRAFT_PATH = '/users/me/drafts/MY_WISHES/ceremony.style';
const serverDraft = (textContent: string, updatedAt: string) =>
  json(200, { key: 'ceremony.style', payload: { textContent }, baseRevision: textRevision(SAVED), currentRevision: textRevision(SAVED), conflict: false, updatedAt });
const routes = (extra: Parameters<typeof routeFetch>[0] = {}) =>
  routeFetch({
    'GET /auth/me': json(200, customer),
    'GET /billing': json(200, PAID),
    'GET /my-wishes/prompts/ceremony.style': json(200, wish),
    'GET /my-wishes/notice': json(200, { version: 1, text: 'N' }),
    'GET /my-wishes/prompts/ceremony.style/response/media': json(200, []),
    [`GET ${DRAFT_PATH}`]: new Response(null, { status: 204 }),
    ...extra,
  });
const typeAnswer = async (text: string) => {
  const box = await screen.findByLabelText('Your answer');
  await waitFor(() => expect(box).not.toHaveAttribute('readonly'));
  await userEvent.clear(box);
  await userEvent.click(box);
  await userEvent.paste(text);
};

afterEach(() => sessionStorage.clear());

describe('Autosave editors: session expiry keeps the unsaved words for the same account', () => {
  it('an autosave answered 401 says so, keeps the exact words in this tab, and does not retry in a loop', async () => {
    const api = routes({ [`PUT ${DRAFT_PATH}`]: expired });
    renderWithClient(<PromptEditor area="my-wishes" promptKey="ceremony.style" />);
    await typeAnswer('Written after the session ended.');
    expect(await screen.findByText(/Your session ended\. Your words stay on this/, {}, { timeout: 5000 })).toBeInTheDocument();
    // The copy is written by an effect just after the notice renders, so it can land a moment later on a busy machine.
    await waitFor(() => expect(readLocalDraft<{ textContent: string }>(WISH_KEY)).toMatchObject({ payload: { textContent: 'Written after the session ended.' }, baseRevision: textRevision(SAVED) }));
    await new Promise((r) => setTimeout(r, 3000));
    expect(api.called('PUT', DRAFT_PATH)).toHaveLength(1);
  }, 15_000);

  it('the explicit Save answered 401 still leaves the words in this tab (kept before sending)', async () => {
    const api = routes({ [`PUT ${DRAFT_PATH}`]: json(200, { key: 'ceremony.style' }), 'PUT /my-wishes/prompts/ceremony.style/response': expired });
    renderWithClient(<PromptEditor area="my-wishes" promptKey="ceremony.style" />);
    await typeAnswer('Saved straight away.');
    await userEvent.click(screen.getByRole('button', { name: 'Save answer' }));
    await waitFor(() => expect(api.called('PUT', '/my-wishes/prompts/ceremony.style/response')).toHaveLength(1));
    await waitFor(() => expect(readLocalDraft<{ textContent: string }>(WISH_KEY)?.payload.textContent).toBe('Saved straight away.'));
  });

  it('after signing in again, a newer tab copy is offered over the older server draft; Restore sends nothing; the next autosave updates that same draft', async () => {
    writeLocalDraft(WISH_KEY, { textContent: 'Newest words, typed after expiry.' }, textRevision(SAVED));
    const api = routes({ [`GET ${DRAFT_PATH}`]: serverDraft('Older autosaved words.', '2000-01-01T00:00:00.000Z'), [`PUT ${DRAFT_PATH}`]: json(200, { key: 'ceremony.style' }) });
    renderWithClient(<PromptEditor area="my-wishes" promptKey="ceremony.style" />);
    const notice = await screen.findByRole('region', { name: 'Unsaved changes found' });
    expect(within(notice).getByText('Not saved to your account.')).toBeInTheDocument();
    expect(screen.queryByText('Older autosaved words.')).not.toBeInTheDocument();
    await userEvent.click(within(notice).getByRole('button', { name: 'Restore changes' }));
    expect(await screen.findByLabelText('Your answer')).toHaveValue('Newest words, typed after expiry.');
    expect(api.called('PUT', '/my-wishes/prompts/ceremony.style/response')).toHaveLength(0);
    // Autosave goes to the existing draft (same key), never a second one.
    await waitFor(() => expect(api.called('PUT', DRAFT_PATH)).toHaveLength(1), { timeout: 5000 });
    expect(api.called('PUT', DRAFT_PATH)[0].body).toMatchObject({ payload: { textContent: 'Newest words, typed after expiry.' } });
    expect(api.calls.filter((c) => c.method === 'POST')).toEqual([]);
  }, 15_000);

  it('Discard of the newer tab copy also discards the older server draft of the same edit', async () => {
    writeLocalDraft(WISH_KEY, { textContent: 'Newest words.' }, textRevision(SAVED));
    const api = routes({ [`GET ${DRAFT_PATH}`]: serverDraft('Older words.', '2000-01-01T00:00:00.000Z'), [`DELETE ${DRAFT_PATH}`]: new Response(null, { status: 204 }) });
    renderWithClient(<PromptEditor area="my-wishes" promptKey="ceremony.style" />);
    await userEvent.click(within(await screen.findByRole('region', { name: 'Unsaved changes found' })).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(api.called('DELETE', DRAFT_PATH)).toHaveLength(1));
    expect(readLocalDraft(WISH_KEY)).toBeNull();
    expect(screen.queryByRole('region', { name: 'Unsaved changes found' })).not.toBeInTheDocument();
  });

  it('a tab copy older than the server draft is not offered over it', async () => {
    writeLocalDraft(WISH_KEY, { textContent: 'Old tab words.' }, textRevision(SAVED));
    routes({ [`GET ${DRAFT_PATH}`]: serverDraft('Newer server words.', '2999-01-01T00:00:00.000Z') });
    renderWithClient(<PromptEditor area="my-wishes" promptKey="ceremony.style" />);
    const notice = await screen.findByRole('region', { name: 'Unsaved changes found' });
    expect(within(notice).queryByText('Not saved to your account.')).not.toBeInTheDocument();
    expect(screen.queryByText('Old tab words.')).not.toBeInTheDocument();
  });

  it('a tab copy typed over an older saved version is shown but cannot be restored over the newer save', async () => {
    writeLocalDraft(WISH_KEY, { textContent: 'Typed over the old answer.' }, textRevision('An older answer.'));
    routes();
    renderWithClient(<PromptEditor area="my-wishes" promptKey="ceremony.style" />);
    const notice = await screen.findByRole('region', { name: 'Unsaved changes found' });
    expect(within(notice).queryByRole('button', { name: 'Restore changes' })).not.toBeInTheDocument();
    expect(await screen.findByLabelText('Your answer')).toHaveValue(SAVED);
  });

  it('an explicit sign-out with words open keeps nothing in this tab', async () => {
    routes({ [`PUT ${DRAFT_PATH}`]: json(200, { key: 'ceremony.style' }) });
    const { queryClient } = renderWithClient(<PromptEditor area="my-wishes" promptKey="ceremony.style" />);
    await typeAnswer('Typed, then signed out.');
    await resetPrivateCache(queryClient, null);
    await new Promise((r) => setTimeout(r, 300));
    expect(Object.keys(sessionStorage).filter((k) => k.startsWith('for-after:unsaved:'))).toEqual([]);
  });

  it('a session ending through any other request (here a data query 401) keeps the open words for the same account only', async () => {
    routes({ [`PUT ${DRAFT_PATH}`]: json(200, { key: 'ceremony.style' }) });
    const { queryClient } = renderWithClient(<PromptEditor area="my-wishes" promptKey="ceremony.style" />);
    await typeAnswer('Typed before another request found the session gone.');
    await resetPrivateCache(queryClient, null, true);
    await waitFor(() => expect(readLocalDraft<{ textContent: string }>(WISH_KEY)?.payload.textContent).toBe('Typed before another request found the session gone.'));
    // Another account signing in on this tab removes it.
    await resetPrivateCache(queryClient, { id: 'someone-else' });
    expect(readLocalDraft(WISH_KEY)).toBeNull();
  });
});
