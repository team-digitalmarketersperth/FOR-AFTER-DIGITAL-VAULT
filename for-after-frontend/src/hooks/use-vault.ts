'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ApiError } from '@/lib/api/errors';
import type { Page as AdminPage } from '@/lib/api/admin';
import {
  memoryVaultApi,
  type Memory,
  type MemoryFilters,
  type MemoryInput,
  type MemoryMessageInput,
  type MemoryTag,
} from '@/lib/api/memory-vault';
import {
  messagesApi,
  scheduleApi,
  versionsApi,
  type Message,
  type MessageInput,
  type MessageSummary,
  type MessageVersion,
  type MessageVersionSummary,
  type Schedule,
  type ScheduleInput,
} from '@/lib/api/messages';
import {
  recipientsApi,
  trustedContactsApi,
  type InvitationChannel,
  type Page,
  type Recipient,
  type RecipientInput,
  type TrustedContact,
  type TrustedContactInput,
} from '@/lib/api/people';
import {
  promptsApi,
  storyBookApi,
  type StoryBook,
  wishesNoticeApi,
  wishSongsApi,
  type AnswerInput,
  type Prompt,
  type PromptArea,
  type WishesNotice,
  type WishSong,
  type WishSongInput,
} from '@/lib/api/prompts';
import { queryKeys } from '@/lib/query/query-client';

// L = the list item, when the list returns summaries rather than full items.
type Api<T, Input, L = T> = {
  list: (signal?: AbortSignal) => Promise<L[]>;
  get: (id: string, signal?: AbortSignal) => Promise<T>;
  create: (input: Input) => Promise<T>;
  update: (id: string, input: Partial<Input>) => Promise<T>;
  remove: (id: string) => Promise<void>;
};

/**
 * List/detail/create/update/remove for one owner-scoped collection. Writes
 * seed the detail cache and invalidate the collection root (list + details).
 */
function resourceHooks<T extends { id: string }, Input, L = T>(
  root: readonly string[],
  api: Api<T, Input, L>,
  // What a write makes stale besides the item itself: by default the list.
  stale: (readonly string[])[] = [root],
) {
  const detailKey = (id: string) => [...root, id];
  const refresh = (qc: ReturnType<typeof useQueryClient>) =>
    Promise.all(
      stale.map((key) => qc.invalidateQueries({ queryKey: key, exact: key === root })),
    );
  return {
    useList: () =>
      useQuery<L[], ApiError>({ queryKey: root, queryFn: ({ signal }) => api.list(signal) }),
    useItem: (id: string) =>
      useQuery<T, ApiError>({ queryKey: detailKey(id), queryFn: ({ signal }) => api.get(id, signal) }),
    useCreate: () => {
      const qc = useQueryClient();
      return useMutation<T, ApiError, Input>({
        mutationFn: api.create,
        onSuccess: (item) => {
          qc.setQueryData(detailKey(item.id), item);
          return refresh(qc);
        },
      });
    },
    useUpdate: (id: string) => {
      const qc = useQueryClient();
      return useMutation<T, ApiError, Partial<Input>>({
        mutationFn: (input) => api.update(id, input),
        onSuccess: (item) => {
          qc.setQueryData(detailKey(id), item);
          return refresh(qc);
        },
      });
    },
    useRemove: (id: string) => {
      const qc = useQueryClient();
      return useMutation<void, ApiError, void>({
        mutationFn: () => api.remove(id),
        onSuccess: () => {
          qc.removeQueries({ queryKey: detailKey(id) });
          return refresh(qc);
        },
      });
    },
  };
}

// Removing or renaming someone changes the recipient summaries on messages.
// useList is everyone (the message picker); usePage is the People I Love list.
const recipientHooks = resourceHooks<Recipient, RecipientInput>(queryKeys.recipients, recipientsApi, [
  queryKeys.recipients,
  queryKeys.recipientPages,
  queryKeys.messages,
  // Updated Plans Step 7: the plan page's people count (GET /billing people).
  queryKeys.billing,
]);
export const recipients = {
  ...recipientHooks,
  usePage: (page: number) =>
    useQuery<Page<Recipient>, ApiError>({
      queryKey: queryKeys.recipientPage(page),
      queryFn: ({ signal }) => recipientsApi.page(page, signal),
      // The current page stays on screen while the next one loads.
      placeholderData: keepPreviousData,
    }),
};
// Adding, editing (email) or removing a contact changes the dashboard's readiness step.
const trustedContactHooks = resourceHooks<TrustedContact, TrustedContactInput>(
  queryKeys.trustedContacts,
  trustedContactsApi,
  [queryKeys.trustedContacts, queryKeys.readiness, queryKeys.billing],
);
export const trustedContacts = {
  ...trustedContactHooks,
  /** Phase 10: send or resend the invitation, by the channel the Customer chose. */
  useInvite: (id: string) => {
    const qc = useQueryClient();
    return useMutation<TrustedContact, ApiError, InvitationChannel>({
      mutationFn: (channel) => trustedContactsApi.invite(id, channel),
      onSuccess: (item) => {
        qc.setQueryData(queryKeys.trustedContact(id), item);
        return Promise.all([
          qc.invalidateQueries({ queryKey: queryKeys.trustedContacts, exact: true }),
          qc.invalidateQueries({ queryKey: queryKeys.readiness }),
        ]);
      },
    });
  },
};
export const messages = resourceHooks<Message, MessageInput, MessageSummary>(queryKeys.messages, messagesApi);

// Memory Vault lists are pages per filter set, under their own sub-key; every
// write makes all list pages and the tag list (a new tag may exist) stale.
const memoryHooks = resourceHooks<Memory, MemoryInput>(
  queryKeys.memories,
  { ...memoryVaultApi, list: (signal) => memoryVaultApi.list({}, signal).then((p) => p.items) },
  // Trial Step 7: the billing status carries the memory count (memoriesSaved) the trial cap uses.
  [['memory-vault', 'list'], queryKeys.memoryTags, queryKeys.billing],
);
export const memories = {
  ...memoryHooks,
  useList: (filters: MemoryFilters) =>
    useQuery<AdminPage<Memory>, ApiError>({
      queryKey: queryKeys.memoryList(filters),
      queryFn: ({ signal }) => memoryVaultApi.list(filters, signal),
      // The current page stays on screen while the next one loads.
      placeholderData: keepPreviousData,
    }),
  /** Phase 13B: the new draft joins the Messages lists; the memory is unchanged. */
  useCreateMessage: (id: string) => {
    const qc = useQueryClient();
    return useMutation<Message, ApiError, MemoryMessageInput>({
      mutationFn: (input) => memoryVaultApi.createMessage(id, input),
      onSuccess: (m) => {
        qc.setQueryData(queryKeys.message(m.id), m);
        return qc.invalidateQueries({ queryKey: queryKeys.messages });
      },
    });
  },
  useTags: () =>
    useQuery<MemoryTag[], ApiError>({ queryKey: queryKeys.memoryTags, queryFn: ({ signal }) => memoryVaultApi.tags(signal) }),
};

/**
 * The message's schedule, or null when it has none (DRAFT answers 404; a
 * RELEASED/CANCELLED message without one answers 409).
 */
export function useSchedule(messageId: string, enabled = true) {
  return useQuery<Schedule | null, ApiError>({
    queryKey: queryKeys.schedule(messageId),
    enabled,
    queryFn: async ({ signal }) => {
      try {
        return await scheduleApi.get(messageId, signal);
      } catch (error) {
        const e = error as ApiError;
        if (e.kind === 'not_found' || e.kind === 'conflict') return null;
        throw error;
      }
    },
  });
}

type ScheduleAction =
  | { type: 'create' | 'update'; input: ScheduleInput }
  | { type: 'unschedule' };

/** Create / change / remove a schedule; the message's status changes with it. */
/** Readiness S2-005: choose who receives a scheduled message that has no one left (it stays scheduled). */
export function useCorrectRecipients(messageId: string) {
  const qc = useQueryClient();
  return useMutation<unknown, ApiError, { recipientIds: string[]; baseRevision: number }>({
    mutationFn: (input) => scheduleApi.correctRecipients(messageId, input),
    onSuccess: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.message(messageId) }),
        qc.invalidateQueries({ queryKey: queryKeys.schedule(messageId) }),
        qc.invalidateQueries({ queryKey: queryKeys.messages, exact: true }),
        qc.invalidateQueries({ queryKey: queryKeys.attention }),
      ]),
  });
}

export function useScheduleMutation(messageId: string) {
  const qc = useQueryClient();
  return useMutation<unknown, ApiError, ScheduleAction>({
    mutationFn: (action) =>
      action.type === 'unschedule'
        ? scheduleApi.remove(messageId)
        : scheduleApi[action.type](messageId, action.input),
    onSuccess: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.message(messageId) }),
        qc.invalidateQueries({ queryKey: queryKeys.messages, exact: true }),
      ]),
  });
}

// Version history. Under the message's key, so any message change refreshes it.
export const useVersions = (messageId: string, enabled: boolean) =>
  useQuery<MessageVersionSummary[], ApiError>({
    queryKey: queryKeys.versions(messageId),
    queryFn: ({ signal }) => versionsApi.list(messageId, signal),
    enabled,
  });

export const useVersion = (messageId: string, versionId: string | null) =>
  useQuery<MessageVersion, ApiError>({
    queryKey: queryKeys.version(messageId, versionId ?? ''),
    queryFn: ({ signal }) => versionsApi.get(messageId, versionId!, signal),
    enabled: !!versionId,
  });

/** DRAFT only; the restored message replaces the cached one. */
export function useRestoreVersion(messageId: string) {
  const qc = useQueryClient();
  return useMutation<Message, ApiError, string>({
    mutationFn: (versionId) => versionsApi.restore(messageId, versionId),
    onSuccess: (message) => {
      qc.setQueryData(queryKeys.message(messageId), message);
      return Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.versions(messageId) }),
        qc.invalidateQueries({ queryKey: queryKeys.messages, exact: true }),
      ]);
    },
  });
}

export function usePrompts(area: PromptArea) {
  return useQuery<Prompt[], ApiError>({
    queryKey: queryKeys.prompts(area),
    queryFn: ({ signal }) => promptsApi.list(area, signal),
  });
}

export function usePrompt(area: PromptArea, key: string) {
  return useQuery<Prompt, ApiError>({
    queryKey: queryKeys.prompt(area, key),
    queryFn: ({ signal }) => promptsApi.get(area, key, signal),
  });
}

/** The owner's My Story book (chapters from saved answers); refetched on every visit. */
export function useStoryBook() {
  return useQuery<StoryBook, ApiError>({
    queryKey: queryKeys.storyBook,
    queryFn: ({ signal }) => storyBookApi.get(signal),
    staleTime: 0,
  });
}

/** Save (create/update/restore) or delete one answer. */
export function useAnswerMutation(area: PromptArea, key: string) {
  const qc = useQueryClient();
  return useMutation<unknown, ApiError, AnswerInput | null>({
    mutationFn: (input) => (input ? promptsApi.save(area, key, input) : promptsApi.remove(area, key)),
    // The area root covers the list, this prompt and its files. Billing carries the shared trial question count: it
    // refreshes too, but the save doesn't wait for it (waiting let the list re-render mid-save).
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.billing });
      return qc.invalidateQueries({ queryKey: queryKeys.prompts(area) });
    },
  });
}

/** Trial Step 7: unlink memories from a My Story answer (removal only; open even when writing is not). */
export function useUnlinkMemory(key: string) {
  const qc = useQueryClient();
  return useMutation<unknown, ApiError, string>({
    mutationFn: (memoryId) => promptsApi.unlinkMemories(key, [memoryId]),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.prompts('my-story') }),
  });
}

/** Phase 15A: the My Wishes notice (informational; never gates My Wishes). */
export function useWishesNotice() {
  return useQuery<WishesNotice, ApiError>({
    queryKey: queryKeys.wishesNotice,
    queryFn: ({ signal }) => wishesNoticeApi.get(signal),
  });
}

/**
 * Funeral songs (My Wishes). Every write refetches the list afterwards, so a
 * failed save or reorder always shows what the server really holds.
 */
function useWishSongWrite<V, R = unknown>(fn: (v: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation<R, ApiError, V>({
    mutationFn: fn,
    onSettled: () => qc.invalidateQueries({ queryKey: queryKeys.wishSongs }),
  });
}

export const wishSongs = {
  useList: () =>
    useQuery<WishSong[], ApiError>({ queryKey: queryKeys.wishSongs, queryFn: ({ signal }) => wishSongsApi.list(signal) }),
  /** Create (no id) or update one song. */
  useSave: () =>
    useWishSongWrite(({ id, input }: { id?: string; input: WishSongInput }) =>
      id ? wishSongsApi.update(id, input) : wishSongsApi.create(input),
    ),
  useRemove: () => useWishSongWrite((id: string) => wishSongsApi.remove(id)),
  /** Shows the new order at once; a failure restores the server's order. */
  useReorder: () => {
    const qc = useQueryClient();
    return useMutation<WishSong[], ApiError, WishSong[], { previous?: WishSong[] }>({
      mutationFn: (songs) => wishSongsApi.reorder(songs.map((s) => s.id)),
      onMutate: async (songs) => {
        await qc.cancelQueries({ queryKey: queryKeys.wishSongs });
        const previous = qc.getQueryData<WishSong[]>(queryKeys.wishSongs);
        qc.setQueryData(queryKeys.wishSongs, songs);
        return { previous };
      },
      onError: (_error, _songs, context) => qc.setQueryData(queryKeys.wishSongs, context?.previous),
      onSettled: () => qc.invalidateQueries({ queryKey: queryKeys.wishSongs }),
    });
  },
};

/** Phase 14B / 15B: a new draft from a My Story answer or a wish; it joins the Messages lists. */
export function useAnswerMessage(area: PromptArea, key: string) {
  const qc = useQueryClient();
  return useMutation<Message, ApiError, MemoryMessageInput>({
    mutationFn: (input) => promptsApi.createMessage(area, key, input),
    onSuccess: (m) => {
      qc.setQueryData(queryKeys.message(m.id), m);
      return qc.invalidateQueries({ queryKey: queryKeys.messages });
    },
  });
}
