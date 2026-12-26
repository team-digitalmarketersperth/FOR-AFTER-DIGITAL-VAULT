import { API_BASE_URL } from '@/lib/env';
import { apiRequest } from './client';

/** "Download your content" (backend docs/api.md). Belongs to the signed-in Customer; gone after a day. */
export type ContentExport = {
  id: string;
  createdAt: string;
  expiresAt: string;
  downloading: boolean;
  /** last = how its latest download ended: complete false = it was cut off; missing = files it could not include. */
  parts: { number: number; files: number; sizeBytes: number; last: { finishedAt: string; complete: boolean; missing: number } | null }[];
};

const PATH = '/users/me/content-export';
export const contentExportApi = {
  status: (signal?: AbortSignal) => apiRequest<{ export: ContentExport | null }>(PATH, { signal }),
  create: () => apiRequest<{ export: ContentExport }>(PATH, { method: 'POST', body: {} }),
  partUrl: (id: string, part: number) => `${API_BASE_URL}${PATH}/${id}/parts/${part}`,
};
