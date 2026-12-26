import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ContentExport } from '@/lib/api/content-export';
import { json, renderWithClient, routeFetch } from '@/test/utils';
import { ContentExportCard } from './content-export';

const PATH = '/users/me/content-export';
const part = (number: number, over: Partial<ContentExport['parts'][number]> = {}) => ({ number, files: 2, sizeBytes: 3_000_000, last: null, ...over });
const ready = (over: Partial<ContentExport> = {}): ContentExport => ({
  id: 'e1', createdAt: '2026-12-26T01:00:00.000Z', expiresAt: '2026-12-27T01:00:00.000Z', downloading: false, parts: [part(1)], ...over,
});
const assign = vi.fn();
vi.stubGlobal('location', { ...window.location, assign });
afterEach(() => assign.mockClear());

describe('Download your content', () => {
  it('prepares, then downloads from the API’s own address after checking it is still there', async () => {
    let current: ContentExport | null = null;
    const { called } = routeFetch({
      [`GET ${PATH}`]: () => json(200, { export: current }),
      [`POST ${PATH}`]: () => json(200, { export: (current = ready()) }),
    });
    renderWithClient(<ContentExportCard />);
    await userEvent.click(await screen.findByRole('button', { name: 'Prepare download' }));
    expect(await screen.findByText('2 files, about 3.0 MB')).toBeInTheDocument();
    expect(called('POST', PATH)).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Download your content' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(expect.stringMatching(/\/api\/v1\/users\/me\/content-export\/e1\/parts\/1$/)));
    expect(await screen.findByText(/Keep this browser open/)).toBeInTheDocument();
  });

  it('an expired download never opens a broken file; it can be prepared again', async () => {
    let current: ContentExport | null = ready();
    routeFetch({ [`GET ${PATH}`]: () => json(200, { export: current }) });
    renderWithClient(<ContentExportCard />);
    const button = await screen.findByRole('button', { name: 'Download your content' });
    current = null;
    await userEvent.click(button);
    expect(await screen.findByRole('button', { name: 'Prepare download' })).toBeInTheDocument();
    expect(assign).not.toHaveBeenCalled();
  });

  it('says how each part ended: cut off, or sent with files missing', async () => {
    routeFetch({
      [`GET ${PATH}`]: json(200, {
        export: ready({ parts: [part(1, { last: { finishedAt: '2026-12-26T02:00:00.000Z', complete: false, missing: 0 } }), part(2, { last: { finishedAt: '2026-12-26T02:00:00.000Z', complete: true, missing: 1 } })] }),
      }),
    });
    renderWithClient(<ContentExportCard />);
    expect(await screen.findByText('The last download was cut off. Try it again.')).toBeInTheDocument();
    expect(screen.getByText(/1 file is missing or incomplete/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download part 2' })).toBeEnabled();
  });

  it('a failed start is an error in words', async () => {
    routeFetch({ [`GET ${PATH}`]: json(200, { export: null }), [`POST ${PATH}`]: json(503, { message: 'Try again soon.' }) });
    renderWithClient(<ContentExportCard />);
    await userEvent.click(await screen.findByRole('button', { name: 'Prepare download' }));
    expect(await screen.findByText('We couldn’t prepare your download')).toBeInTheDocument();
  });
});
