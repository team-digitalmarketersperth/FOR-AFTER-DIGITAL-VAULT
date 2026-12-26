import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import { clearLocalDrafts } from '@/lib/local-drafts';
import type { BillingStatus } from '@/lib/api/billing';
import type { PromptArea } from '@/lib/api/prompts';
import type { MediaScope, StorageFilters } from '@/lib/api/media';
import type { MemoryFilters } from '@/lib/api/memory-vault';
import type {
  AuditFilters,
  BillingFilters,
  AdminAccessFilters,
  AiFilters,
  SecurityFilters,
  StorageAssetFilters,
  AdminSupportFilters,
  CaseFilters,
  DeadLetterFilters,
  DeliveryCategory,
  DeliveryFilters,
  ReleaseFilters,
  UserFilters,
} from '@/lib/api/admin';
import { isApiError } from '@/lib/api/errors';

/**
 * Query keys. Everything private is under one of these roots, and
 * resetPrivateCache() removes all of them on login, logout and session expiry,
 * so nothing from one person survives into another's session on a shared
 * browser. Lists are the root key, details add the id, so invalidating a root
 * refreshes both.
 */
export const queryKeys = {
  me: ['auth', 'me'] as const,
  // Set only when the server ended the session (expiry), never on sign-out: { userId, path } of the expired account,
  // so sign-in can say a temporary copy may be waiting and return that same account to the page. Never fetched.
  sessionEnded: ['auth', 'session-ended'] as const,
  // Where sign-in returns that same account to (its page when the session ended); read by every post-sign-in redirect.
  returnTo: ['auth', 'return-to'] as const,
  recipients: ['recipients'] as const,
  recipientPages: ['recipients', 'page'] as const,
  recipientPage: (page: number) => ['recipients', 'page', page] as const,
  recipient: (id: string) => ['recipients', id] as const,
  trustedContacts: ['trusted-contacts'] as const,
  trustedContact: (id: string) => ['trusted-contacts', id] as const,
  messages: ['messages'] as const,
  message: (id: string) => ['messages', id] as const,
  schedule: (messageId: string) => ['messages', messageId, 'schedule'] as const,
  versions: (messageId: string) => ['messages', messageId, 'versions'] as const,
  version: (messageId: string, versionId: string) => ['messages', messageId, 'versions', versionId] as const,
  // Unsaved autosaves; key 'latest' = the newest never-saved new message.
  draft: (type: string, key: string | null) => ['drafts', type, key ?? 'latest'] as const,
  storage: ['storage'] as const,
  // Under 'storage', so one invalidation refreshes totals and the file list.
  storageItems: (filters: StorageFilters) => ['storage', 'items', filters] as const,
  wishesNotice: ['my-wishes', 'notice'] as const,
  wishSongs: ['my-wishes', 'songs'] as const,
  memories: ['memory-vault'] as const,
  memoryList: (filters: MemoryFilters) => ['memory-vault', 'list', filters] as const,
  memoryTags: ['memory-vault', 'tags'] as const,
  memory: (id: string) => ['memory-vault', id] as const,
  // Nested under the owner, so owner invalidation covers its media too.
  // 'recipient/messages' → ['recipient', 'messages', …]: portal media stays in the portal namespace.
  media: (scope: MediaScope) => [...scope.kind.split('/'), scope.id, 'media'],
  mediaAccess: (scope: MediaScope, assetId: string) => [...scope.kind.split('/'), scope.id, 'media', assetId, 'access'],
  prompts: (area: PromptArea) => [area] as const,
  prompt: (area: PromptArea, key: string) => [area, key] as const,
  // Under the My Story root, so saving or deleting an answer refreshes the book.
  storyBook: ['my-story', 'book'] as const,
  // The signed-in Customer's own death-verification case (Step 15 safety UI).
  deathVerification: ['death-verification', 'me'] as const,
  // Dashboard setup progress (GET /users/me/readiness).
  readiness: ['readiness'] as const,
  // Dashboard "Needs your attention" (GET /users/me/attention).
  attention: ['attention'] as const,
  // Read-only delivery plan (GET /users/me/delivery-timeline).
  deliveryTimeline: ['delivery-timeline'] as const,
  // The Customer's own Recent changes (GET /users/me/activity).
  activity: (page: number, limit: number) => ['activity', page, limit] as const,
  // Plan and access (Step 10); cleared on sign-out like every Customer query.
  billing: ['billing'] as const,
  contentExport: ['content-export'] as const,
  // Updated Plans Step 5: private like everything here (cleared on sign-in, sign-out and session expiry).
  assistantUsage: ['assistant', 'usage'] as const,
  // Customer support (cleared with every other Customer query on sign-out).
  supportRequests: ['support'] as const,
  supportPage: (page: number) => ['support', 'page', page] as const,
  supportRequest: (id: string) => ['support', id] as const,
};

/**
 * Recipient and Trusted Contact portals: separate principals with their own
 * sessions, so their data lives under their own root and a 401 there ends only
 * that portal's session, never the Customer's (and vice versa).
 */
export type Portal = 'recipient' | 'trusted-contact';
export const portalKeys = {
  me: (portal: Portal) => [portal, 'me'] as const,
  releasedMessages: ['recipient', 'messages'] as const,
  releasedMessage: (id: string) => ['recipient', 'messages', id] as const,
  accounts: ['trusted-contact', 'accounts'] as const,
  // Under accounts: invalidating the list refreshes each account too.
  account: (trustedContactId: string) => ['trusted-contact', 'accounts', trustedContactId] as const,
  caseStatus: (trustedContactId: string) =>
    ['trusted-contact', 'accounts', trustedContactId, 'death-verification'] as const,
  evidence: (trustedContactId: string) =>
    ['trusted-contact', 'accounts', trustedContactId, 'death-verification', 'evidence'] as const,
};
const isPortal = (value: unknown): value is Portal => value === 'recipient' || value === 'trusted-contact';

/** Forgets one portal's data; its /me becomes null so its gate returns to sign-in. */
export async function resetPortalCache(client: QueryClient, portal: Portal, me: unknown = null) {
  const meKey = portalKeys.me(portal);
  await client.cancelQueries({ queryKey: meKey });
  client.removeQueries({ queryKey: [portal], predicate: ({ queryKey }) => queryKey[1] !== 'me' });
  client.setQueryData(meKey, me);
}

/**
 * Admin portal. Everything lives under ['admin', …]; key[1] === 'sign-in' holds
 * the in-memory MFA challenge and the "session expired" flag, never fetched.
 */
export const adminKeys = {
  me: ['admin', 'me'] as const,
  challenge: ['admin', 'sign-in', 'challenge'] as const,
  expired: ['admin', 'sign-in', 'expired'] as const,
  dashboard: ['admin', 'dashboard'] as const,
  announcements: ['admin', 'announcements'] as const,
  users: ['admin', 'users'] as const,
  userList: (f: UserFilters) => ['admin', 'users', 'list', f] as const,
  user: (id: string) => ['admin', 'users', id] as const,
  cases: ['admin', 'death-verifications'] as const,
  caseList: (f: CaseFilters) => ['admin', 'death-verifications', 'list', f] as const,
  case: (id: string) => ['admin', 'death-verifications', id] as const,
  afterDeath: (caseId: string) => ['admin', 'death-verifications', caseId, 'after-death'] as const,
  auditLogs: ['admin', 'audit-logs'] as const,
  auditList: (f: AuditFilters) => ['admin', 'audit-logs', 'list', f] as const,
  auditLog: (id: string) => ['admin', 'audit-logs', id] as const,
  queues: ['admin', 'queues'] as const,
  failedJobs: (queue: string, page: number) => ['admin', 'queues', queue, 'failed', page] as const,
  // Under queues: every queue refresh also re-reads dead letters.
  deadLetters: (f: DeadLetterFilters) => ['admin', 'queues', 'dead-letters', f] as const,
  deadLetter: (id: string) => ['admin', 'queues', 'dead-letters', id] as const,
  releases: ['admin', 'releases'] as const,
  releaseList: (f: ReleaseFilters) => ['admin', 'releases', 'list', f] as const,
  release: (reference: string) => ['admin', 'releases', reference] as const,
  deliveries: ['admin', 'deliveries'] as const,
  systemHealth: ['admin', 'system', 'health'] as const,
  billingAccounts: (f: BillingFilters) => ['admin', 'billing', f] as const,
  adminAccounts: (f: AdminAccessFilters) => ['admin', 'access', 'list', f] as const,
  adminAccount: (id: string) => ['admin', 'access', id] as const,
  aiOperations: (f: AiFilters) => ['admin', 'system', 'ai', f] as const,
  securityList: (f: SecurityFilters) => ['admin', 'security', 'list', f] as const,
  securityEvent: (reference: string) => ['admin', 'security', reference] as const,
  storageList: (f: StorageAssetFilters) => ['admin', 'storage', 'list', f] as const,
  storageAsset: (reference: string) => ['admin', 'storage', reference] as const,
  supportList: (f: AdminSupportFilters) => ['admin', 'support', 'list', f] as const,
  supportRequests: ['admin', 'support'] as const,
  supportRequest: (id: string) => ['admin', 'support', id] as const,
  deliveryList: (f: DeliveryFilters) => ['admin', 'deliveries', 'list', f] as const,
  delivery: (category: DeliveryCategory, reference: string) => ['admin', 'deliveries', category, reference] as const,
};

const isMe = (key: readonly unknown[]) => key[0] === 'auth' && key[1] === 'me';
const isAdminMe = (key: readonly unknown[]) => key[0] === 'admin' && key[1] === 'me';

/**
 * Admins have their own session cookie (for_after_admin_session), so an admin
 * sign-in, sign-out or expiry only touches ['admin', …]. The Customer, Recipient
 * and Trusted Contact sessions in the same browser are separate and stay.
 */
export function dropAdminData(client: QueryClient) {
  client.removeQueries({ queryKey: ['admin'], predicate: ({ queryKey }) => !isAdminMe(queryKey) });
}

export async function resetAdminCache(client: QueryClient, me: unknown = null) {
  await client.cancelQueries({ queryKey: adminKeys.me });
  dropAdminData(client);
  client.setQueryData(adminKeys.me, me);
}

/** Server ended the admin session (idle timeout, suspension, …): sign-in explains why. */
export async function endAdminSession(client: QueryClient) {
  await resetAdminCache(client, null);
  client.setQueryData(adminKeys.expired, true);
}

/**
 * The Customer changed (login, logout, expiry): drops every private query except
 * the separate admin session's; auth/me is written in place so gates react.
 */
export type SessionEnded = { userId: string; path: string };

export async function resetPrivateCache(client: QueryClient, user: unknown, expired = false) {
  const prev = client.getQueryData<{ id?: string } | null>(queryKeys.me)?.id;
  const ended = client.getQueryData<SessionEnded>(queryKeys.sessionEnded);
  // Trial Step 7: words kept in this tab never outlive the person who typed them. Sign-in keeps only that account's;
  // sign-out removes all; expiry keeps only the expired account's (a second 401 after the first, with no account known
  // any more, changes nothing).
  if (!expired) clearLocalDrafts((user as { id?: string } | null)?.id);
  else if (prev) clearLocalDrafts(prev);
  await client.cancelQueries({ queryKey: queryKeys.me });
  client.removeQueries({ predicate: ({ queryKey }) => !isMe(queryKey) && queryKey[0] !== 'admin' });
  const next = expired ? (prev ? { userId: prev, path: window.location.pathname } : ended) : undefined;
  if (next) client.setQueryData(queryKeys.sessionEnded, next);
  // Only the account whose session ended goes back to its page; anyone else starts at the dashboard.
  const back = (user as { id?: string } | null)?.id;
  if (back && ended?.userId === back) client.setQueryData(queryKeys.returnTo, ended.path);
  client.setQueryData(queryKeys.me, user);
}

// Retrying cannot fix these: the answer will be the same (or, for 429, retrying
// is exactly what the rate limit asks us not to do).
const NO_RETRY_STATUSES = new Set([400, 401, 403, 404, 409, 429]);

export function makeQueryClient() {
  // A 401 from a data call means that principal's session ended (expired,
  // logged out in another tab, account suspended or no longer eligible): forget
  // its data and let its gate return to its own sign-in. Sign-in calls are
  // exempt: their 401 is a wrong password or code, left to the form.
  const onError = (error: unknown, key: readonly unknown[] | undefined) => {
    // A trial refusal, or a 402 (Step 6: e.g. the trial ended while a form was open), means the page's view of the
    // plan was stale: re-read it so the locks and the notice catch up.
    if (isApiError(error) && (error.code === 'PAID_FEATURE' || error.code === 'TRIAL_LIMIT' || error.code === 'TIER_REQUIRED' || error.code === 'PLAN_LIMIT' || error.kind === 'plan_required')) {
      void client.invalidateQueries({ queryKey: queryKeys.billing });
    }
    if (!isApiError(error) || error.kind !== 'unauthenticated') return;
    if (key?.[0] === 'login' || key?.[1] === 'sign-in') return;
    if (key?.[0] === 'admin') void endAdminSession(client);
    else if (isPortal(key?.[0])) void resetPortalCache(client, key[0]);
    else void resetPrivateCache(client, null, true);
  };
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError: (error, query) => onError(error, query.queryKey) }),
    mutationCache: new MutationCache({
      onError: (error, _vars, _ctx, mutation) => onError(error, mutation.options.mutationKey),
    }),
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        refetchOnWindowFocus: true,
        retry: (failureCount, error) =>
          !(isApiError(error) && error.status && NO_RETRY_STATUSES.has(error.status)) &&
          failureCount < 2,
      },
      // Every write runs exactly once per click.
      mutations: { retry: false },
    },
  });
  // Updated Plans Step 8: storage and AI allowances follow the plan in force. When the billing answer changes access
  // or tier (trial started, checkout confirmed, a webhook tier change), re-read both so no meter shows the previous
  // plan's limit. Usage itself is never reset here; the server keeps the month's count.
  let plan: string | undefined;
  client.getQueryCache().subscribe((e) => {
    if (e.type !== 'updated' || e.action.type !== 'success' || e.query.queryKey[0] !== queryKeys.billing[0]) return;
    const b = e.query.state.data as BillingStatus | undefined;
    if (!b) return;
    const next = `${b.state}:${b.hasAccess}:${b.productTier?.tier ?? ''}`;
    if (plan !== undefined && next !== plan) {
      void client.invalidateQueries({ queryKey: queryKeys.storage });
      void client.invalidateQueries({ queryKey: queryKeys.assistantUsage });
    }
    plan = next;
  });
  return client;
}
