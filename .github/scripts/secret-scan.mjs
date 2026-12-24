// Fails when a tracked file, or a line added by the pushed commits, looks like a real credential. Prints the rule
// and path only, never the matched text. usage: node .github/scripts/secret-scan.mjs [<base-sha>]
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const RULES = [
  ['stripe-secret-key', /\b[sr]k_(live|test)_[0-9A-Za-z]{20,}/],
  ['stripe-webhook-secret', /\bwhsec_[0-9A-Za-z]{20,}/],
  ['aws-access-key', /\bAKIA[0-9A-Z]{16}\b/],
  ['groq-key', /\bgsk_[0-9A-Za-z]{40,}/],
  ['private-key', /-----BEGIN (RSA |EC |OPENSSH |)PRIVATE KEY-----/],
  ['azure-client-secret', /\b[0-9A-Za-z_~.-]{3}8Q~[0-9A-Za-z_~.-]{31,34}\b/],
  ['url-with-password', /\b(postgres(ql)?|redis|rediss|mysql|mongodb(\+srv)?):\/\/[^:\s/'"]*:[^@\s'"]{8,}@(?!localhost|127\.0\.0\.1|example\.invalid)/i],
  ['twilio-auth-token', /TWILIO_AUTH_TOKEN\s*[=:]\s*['"]?[0-9a-f]{32}\b/],
  ['assigned-app-secret', /\b(SESSION_SECRET|[A-Z_]*_PEPPER|[A-Z_]*ENCRYPTION_KEY|[A-Z_]*CLIENT_SECRET|[A-Z_]*SECRET_ACCESS_KEY|RAILWAY_(API_)?TOKEN)\s*[=:]\s*['"]?[A-Za-z0-9+/=_~.-]{24,}/],
];
// Deliberate placeholders: obviously fake values, never a real credential's shape.
const PLACEHOLDER = /not-a-real-secret|-NotReal_|AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=|ci-not-a-secret|fake-(user|password)|example\.invalid|\$\{\{|<[A-Za-z_-]+>|x{8,}|0{16,}/i;

// Postman's local workspace folder (gitignored) holds real sign-in values as plain variables: refuse it in the tree and in
// pushed history. The generated collection in for-after-backend/postman is separate and synthetic.
const LOCAL_ONLY = /^postman\//;

const bad = new Set();
const check = (text, where) => {
  for (const line of text.split('\n'))
    for (const [rule, re] of RULES) if (re.test(line) && !PLACEHOLDER.test(line)) bad.add(`${rule}: ${where}`);
};
const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 1 << 30 });
for (const f of git('ls-files', '-z').split('\0').filter(Boolean)) {
  if (/(^|\/)\.env(\.|$)/.test(f) && !f.endsWith('.env.example')) bad.add(`tracked-env-file: ${f}`);
  if (LOCAL_ONLY.test(f)) bad.add(`tracked-postman-workspace: ${f}`);
  let b; try { b = readFileSync(f); } catch { continue; }
  if (!b.includes(0)) check(b.toString('utf8'), f);
}
const base = process.argv[2];
if (base && !/^0+$/.test(base)) {
  // By name, so renames, quoted paths and files added in a merge commit are seen too (the patch below shows none of them).
  for (const f of git('log', '-m', '--no-renames', '--diff-filter=d', '--name-only', '-z', '--format=', `${base}..HEAD`).split('\0'))
    if (LOCAL_ONLY.test(f.trim())) bad.add(`tracked-postman-workspace: history ${f.trim()}`);
  let file = '';
  for (const line of git('log', '-p', '--no-color', '--format=', `${base}..HEAD`).split('\n')) {
    if (line.startsWith('diff --git ')) file = line.split(' b/')[1] ?? '';
    else if (line.startsWith('+') && !line.startsWith('+++')) check(line.slice(1), `history ${file}`);
  }
}
if (bad.size) { for (const b of bad) console.error(`possible credential (${b})`); process.exit(1); }
console.log('secret scan: no credential patterns found');
