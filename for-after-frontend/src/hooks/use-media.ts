'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, isApiError } from '@/lib/api/errors';
import {
  checkFile,
  mediaApi,
  RECIPIENT_PHOTO_MAX_BYTES,
  storageApi,
  storageItemScope,
  uploadToProvider,
  type AccessUrl,
  type MediaAsset,
  type MediaKind,
  type MediaScope,
  type StorageFilters,
  type StorageItem,
  type StorageUsage,
} from '@/lib/api/media';
import type { Page } from '@/lib/api/admin';
import { queryKeys } from '@/lib/query/query-client';

// A file change can change its owner too (e.g. a My Story answer becomes
// "answered" once a file is READY), so refresh the owner and everything under it.
const ownerKey = (scope: MediaScope) => queryKeys.media(scope).slice(0, -1);

export function useMediaList(scope: MediaScope) {
  return useQuery<MediaAsset[], ApiError>({
    queryKey: queryKeys.media(scope),
    queryFn: ({ signal }) => mediaApi.list(scope, signal),
  });
}

/**
 * A short-lived signed GET URL, fetched only when a preview is actually shown.
 * Kept in memory only, and treated as stale well before the backend's expiry
 * (5 min by default) so a refetch happens instead of a broken image.
 */
export function useAccessUrl(scope: MediaScope, assetId: string, enabled = true) {
  return useQuery<AccessUrl, ApiError>({
    queryKey: queryKeys.mediaAccess(scope, assetId),
    queryFn: ({ signal }) => mediaApi.accessUrl(scope, assetId, signal),
    enabled,
    staleTime: 2 * 60_000,
    gcTime: 3 * 60_000,
    refetchOnWindowFocus: false,
  });
}

/** The signed-in Customer's storage (Phase 12C); the server decides, this only shows it. */
export function useStorageUsage() {
  return useQuery<StorageUsage, ApiError>({
    queryKey: queryKeys.storage,
    queryFn: ({ signal }) => storageApi.usage(signal),
  });
}

/** Storage Manager list: filtered, sorted and paged by the API. */
export function useStorageItems(filters: StorageFilters) {
  return useQuery<Page<StorageItem>, ApiError>({
    queryKey: queryKeys.storageItems(filters),
    queryFn: ({ signal }) => storageApi.items(filters, signal),
    placeholderData: keepPreviousData,
  });
}

/**
 * Deletes a Storage Manager file through its own feature's endpoint, so that
 * feature's rules (ownership, DRAFT-only messages…) still decide. Refreshes
 * totals, the list and the owner even on failure (e.g. already deleted).
 */
export function useRemoveStorageItem() {
  const qc = useQueryClient();
  return useMutation<void, ApiError, StorageItem>({
    mutationFn: (item) => mediaApi.remove(storageItemScope(item), item.id),
    onSettled: (_, __, item) =>
      Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.storage }),
        qc.invalidateQueries({ queryKey: ownerKey(storageItemScope(item)) }),
      ]),
  });
}

export function useRemoveMedia(scope: MediaScope) {
  const qc = useQueryClient();
  return useMutation<void, ApiError, string>({
    mutationFn: (assetId) => mediaApi.remove(scope, assetId),
    onSuccess: () =>
      Promise.all([
        // The owner (message, memory, story answer…), its files included.
        qc.invalidateQueries({ queryKey: ownerKey(scope) }),
        qc.invalidateQueries({ queryKey: queryKeys.storage }),
      ]),
  });
}

export type UploadState =
  | { phase: 'idle' }
  | { phase: 'uploading'; fileName: string; progress: number }
  | { phase: 'confirming'; fileName: string }
  /** recheckable: the file arrived but the safety check could not run (503); recheck() retries that same upload. */
  /** retryable false: refused in the browser (type, size): the same file would be refused again. */
  | { phase: 'failed'; fileName: string; message: string; code?: string; recheckable?: boolean; retryable?: false };

/** The API's 503 on complete: the malware scan could not run. The file and its reservation are kept, still pending. */
export const SCAN_PAUSED =
  "We couldn't finish this file's safety check because the checker is temporarily unavailable. Your file is kept, so there's no need to upload it again: try checking it again in a few minutes.";

/**
 * upload-url → direct upload to the provider (with progress) → complete →
 * READY. Resolves with the READY asset, or null (failed or cancelled).
 * cancel() aborts the upload and removes the half-created asset; a cancelled
 * upload never reaches "complete".
 */
export function useUpload(scope: MediaScope) {
  const qc = useQueryClient();
  const [state, setState] = useState<UploadState>({ phase: 'idle' });
  const abortRef = useRef<AbortController | null>(null);
  // The upload whose safety check could not run: recheck() confirms this same asset instead of uploading again.
  const pendingRef = useRef<{ assetId: string; providerFileId: string; fileName: string } | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const failed = useCallback(
    (fileName: string, error: unknown, pending: { assetId: string; providerFileId: string } | null) => {
      const scanPaused = !!pending && isApiError(error) && error.status === 503;
      pendingRef.current = scanPaused ? { ...pending, fileName } : null;
      setState({
        phase: 'failed',
        fileName,
        message: scanPaused ? SCAN_PAUSED : isApiError(error) ? error.message : 'The upload did not finish. Please try again.',
        code: isApiError(error) ? error.code : undefined,
        ...(scanPaused ? { recheckable: true } : {}),
      });
      // Paid-only (Trial Step 4): the plan changed under this page; re-read it so the controls show Pro.
      if (isApiError(error) && error.code === 'PAID_FEATURE') void qc.invalidateQueries({ queryKey: queryKeys.billing });
    },
    [qc],
  );

  const upload = useCallback(
    async (kind: MediaKind, file: File): Promise<MediaAsset | null> => {
      const problem = checkFile(kind, file, scope.kind === 'recipients' ? RECIPIENT_PHOTO_MAX_BYTES : undefined);
      if (problem) {
        setState({ phase: 'failed', fileName: file.name, message: problem, retryable: false });
        return null;
      }
      const controller = new AbortController();
      abortRef.current = controller;
      setState({ phase: 'uploading', fileName: file.name, progress: 0 });
      pendingRef.current = null;
      let assetId: string | undefined;
      let providerFileId: string | undefined;
      let uploaded = false;
      try {
        const target = await mediaApi.requestUpload(scope, kind, file);
        assetId = target.mediaAssetId;
        providerFileId = await uploadToProvider(target.upload, file, {
          signal: controller.signal,
          onProgress: (progress) => setState({ phase: 'uploading', fileName: file.name, progress }),
        });
        uploaded = true;
        setState({ phase: 'confirming', fileName: file.name });
        const asset = await mediaApi.complete(scope, target.mediaAssetId, providerFileId);
        setState({ phase: 'idle' });
        return asset;
      } catch (error) {
        // Best effort, cancelled or the upload itself failed: the unconfirmed asset would otherwise block scheduling
        // and keep its storage reserved until the server retires it (a file that did arrive is removed there). A
        // failed confirmation keeps its asset: the server has recorded the outcome.
        if (assetId && (controller.signal.aborted || !uploaded)) await mediaApi.remove(scope, assetId).catch(() => undefined);
        if (controller.signal.aborted) {
          setState({ phase: 'idle' });
          return null;
        } else {
          failed(file.name, error, uploaded && assetId && providerFileId ? { assetId, providerFileId } : null);
          return null;
        }
      } finally {
        abortRef.current = null;
        void qc.invalidateQueries({ queryKey: ownerKey(scope) });
        void qc.invalidateQueries({ queryKey: queryKeys.storage });
      }
    },
    [qc, scope, failed],
  );

  /** Confirms the kept upload again (same asset, same reservation); the server's complete is idempotent. */
  const recheck = useCallback(async (): Promise<MediaAsset | null> => {
    const pending = pendingRef.current;
    if (!pending) return null;
    setState({ phase: 'confirming', fileName: pending.fileName });
    try {
      const asset = await mediaApi.complete(scope, pending.assetId, pending.providerFileId);
      pendingRef.current = null;
      setState({ phase: 'idle' });
      return asset;
    } catch (error) {
      failed(pending.fileName, error, pending);
      return null;
    } finally {
      void qc.invalidateQueries({ queryKey: ownerKey(scope) });
      void qc.invalidateQueries({ queryKey: queryKeys.storage });
    }
  }, [qc, scope, failed]);

  const cancel = useCallback(() => abortRef.current?.abort(), []);
  const reset = useCallback(() => {
    pendingRef.current = null;
    setState({ phase: 'idle' });
  }, []);

  return { state, upload, recheck, cancel, reset };
}
