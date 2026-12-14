import pg from 'pg';
import request from 'supertest';

/**
 * Readiness S2-004: every owner save names the revision it was based on (stale → 409 STALE_EDIT). Suites that are not
 * about concurrency send the current one, as an up-to-date editor would.
 */
const TABLES: [RegExp, string][] = [
  [/\/messages\/([0-9a-f-]{36})$/i, 'Message'],
  [/\/recipients\/([0-9a-f-]{36})$/i, 'Recipient'],
  [/\/trusted-contacts\/([0-9a-f-]{36})$/i, 'TrustedContact'],
  [/\/memory-vault\/([0-9a-f-]{36})$/i, 'MemoryVaultItem'],
];

/** The stored revision of the row a PATCH path names; 1 when there is no such row (the save then gets its own 404). */
export const revisionOf = async (path: string): Promise<number> => {
  const hit = TABLES.map(([re, table]) => [path.match(re)?.[1], table] as const).find(([id]) => id);
  if (!hit) return 1;
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query(`SELECT revision FROM "${hit[1]}" WHERE id = $1::uuid`, [hit[0]]);
    return rows[0]?.revision ?? 1;
  } finally {
    await client.end();
  }
};

/**
 * A guided answer's revision as its owner's editor sees it (GET the prompt; 0 = no saved answer, or not readable).
 * Called while the caller's PUT is already being built on the same Nest server, so it reads through its own throwaway
 * server (supertest otherwise shares, then closes, the caller's ephemeral listener: ECONNREFUSED), with the agent's
 * cookies when it has any.
 */
type Agentish = { app?: unknown; _attachCookies?: (req: unknown) => void };
export const answerRevisionOf = async (caller: object, putPath: string) => {
  const agent = caller as Agentish;
  const server = agent.app as { listeners?: (e: string) => unknown[] } | undefined;
  if (!server) return 0; // a plain request(server) caller has no session: its save is refused before any revision check
  const handler = (server?.listeners?.('request')[0] ?? server) as Parameters<typeof request>[0];
  // Call sites pass either the full route or the part after the global prefix (as written inside api(...)).
  const path = putPath.startsWith('/api/') ? putPath : `/api/v1${putPath}`;
  const req = request(handler).get(path.replace(/\/response$/, ''));
  agent._attachCookies?.(req);
  const res = await req;
  return (res.body as { response?: { revision?: number } } | undefined)?.response?.revision ?? 0;
};
