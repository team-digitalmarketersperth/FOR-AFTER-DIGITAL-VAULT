/**
 * Trial Step 7 (approved): when the server refuses an autosave because the plan doesn't include editing (402), the
 * unsaved words are kept in this browser tab only (sessionStorage), so a reload or a trip to the plan page doesn't lose
 * them. Never permanent: the tab closing, sign-out, another person signing in or clearing site data removes them, and
 * the app says "Not saved to your account." Keys carry the account id, so one person's text is never offered to another.
 * Every access is guarded: storage can be unavailable (private mode, blocked site data) and then nothing is kept.
 */
const PREFIX = 'for-after:unsaved:';

/** baseRevision: the saved revision these words were typed over, when the editor has one (a stale copy is read-only). */
export type LocalDraft<P> = { payload: P; updatedAt: string; baseRevision?: string };

export const localDraftKey = (userId: string, type: string, key: string | null) =>
  `${PREFIX}${userId}:${type}:${key ?? 'new'}`;

export function readLocalDraft<P>(storageKey: string): LocalDraft<P> | null {
  try {
    const raw = sessionStorage.getItem(storageKey);
    return raw ? (JSON.parse(raw) as LocalDraft<P>) : null;
  } catch {
    return null;
  }
}

/** False when storage is unavailable or full: then nothing was kept, and the app must not say it was. */
export function writeLocalDraft(storageKey: string, payload: unknown, baseRevision?: string): boolean {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify({ payload, updatedAt: new Date().toISOString(), baseRevision }));
    return true;
  } catch {
    // Unavailable or full: the text stays in the open form, as before.
    return false;
  }
}

/** Whether this tab holds any kept copy for this account (read only to word the sign-in notice). */
export function hasLocalDrafts(userId: string) {
  try {
    for (let i = 0; i < sessionStorage.length; i++) if (sessionStorage.key(i)?.startsWith(`${PREFIX}${userId}:`)) return true;
  } catch {
    // Unavailable: nothing kept.
  }
  return false;
}

export function dropLocalDraft(storageKey: string) {
  try {
    sessionStorage.removeItem(storageKey);
  } catch {
    // Nothing to do.
  }
}

/**
 * On sign-in: removes every kept draft that isn't this account's. On sign-out: all of them. On session expiry only the
 * expired account's copies stay (keepUserId = that account), so its unsaved words survive re-authentication but are
 * never offered to anyone else: every read is by this account's key, and the next sign-in by another account removes them.
 */
export function clearLocalDrafts(keepUserId?: string | null) {
  try {
    const keep = keepUserId ? `${PREFIX}${keepUserId}:` : null;
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const k = sessionStorage.key(i);
      if (k?.startsWith(PREFIX) && !(keep && k.startsWith(keep))) sessionStorage.removeItem(k);
    }
  } catch {
    // Nothing to do.
  }
}
