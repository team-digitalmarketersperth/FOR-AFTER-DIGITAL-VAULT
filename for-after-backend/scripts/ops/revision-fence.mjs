// Operational switch for the revision write fence (migration 20261210090000_revision_write_fence).
//
//   node scripts/ops/revision-fence.mjs status            --confirm <database name>
//   node scripts/ops/revision-fence.mjs off               --confirm <database name>
//   node scripts/ops/revision-fence.mjs on --since <ISO>  --confirm <database name>
//
// Rollback to a build without revisions: prefer leaving the fence ON (the old build can read everything; its
// content and recipient/tag edits are refused, nothing is lost). Switch it OFF only if the old build must edit.
// While off, old-build edits do not advance `revision`, so a client that loaded a row before the rollback could
// later save over them unnoticed. `on --since <the time it went off>` closes that: in the same transaction that
// re-enables the fence it adds 1 to `revision` on every fenced row changed since then (Prisma sets updatedAt on
// every update, including the parent of a recipient or tag change), so those stale clients get STALE_EDIT.
// Extra bumps only cause an extra "changed elsewhere" prompt, never a lost edit. Data is otherwise untouched.
// Needs DATABASE_URL. --confirm must name the database it points at.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const pg = require('pg');

const FENCED = ['Message', 'MemoryVaultItem', 'Recipient', 'TrustedContact', 'MyStoryResponse', 'MyWishResponse'];
const JOINS = ['MessageRecipient', 'MemoryVaultItemTag'];

const [cmd, ...rest] = process.argv.slice(2);
const opt = (name) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const fail = (msg) => {
  console.error(`revision-fence: ${msg}`);
  process.exit(2);
};
if (!['status', 'off', 'on'].includes(cmd)) fail('usage: status | off | on --since <ISO> (each with --confirm <database name>)');
const url = process.env.DATABASE_URL;
if (!url) fail('DATABASE_URL is not set');
const db = decodeURIComponent(new URL(url).pathname.slice(1));
if (opt('confirm') !== db) fail('--confirm must name the database DATABASE_URL points at');
let since;
if (cmd === 'on') {
  since = new Date(opt('since') ?? '');
  if (!opt('since') || Number.isNaN(since.getTime())) fail('on needs --since <ISO time the fence was switched off>');
  if (since > new Date()) fail('--since is in the future');
}

const c = new pg.Client({ connectionString: url });
await c.connect();
const state = async () =>
  (
    await c.query(
      `SELECT c.relname AS "table", t.tgname AS trigger, t.tgenabled <> 'D' AS enabled
         FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE t.tgname IN ('for_after_revision_fence', 'for_after_revision_join_fence') ORDER BY 1`,
    )
  ).rows;
try {
  const before = await state();
  if (before.length !== FENCED.length + JOINS.length) fail(`expected ${FENCED.length + JOINS.length} fence triggers, found ${before.length} (migration not applied?)`);
  if (cmd !== 'status') {
    await c.query('BEGIN');
    const action = cmd === 'on' ? 'ENABLE' : 'DISABLE';
    for (const t of FENCED) await c.query(`ALTER TABLE "${t}" ${action} TRIGGER for_after_revision_fence`);
    for (const t of JOINS) await c.query(`ALTER TABLE "${t}" ${action} TRIGGER for_after_revision_join_fence`);
    if (cmd === 'on') {
      // The fence is already active here: a revision change is exactly what it allows.
      for (const t of FENCED) {
        const { rowCount } = await c.query(`UPDATE "${t}" SET revision = revision + 1 WHERE "updatedAt" >= $1`, [since]);
        console.log(`bumped ${t}: ${rowCount}`);
      }
      const { rowCount } = await c.query(
        `UPDATE "Message" m SET revision = revision + 1
          WHERE m."updatedAt" < $1 AND EXISTS (SELECT 1 FROM "MessageRecipient" r WHERE r."messageId" = m.id AND r."createdAt" >= $1)`,
        [since],
      );
      console.log(`bumped Message (recipient links only): ${rowCount}`);
    }
    await c.query('COMMIT');
    if (cmd === 'off') console.log(`fence OFF at ${new Date().toISOString()}; keep this time for: on --since <it>`);
  }
  const after = await state();
  console.log(`${after.filter((r) => r.enabled).length}/${after.length} fence triggers enabled`);
} catch (err) {
  await c.query('ROLLBACK').catch(() => undefined);
  fail(err instanceof Error ? err.message : String(err));
} finally {
  await c.end();
}
