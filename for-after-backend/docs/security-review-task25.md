# Task 25: security review and cleanup record

Public-safe record. No secrets, account names or customer data. Baseline: `e38a0d1`, the revision live on 2026-12-26.

"Checked here" means Claude Code read the code, ran the test or made a signed-out/read-only request. It covers the
code and what a signed-out visitor can see.

## Findings

| Finding | Severity | Evidence | Fix | Tests | Live status | Remaining action |
|---|---|---|---|---|---|---|
| 1. A signed-in cookie could be kept alive without end: the session store renews its expiry on every request | Medium | `SessionAuthGuard` had no age check; new test fails on the old code | Customer and admin sessions end `SESSION_TTL_SECONDS` after sign-in | `admin-mfa.service.spec.ts` | Not deployed | Merge, deploy. Sessions older than 7 days must sign in again |
| 2. Private Customer answers had no `Cache-Control` header | Medium | Live `GET /api/v1/auth/me` returned none; new test fails on the old code | `no-store` on every `/api/v1` answer | `app.setup.spec.ts`, `admin.e2e-spec.ts` | Not deployed | Merge, deploy, read the header back |
| 3. No limit on how fast one account can write content or ask for upload links | Medium | No throttle on those routes | 300 changes a minute per account in `CustomerGuard` | `customer.guard.spec.ts` | Not deployed | Merge, deploy |
| 4. The breach guide named the wrong place for admin sessions, so a wipe would have left admins signed in | Medium | `src/main.ts` stores them under `for_after:admin_sess:*` | Guide corrected | Document only | Not merged | Merge |
| 5. `/API/V1/ADMIN` used the Customer cookie because the path check was case-sensitive | Low | New test; access was still refused without admin MFA | Case-insensitive check | `app.setup.spec.ts` | Not deployed | Merge, deploy |
| 6. Known-vulnerable packages with an in-range fix: axios, es-toolkit, minimatch (backend); parse5, postcss-selector-parser (frontend) | High by advisory; no reachable path found in this app | `npm audit` | Lock files updated, no major versions | Full suites | Not deployed | Merge, deploy |
| 7. `mysql2` through the Prisma tool | High by advisory, not reachable: the app connects to PostgreSQL only | `npm ls mysql2`, no import in `src` | None in Prisma 7; Prisma 8 is a major upgrade | None | Present | Owner accepts, or schedules Prisma 8 |
| 8. `effect` through the Prisma tool | High by advisory | Latest Prisma 7 still pins 3.20.0 | None in Prisma 7 | None | Present | Accepted by the owner until 2027-01-31 |

Account and provider settings that only the owner can change are tracked outside this public repository.

Checked and sound: ownership checks, server-side roles, admin MFA, one-time and reset links, login limits, webhook signature
and duplicate handling, no access from the payment success page, origin checks (old address, website and `null` refused),
hidden API documentation and health routes, no public database, Redis or scanner address, current backups.

"Not secure" on the plan page was not reproduced: the page redirects to HTTPS and sends HSTS. The cause is unproven.
