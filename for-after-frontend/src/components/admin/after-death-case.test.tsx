import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { AfterDeathCase } from '@/lib/api/admin';
import { json, renderWithClient, routeFetch } from '@/test/utils';
import { AfterDeathPanel, CANCELLATION_REVIEW } from './after-death-case';

const PATH = '/admin/death-verifications/c1/after-death';
const DATE = '2027-01-20T00:00:00.000Z';
const record = (over: Partial<AfterDeathCase['renewal']> = {}): AfterDeathCase => ({
  assignedTo: { id: 'a1', name: 'Fictional Admin' },
  renewal: { status: 'ON_HOLD', date: DATE, amountCents: 2199, currency: 'aud', canApprove: true, collectionPaused: false, failing: false, releasesLeft: true, ...over },
  messages: [{ id: 'aaaaaaaa-0000-4000-8000-000000000001', triggerType: 'FIXED_DATE', dueAt: DATE, heldReason: null }],
  entries: [],
});
const save = () => screen.getByRole('button', { name: 'Save to the record' });
const pick = async (label: string, option: string) => userEvent.selectOptions(await screen.findByLabelText(label), option);

describe('After the verification (admin)', () => {
  it('a renewal is approved only with every check ticked, and for the date shown', async () => {
    const { called } = routeFetch({ [`GET ${PATH}`]: json(200, record()), [`POST ${PATH}/entries`]: json(200, record({ status: 'APPROVED' })) });
    renderWithClient(<AfterDeathPanel caseId="c1" />);
    expect(await screen.findByText('On hold: will not renew')).toBeInTheDocument();
    expect(screen.getByText(/21\.99 AUD/)).toBeInTheDocument();
    await pick('What happened', 'RENEWAL');
    await pick('Decision', 'APPROVED');
    await pick('Who asked', 'EXECUTOR');
    await userEvent.type(screen.getByLabelText('Note'), 'Grant of probate checked.');
    for (const box of screen.getAllByRole('checkbox')) {
      expect(save()).toBeDisabled();
      await userEvent.click(box);
    }
    await userEvent.click(save());
    await waitFor(() => expect(called('POST', `${PATH}/entries`)).toHaveLength(1));
    expect(called('POST', `${PATH}/entries`)[0]!.body).toEqual({
      kind: 'RENEWAL', decision: 'APPROVED', authority: 'EXECUTOR', note: 'Grant of probate checked.', renewalDate: DATE,
      identityVerified: true, authorityVerified: true, scopeVerified: true, billingInformationShared: true, cancellationReviewVersion: CANCELLATION_REVIEW.version,
    });
    expect(await screen.findByText('This renewal is approved')).toBeInTheDocument();
  });

  it('the cancellation review explains Stripe’s limit, starts unticked, and is asked again after any change of decision or renewal date', async () => {
    let current = record();
    routeFetch({ [`GET ${PATH}`]: () => json(200, current) });
    const { queryClient } = renderWithClient(<AfterDeathPanel caseId="c1" />);
    await pick('What happened', 'RENEWAL');
    expect(screen.queryByLabelText(CANCELLATION_REVIEW.statement)).toBeNull();
    await pick('Decision', 'APPROVED');
    const box = () => screen.getByLabelText(CANCELLATION_REVIEW.statement);
    expect(box()).not.toBeChecked();
    expect(screen.getByText(/can look the same there as the app’s own hold/)).toBeInTheDocument();
    await userEvent.click(box());
    expect(box()).toBeChecked();
    await pick('Decision', 'DECLINED');
    await pick('Decision', 'APPROVED');
    expect(box()).not.toBeChecked();
    await userEvent.click(box());
    current = record({ date: '2027-02-20T00:00:00.000Z' });
    await queryClient.invalidateQueries();
    await waitFor(() => expect(box()).not.toBeChecked());
  });

  it('an admin without that right can’t approve a renewal and sees no amount; closing an account says nothing is deleted', async () => {
    routeFetch({ [`GET ${PATH}`]: json(200, record({ canApprove: false, amountCents: null, currency: null })) });
    renderWithClient(<AfterDeathPanel caseId="c1" />);
    expect(await screen.findByText('Shown to super admins only')).toBeInTheDocument();
    await pick('What happened', 'RENEWAL');
    await pick('Decision', 'APPROVED');
    await pick('Who asked', 'EXECUTOR');
    for (const box of screen.getAllByRole('checkbox')) await userEvent.click(box);
    await userEvent.type(screen.getByLabelText('Note'), 'x');
    expect(save()).toBeDisabled();
    expect(screen.getByText(/Only a super admin can approve a renewal/)).toBeInTheDocument();
    await pick('What happened', 'ACCOUNT_CLOSURE');
    expect(screen.getByText('Recorded only. Nothing is deleted, stopped or cancelled.')).toBeInTheDocument();
  });

  it('stopping a delivery names one message; a note alone records a communication', async () => {
    const { called } = routeFetch({ [`GET ${PATH}`]: json(200, record()), [`POST ${PATH}/entries`]: json(200, record()) });
    renderWithClient(<AfterDeathPanel caseId="c1" />);
    await userEvent.type(await screen.findByLabelText('Note'), 'Called the executor.');
    expect(save()).toBeEnabled();
    await pick('What happened', 'STOP_DELIVERY');
    await pick('Decision', 'DECLINED');
    expect(save()).toBeDisabled();
    await pick('Message', 'aaaaaaaa-0000-4000-8000-000000000001');
    await userEvent.click(save());
    await waitFor(() => expect(called('POST', `${PATH}/entries`)[0]!.body).toEqual({ kind: 'STOP_DELIVERY', decision: 'DECLINED', messageId: 'aaaaaaaa-0000-4000-8000-000000000001', note: 'Called the executor.' }));
  });
});
