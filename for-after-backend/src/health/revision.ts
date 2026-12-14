import { readFileSync } from 'node:fs';

/**
 * The deployed commit (12 hex characters), or null. `git archive` writes it into REVISION (.gitattributes
 * export-subst), so it is the archived tree's own commit, not a label typed at deploy time. A checkout keeps the
 * $Format placeholder: null.
 */
export function buildRevision(path = 'REVISION'): string | null {
  try {
    const value = readFileSync(path, 'utf8').trim();
    return /^[0-9a-f]{40}$/.test(value) ? value.slice(0, 12) : null;
  } catch {
    return null;
  }
}
