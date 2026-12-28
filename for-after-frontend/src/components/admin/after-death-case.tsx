'use client';

import Link from 'next/link';
import { useState } from 'react';
import { toast } from 'sonner';
import { Badge, Facts, Panel, SelectField } from '@/components/admin/admin-ui';
import { FormError, TextAreaField } from '@/components/shared/form-field';
import { QueryView, Spinner } from '@/components/shared/states';
import { Button } from '@/components/ui/button';
import { useAddAfterDeathEntry, useAfterDeathCase } from '@/hooks/use-admin';
import { shortId, TRIGGER_LABEL } from '@/lib/admin';
import type { AfterDeathCase, AfterDeathEntryInput, AfterDeathKind } from '@/lib/api/admin';
import { formatDateTime } from '@/lib/format';

const NOTE_MAX = 2000;

const RENEWAL: Record<AfterDeathCase['renewal']['status'], { label: string; tone: 'warning' | 'done' | 'neutral'; action: string }> = {
  SETTING_UP: { label: 'Being put on hold', tone: 'warning', action: 'None yet. Stripe is told within about a minute.' },
  ON_HOLD: {
    label: 'On hold: will not renew',
    tone: 'warning',
    action: 'Verify who has legal authority, share the billing information they may have, and record a decision before the plan ends.',
  },
  APPROVED: { label: 'This renewal is approved', tone: 'done', action: 'None for this renewal. The next one needs its own decision.' },
  CANCELLED: { label: 'Future renewals cancelled', tone: 'neutral', action: 'None. The plan ends with its paid period.' },
  ENDING: { label: 'Will not renew', tone: 'neutral', action: 'None. No renewal is waiting for a decision.' },
};

/** Shown and confirmed for every approval of a renewal. Change `version` with the words, together with the backend's CANCELLATION_REVIEW_VERSION. */
export const CANCELLATION_REVIEW = {
  version: '2026-12-28',
  why: 'A cancellation made in Stripe during the hold can look the same there as the app’s own hold, so the app may not detect it. If someone cancelled, or it isn’t clear, don’t approve. Record “Request: cancel future renewals” instead.',
  statement: 'I reviewed cancellation requests for this customer, including any made directly in Stripe during the hold. None is known or unresolved for this renewal.',
};

const KINDS: { value: AfterDeathKind; label: string; hint: string; request?: boolean }[] = [
  { value: 'COMMUNICATION', label: 'Communication', hint: 'Who was contacted, how, and what they were told. Contact only a person whose authority is verified.' },
  { value: 'ESCALATION', label: 'Escalation', hint: 'Who it was passed to, and the outcome.' },
  { value: 'RENEWAL', label: 'Request: renew the plan once', hint: 'Lets this one renewal charge the saved payment method. The next one needs a new decision.', request: true },
  { value: 'CANCEL_RENEWAL', label: 'Request: cancel future renewals', hint: 'The plan ends with its paid period. Messages due before then are still sent. This can’t be undone here.', request: true },
  { value: 'STOP_DELIVERY', label: 'Request: stop one message', hint: 'Holds only the message you choose. It stays saved. Billing is not changed.', request: true },
  { value: 'ACCOUNT_CLOSURE', label: 'Request: close or delete the account', hint: 'Recorded only. Nothing is deleted, stopped or cancelled.', request: true },
];
const KIND_LABEL: Record<string, string> = { ...Object.fromEntries(KINDS.map((k) => [k.value, k.label])), ASSIGNMENT: 'Took responsibility' };
const DECISION = { APPROVED: 'Approved', DECLINED: 'Declined', MORE_INFORMATION_NEEDED: 'More information needed' } as const;
const AUTHORITY = {
  EXECUTOR: 'Verified executor',
  ESTATE_ADMINISTRATOR: 'Verified estate administrator',
  OTHER_LEGAL_AUTHORITY: 'Another person with proven legal authority',
} as const;
const options = (o: Record<string, string>) => Object.entries(o).map(([value, label]) => ({ value, label }));

/** Task 24: the staff record after a verified death. The API checks every rule again. */
export function AfterDeathPanel({ caseId }: { caseId: string }) {
  const query = useAfterDeathCase(caseId);
  return (
    <Panel title="After the verification">
      <QueryView query={query} loadingLabel="Loading the case record">
        {(c) => <Case c={c} caseId={caseId} />}
      </QueryView>
    </Panel>
  );
}

function Case({ c, caseId }: { c: AfterDeathCase; caseId: string }) {
  const take = useAddAfterDeathEntry(caseId);
  const { renewal } = c;
  const state = RENEWAL[renewal.status];
  return (
    <div className="grid gap-7">
      <Facts
        items={[
          ['Responsible', c.assignedTo?.name ?? 'Nobody yet'],
          ['Renewal', <Badge key="r" tone={state.tone}>{state.label}</Badge>],
          ['Paid until', renewal.date ? formatDateTime(renewal.date) : 'No paid plan'],
          [
            'Renewal amount',
            renewal.amountCents === null
              ? renewal.canApprove ? 'Not known here. Check it in Stripe.' : 'Shown to super admins only'
              : `${(renewal.amountCents / 100).toFixed(2)} ${renewal.currency?.toUpperCase()} (listed price; Stripe’s invoice decides)`,
          ],
          ['Dated messages still to send', renewal.releasesLeft ? 'Yes' : 'None'],
          ['Required action', state.action],
        ]}
      />
      {(renewal.failing || renewal.collectionPaused) && (
        <p role="status" className="rounded-lg bg-warning/10 px-4 py-3 text-[15px] text-warning">
          {renewal.failing && 'Stripe has not confirmed the hold yet. It is tried again automatically; check the subscription in Stripe. '}
          {renewal.collectionPaused && 'An unpaid invoice was paused for review. Settle it in Stripe. Nobody else is asked to pay it.'}
        </p>
      )}
      <div className="grid justify-items-start gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={take.isPending}
          onClick={() => take.mutate({ kind: 'ASSIGNMENT', note: 'Took responsibility for this case.' }, { onSuccess: () => toast('You are now responsible for this case') })}
        >
          Take responsibility
        </Button>
        <FormError error={take.error} title="This couldn’t be saved" />
      </div>
      <EntryForm key={c.entries[0]?.id ?? 'first'} c={c} caseId={caseId} />
      <section aria-labelledby="case-record" className="grid gap-3">
        <h3 id="case-record" className="text-lg">Record</h3>
        {c.entries.length === 0 ? (
          <p className="text-[15px] text-foreground-muted">Nothing has been recorded yet.</p>
        ) : (
          <ol className="grid gap-3">
            {c.entries.map((e) => (
              <li key={e.id} className="grid gap-1 rounded-lg border border-border p-4">
                <p className="text-[15px] font-medium">
                  {KIND_LABEL[e.kind]}
                  {e.decision && `: ${DECISION[e.decision].toLowerCase()}`}
                </p>
                <p className="text-sm text-foreground-muted">
                  {formatDateTime(e.createdAt)} · {e.reviewer}
                  {e.authority && ` · ${AUTHORITY[e.authority]}`}
                  {e.effectiveAt && ` · Takes effect ${formatDateTime(e.effectiveAt)}`}
                  {e.messageId && ` · Message ${shortId(e.messageId)}`}
                </p>
                <p className="text-[15px] break-words whitespace-pre-wrap">{e.note}</p>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}

function Check({ id, checked, onChange, children }: { id: string; checked: boolean; onChange: (v: boolean) => void; children: string }) {
  return (
    <label htmlFor={id} className="flex cursor-pointer items-start gap-3 rounded-md bg-surface-muted p-3 text-sm">
      <input id={id} type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 size-4 shrink-0 accent-primary" />
      <span>{children}</span>
    </label>
  );
}

/** A new form after every saved entry (its key), so a decision never starts from an earlier one's ticks. */
function EntryForm({ c, caseId }: { c: AfterDeathCase; caseId: string }) {
  const add = useAddAfterDeathEntry(caseId);
  const [kind, setKind] = useState<AfterDeathKind>('COMMUNICATION');
  const [decision, setDecision] = useState<'' | keyof typeof DECISION>('');
  const [authority, setAuthority] = useState<'' | keyof typeof AUTHORITY>('');
  const [messageId, setMessageId] = useState('');
  const [checks, setChecks] = useState({ identityVerified: false, authorityVerified: false, scopeVerified: false, billingInformationShared: false });
  // The renewal date it was ticked for, so a tick never carries over to another renewal.
  const [reviewedFor, setReviewedFor] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const chosen = KINDS.find((k) => k.value === kind)!;
  const approving = !!chosen.request && decision === 'APPROVED';
  const renewing = approving && kind === 'RENEWAL';
  const refused = renewing && !c.renewal.canApprove;
  const reviewed = !!reviewedFor && reviewedFor === c.renewal.date;
  const ready =
    !!note.trim() &&
    note.length <= NOTE_MAX &&
    (!chosen.request || !!decision) &&
    (kind !== 'STOP_DELIVERY' || !!messageId) &&
    (!approving || (!!authority && checks.identityVerified && checks.authorityVerified && checks.scopeVerified)) &&
    (!renewing || (checks.billingInformationShared && reviewed && !refused));
  const tick = (key: keyof typeof checks) => (v: boolean) => setChecks((x) => ({ ...x, [key]: v }));
  const submit = () => {
    const input: AfterDeathEntryInput = {
      kind,
      note: note.trim(),
      ...(chosen.request && { decision: decision || undefined }),
      ...(kind === 'STOP_DELIVERY' && { messageId }),
      ...(approving && { authority: authority || undefined, identityVerified: true, authorityVerified: true, scopeVerified: true }),
      ...(renewing && { billingInformationShared: true, cancellationReviewVersion: CANCELLATION_REVIEW.version, renewalDate: c.renewal.date ?? undefined }),
    };
    add.mutate(input, { onSuccess: () => toast('Saved to the case record') });
  };
  return (
    <form
      aria-labelledby="new-entry"
      className="grid gap-4 border-t border-border pt-6"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready && !add.isPending) submit();
      }}
    >
      <h3 id="new-entry" className="text-lg">Add to the record</h3>
      <SelectField id="entry-kind" label="What happened" value={kind} onChange={(e) => { setKind(e.target.value as AfterDeathKind); setDecision(''); setReviewedFor(null); }} options={KINDS} />
      <p className="text-sm text-foreground-muted">{chosen.hint}</p>
      {kind === 'STOP_DELIVERY' && (
        <SelectField
          id="entry-message"
          label="Message"
          value={messageId}
          onChange={(e) => setMessageId(e.target.value)}
          options={[
            { value: '', label: c.messages.length ? 'Choose one' : 'No message is waiting' },
            ...c.messages.map((m) => ({ value: m.id, label: `${shortId(m.id)} · ${TRIGGER_LABEL[m.triggerType]}${m.dueAt ? ` · ${formatDateTime(m.dueAt)}` : ''}${m.heldReason ? ' · held' : ''}` })),
          ]}
        />
      )}
      {chosen.request && (
        <SelectField id="entry-decision" label="Decision" value={decision} onChange={(e) => { setDecision(e.target.value as typeof decision); setReviewedFor(null); }} options={[{ value: '', label: 'Choose one' }, ...options(DECISION)]} />
      )}
      {approving && (
        <>
          <SelectField id="entry-authority" label="Who asked" value={authority} onChange={(e) => setAuthority(e.target.value as typeof authority)} options={[{ value: '', label: 'Choose one' }, ...options(AUTHORITY)]} />
          <Check id="check-identity" checked={checks.identityVerified} onChange={tick('identityVerified')}>I verified this person’s identity.</Check>
          <Check id="check-authority" checked={checks.authorityVerified} onChange={tick('authorityVerified')}>I verified their legal authority for this customer.</Check>
          <Check id="check-scope" checked={checks.scopeVerified} onChange={tick('scopeVerified')}>Their authority covers exactly this request.</Check>
        </>
      )}
      {renewing && (
        <Check id="check-billing" checked={checks.billingInformationShared} onChange={tick('billingInformationShared')}>
          They were told the renewal date and amount, and agreed to this charge to the saved payment method.
        </Check>
      )}
      {renewing && (
        <>
          <p className="text-sm text-foreground-muted">{CANCELLATION_REVIEW.why}</p>
          <Check id="check-cancellations" checked={reviewed} onChange={(v) => setReviewedFor(v ? c.renewal.date : null)}>{CANCELLATION_REVIEW.statement}</Check>
        </>
      )}
      {refused && <p className="text-sm text-warning">Only a super admin can approve a renewal. Record an escalation instead.</p>}
      <TextAreaField
        id="entry-note"
        label="Note"
        hint="Visible to admins only. Don’t paste documents, card details or message content."
        rows={3}
        maxLength={NOTE_MAX}
        length={note.length}
        value={note}
        onChange={(e) => setNote(e.target.value)}
      />
      <FormError error={add.error} title="This couldn’t be saved" />
      <Button type="submit" className="w-fit" disabled={!ready || add.isPending}>
        {add.isPending && <Spinner />}
        Save to the record
      </Button>
      {kind === 'STOP_DELIVERY' && (
        <Link href="/admin/releases" className="w-fit text-sm underline underline-offset-2">See all releases</Link>
      )}
    </form>
  );
}
