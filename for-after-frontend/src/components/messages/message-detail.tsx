'use client';

import { Lock, Pencil, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { toast } from 'sonner';
import { MediaManager } from '@/components/media/media-manager';
import { CONTENT_TYPE_INFO, StatusBadge, recipientSummary } from '@/components/messages/message-bits';
import { RecipientChecklist } from '@/components/messages/message-form';
import { SchedulePanel } from '@/components/messages/schedule-panel';
import { VersionHistory } from '@/components/messages/version-history';
import { ConfirmDialog } from '@/components/shared/confirm-dialog';
import { FormError } from '@/components/shared/form-field';
import { UpgradeDialog, usePlanLock } from '@/components/shared/plan-lock';
import { KeptDraft, messageDraftText } from '@/components/shared/draft-recovery';
import { PageHeader } from '@/components/shared/page-header';
import { QueryView } from '@/components/shared/states';
import { PrivateNoteView } from '@/components/shared/private-note';
import { Button } from '@/components/ui/button';
import { useMediaList } from '@/hooks/use-media';
import { messages, useCorrectRecipients, useSchedule } from '@/hooks/use-vault';
import type { MediaKind } from '@/lib/api/media';
import type { ContentType, Message } from '@/lib/api/messages';
import { compositionIssues } from '@/lib/composition';
import { formatDate, fullName } from '@/lib/format';

// Which uploads a draft offers; TEXT offers none (existing media still shows).
const KINDS: Record<ContentType, MediaKind[]> = {
  TEXT: [],
  PHOTO: ['PHOTO'],
  AUDIO: ['AUDIO'],
  VIDEO: ['VIDEO'],
  MIXED: ['PHOTO', 'AUDIO', 'VIDEO'],
};

export function MessageDetail({ id }: { id: string }) {
  const item = messages.useItem(id);
  return (
    <QueryView
      query={item}
      notFound={{ title: 'We couldn’t find this message', backHref: '/messages', backLabel: 'Back to Messages' }}
    >
      {(m) => <MessageView message={m} />}
    </QueryView>
  );
}

function MessageView({ message: m }: { message: Message }) {
  const router = useRouter();
  const remove = messages.useRemove(m.id);
  const scope = { kind: 'messages', id: m.id } as const;
  const media = useMediaList(scope);
  const schedule = useSchedule(m.id, m.status !== 'DRAFT');
  const draft = m.status === 'DRAFT';
  const type = CONTENT_TYPE_INFO[m.contentType];
  const showMedia = m.contentType !== 'TEXT' || (media.data?.length ?? 0) > 0;
  // Step 6: opening a message without write access explains it once (View plans / Continue viewing). Decided when the
  // plan is first known, so a refetch or re-render never reopens it after it was dismissed.
  const plan = usePlanLock();
  const [prompt, setPrompt] = useState<boolean | null>(null);
  if (prompt === null && plan.billing.isSuccess) setPrompt(plan.locked);

  return (
    <>
      <UpgradeDialog open={!!prompt} onOpenChange={setPrompt} closeLabel="Continue viewing" />
      {/* Step 7 close-out: its edit page is closed without a plan, so a copy kept in this tab is viewable here. */}
      {plan.locked && <KeptDraft type="MESSAGE" draftKey={m.id} text={messageDraftText} />}
      <PageHeader
        back={{ href: '/messages', label: 'Messages' }}
        eyebrow={`${type.label} message`}
        title={m.title}
        description={
          <span className="flex flex-wrap items-center gap-3 text-base">
            <StatusBadge status={m.status} />
            <span>{recipientSummary(m.recipients)}</span>
            <span aria-hidden>·</span>
            <span>Updated {formatDate(m.updatedAt)}</span>
          </span>
        }
        action={
          draft ? (
            <div className="flex flex-wrap gap-3">
              <Button asChild variant="outline">
                <Link href={`/messages/${m.id}/edit`}>
                  <Pencil aria-hidden strokeWidth={1.5} />
                  Edit
                </Link>
              </Button>
              <VersionHistory message={m} />
              <ConfirmDialog
                trigger={
                  <Button variant="ghost">
                    <Trash2 aria-hidden strokeWidth={1.5} />
                    Delete draft
                  </Button>
                }
                title="Delete this draft?"
                description="The draft and anything attached to it will be removed. This can't be undone."
                confirmLabel="Delete draft"
                pending={remove.isPending}
                error={remove.error}
                onConfirm={() =>
                  remove.mutateAsync().then(() => {
                    toast.success('Draft deleted');
                    router.replace('/messages');
                  })
                }
              />
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <span className="inline-flex items-center gap-2 text-sm text-foreground-muted">
                <Lock aria-hidden strokeWidth={1.5} className="size-4" />
                {m.status === 'SCHEDULED' ? 'Locked while scheduled' : 'Can no longer be changed'}
              </span>
              <VersionHistory message={m} />
            </div>
          )
        }
      />

      {/* Side by side only once the schedule column can be ~380px; below that it stacks under the message. */}
      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_380px] xl:items-start">
        <div className="grid gap-6">
          <section aria-label="Message" className="rounded-xl border border-border bg-surface p-6 sm:p-10">
            {m.textContent ? (
              <p className="font-heading text-xl leading-relaxed whitespace-pre-wrap break-words sm:text-[22px]">
                {m.textContent}
              </p>
            ) : (
              <p className="text-foreground-muted">
                {m.contentType === 'TEXT' || m.contentType === 'MIXED' ? 'No words written yet.' : 'No written text.'}
              </p>
            )}
          </section>
          {showMedia && <MediaManager scope={scope} kinds={draft ? KINDS[m.contentType] : []} editable={draft} />}
          <PrivateNoteView note={m.privateNote} />
        </div>

        <div className="grid gap-6">
          <SchedulePanel
            message={m}
            schedule={schedule.data ?? null}
            scheduleLoading={schedule.isPending && m.status !== 'DRAFT'}
            issues={draft && media.data ? compositionIssues(m.contentType, m.textContent, media.data) : []}
          />
          <section aria-labelledby="for-heading" className="grid gap-3 rounded-xl border border-border bg-surface p-6 sm:p-8">
            <h2 id="for-heading" className="text-2xl">
              For
            </h2>
            {m.recipients.length ? (
              <ul className="grid gap-2">
                {m.recipients.map((r) => (
                  <li key={r.id}>
                    <Link href={`/people/${r.id}`} className="rounded-sm underline-offset-4 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring">
                      {fullName(r)}
                    </Link>
                    {r.relationship && <span className="text-foreground-muted"> · {r.relationship}</span>}
                  </li>
                ))}
              </ul>
            ) : m.status === 'SCHEDULED' ? (
              <ChooseRecipients message={m} />
            ) : (
              <p className="text-foreground-muted">No one is chosen. Edit the draft to choose who it is for.</p>
            )}
          </section>
        </div>
      </div>
    </>
  );
}

/**
 * Readiness S2-005: everyone a scheduled message was for has been removed, so it can't be shared. Choosing people here
 * keeps the schedule (a held release resumes) and is open even when the plan has ended.
 */
function ChooseRecipients({ message }: { message: Message }) {
  const [chosen, setChosen] = useState<string[]>([]);
  const save = useCorrectRecipients(message.id);
  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate({ recipientIds: chosen, baseRevision: message.revision }, { onSuccess: () => toast.success('Saved. It will be shared with them as scheduled.') });
      }}
    >
      <p className="text-foreground-secondary">
        Everyone this message was for has been removed, so it won’t be shared. Choose who should receive it; it stays scheduled.
      </p>
      <RecipientChecklist selected={chosen} onToggle={(id) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]))} />
      <FormError error={save.error} />
      <div>
        <Button type="submit" disabled={!chosen.length || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save who receives it'}
        </Button>
      </div>
    </form>
  );
}
