'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { FormError } from '@/components/shared/form-field';
import { QueryView, Spinner } from '@/components/shared/states';
import { Button } from '@/components/ui/button';
import { type ContentExport, contentExportApi } from '@/lib/api/content-export';
import type { ApiError } from '@/lib/api/errors';
import { formatBytes, formatDateTime } from '@/lib/format';
import { queryKeys } from '@/lib/query/query-client';

const POLL_MS = 4000;

/** The text and JSON files are extra, so a part without attachments has no size to show. */
const size = (p: ContentExport['parts'][number]) => (p.files ? `${p.files} ${p.files === 1 ? 'file' : 'files'}, about ${formatBytes(p.sizeBytes, true)}` : 'Written content only');

function result({ last }: ContentExport['parts'][number]) {
  if (!last) return null;
  if (!last.complete) return { tone: 'text-danger', text: 'The last download was cut off. Try it again.' };
  if (last.missing) return { tone: 'text-warning', text: `Sent, but ${last.missing} ${last.missing === 1 ? 'file is' : 'files are'} missing or incomplete. The READ-ME file inside names them.` };
  return { tone: 'text-foreground-muted', text: `Sent ${formatDateTime(last.finishedAt)}.` };
}

/** Your plan → Download your content. Open on every plan state: it only reads. */
export function ContentExportCard() {
  const qc = useQueryClient();
  const query = useQuery<{ export: ContentExport | null }, ApiError>({
    queryKey: queryKeys.contentExport,
    queryFn: ({ signal }) => contentExportApi.status(signal),
    staleTime: 0,
    refetchInterval: (q) => (q.state.data?.export?.downloading ? POLL_MS : false),
  });
  const create = useMutation<{ export: ContentExport }, ApiError>({
    mutationFn: contentExportApi.create,
    onSuccess: (data) => qc.setQueryData(queryKeys.contentExport, data),
  });
  // Asked again first: an expired download or an ended session shows here, not as a broken file.
  const start = useMutation<void, ApiError, { id: string; part: number }>({
    mutationFn: async ({ id, part }) => {
      const now = await contentExportApi.status();
      qc.setQueryData(queryKeys.contentExport, now);
      if (now.export?.id !== id || now.export.downloading) return;
      window.location.assign(contentExportApi.partUrl(id, part));
      qc.setQueryData(queryKeys.contentExport, { export: { ...now.export, downloading: true } });
    },
  });
  return (
    <section aria-labelledby="content-export" className="grid gap-5 rounded-xl border border-border bg-surface p-6 sm:p-8">
      <div className="grid gap-1">
        <h2 id="content-export" className="font-heading text-[28px] leading-tight">
          Download your content
        </h2>
        <p className="max-w-2xl text-[15px] text-foreground-muted">
          A copy of everything you’ve saved: your writing as text and JSON, and your original photos, audio and videos, in ZIP
          files. Downloading doesn’t share, change or stop any message. Deleted items aren’t included.
        </p>
      </div>
      <QueryView query={query} loadingLabel="Checking your downloads">
        {({ export: ready }) => (
          <div className="grid gap-5">
            {ready && (
              <>
                <p role="status" className="text-[15px]">
                  {ready.downloading ? (
                    <span className="inline-flex items-center gap-2">
                      <Spinner /> Downloading. Keep this browser open until it finishes.
                    </span>
                  ) : (
                    <>
                      Ready until {formatDateTime(ready.expiresAt)}
                      {ready.parts.length > 1 && `, in ${ready.parts.length} parts. Download them one at a time`}.
                    </>
                  )}
                </p>
                <ul className="grid gap-3">
                  {ready.parts.map((p) => {
                    const last = result(p);
                    return (
                      <li key={p.number} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-4">
                        <span className="grid min-w-0 gap-0.5">
                          <span className="text-[15px] font-medium">
                            {ready.parts.length > 1 ? `Part ${p.number} of ${ready.parts.length}` : 'Your content'}
                          </span>
                          <span className="text-sm text-foreground-muted">{size(p)}</span>
                          {last && <span className={`text-sm ${last.tone}`}>{last.text}</span>}
                        </span>
                        <Button
                          size="sm"
                          disabled={ready.downloading || start.isPending}
                          onClick={() => start.mutate({ id: ready.id, part: p.number })}
                          aria-label={ready.parts.length > 1 ? `Download part ${p.number}` : 'Download your content'}
                        >
                          <Download aria-hidden strokeWidth={1.5} />
                          Download
                        </Button>
                      </li>
                    );
                  })}
                </ul>
                <p className="text-sm text-foreground-muted">The files aren’t protected by a password. Keep them somewhere safe.</p>
              </>
            )}
            <FormError error={start.error} title="The download couldn’t start" />
            <FormError error={create.error} title="We couldn’t prepare your download" />
            <Button variant={ready ? 'outline' : 'default'} className="w-fit" disabled={create.isPending || !!ready?.downloading} onClick={() => create.mutate()}>
              {create.isPending && <Spinner />}
              {ready ? 'Prepare again' : 'Prepare download'}
            </Button>
          </div>
        )}
      </QueryView>
    </section>
  );
}
