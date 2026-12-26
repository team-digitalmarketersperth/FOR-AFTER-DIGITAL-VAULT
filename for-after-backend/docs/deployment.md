# ☁️ For After — Deployment & Infrastructure

> Where For After runs, how it is shipped, and what production needs. **Production runs on Railway** at
> `https://app.forafter.com.au` (§2 and the domain, cookie and origin settings in §5 are checked against it). The AWS parts below are the earlier target
> design.

| | |
|---|---|
| **Region** | AWS Sydney (`ap-southeast-2`), for Australian data residency |
| **Status** | 🟡 Production live on Railway, billing off; open items in [task.md](task.md) (Tasks 22 and 27, phases 26–27) |
| **Related** | [Development guide](development-guide.md) · [Security](security.md) · [Incident response](incident-response.md) |

## 🧭 Contents

1. [Infrastructure components](#1-infrastructure-components)
2. [Domain architecture](#2-domain-architecture)
3. [CI/CD pipeline](#3-cicd-pipeline)
4. [Docker](#4-docker)
5. [Environment variables and secrets](#5-environment-variables-and-secrets)
6. [Production readiness blockers](#6-production-readiness-blockers)
7. [Monitoring and alerting](#7-monitoring-and-alerting)
8. [Backups](#8-backups)
9. [TLS](#9-tls)

---

## 1. Infrastructure components

| Component | Target |
|---|---|
| Marketing site | Managed WordPress hosting |
| Next.js frontend | Container on AWS ECS / App Runner, or Vercel |
| NestJS backend | Docker container on AWS ECS / App Runner |
| PostgreSQL | Managed (AWS RDS or Supabase), Sydney region |
| Redis | Managed (AWS ElastiCache or Upstash): sessions, OTP challenges, rate limits, BullMQ |
| Media (photo, audio, video) | ImageKit, private files and signed URLs (Phase 12). Legacy B2 bucket read-only for old rows |

---

## 2. Domain architecture

| Application | Domain | Platform |
|---|---|---|
| Marketing site | `forafter.com.au` | WordPress |
| User application | `app.forafter.com.au` | Next.js |
| API | no public domain: `https://app.forafter.com.au/api/v1`, proxied by the app over the private network | NestJS |

Login cookies are host-only on `app.forafter.com.au`. They are never shared with the marketing site (§5).

---

## 3. CI/CD pipeline

GitHub Actions, in this order:

```mermaid
flowchart LR
    Lint --> TypeCheck
    TypeCheck --> Unit[Unit Tests<br>Vitest]
    Unit --> E2E[E2E Tests<br>Vitest + Playwright]
    E2E --> Build[Docker Build]
    Build --> Staging[Deploy Staging]
    Staging --> Approve{Manual approval}
    Approve --> Prod[Deploy Production]
```

---

## 4. Docker

- Multi-stage `Dockerfile` for the NestJS backend to keep images small and secure.
- Alpine or distroless Node.js base images.
- Two processes from one image/build (Phase 17B): the API (`node dist/main.js`, HTTP, queue producers only) and the
  worker (`node dist/worker.js`, every BullMQ consumer and reconciler, no HTTP). Both need `DATABASE_URL` and `REDIS_URL`
  (or `QUEUE_REDIS_URL`); only the API needs session/HTTP settings. Run at least one worker at all times, or nothing is
  released or emailed. More workers are safe (idempotent jobs, no leader election). See
  [`message-release.md` §3](message-release.md#3-components).
- The worker handles SIGTERM/SIGINT gracefully (finishes the active job, then closes Redis and PostgreSQL); give it a
  stop timeout of at least 30 s.
- **Planned, not deployed:** Firebase App Hosting (Next.js) + Cloud Run API (NestJS HTTP) + a separate Cloud Run worker
  with minimum 1 instance and instance-based billing. The worker listens on no port; a Cloud Run *worker pool* fits as is,
  a Cloud Run *service* would need a tiny `/health` listener on `PORT` added to `src/worker.ts`. The Railway client demo
  still runs a single API service (its workers are whatever that deployed build contains).

---

## 5. Environment variables and secrets

> 🔒 All secrets and configuration come from environment variables. **Never commit secrets.** In production, values
> are injected via AWS Parameter Store or AWS Secrets Manager (no `.env` files on servers).

### Required secrets (startup fails without them)

| Secret | Since | Notes |
|---|:--:|---|
| `SESSION_SECRET` | Step 2 | 32+ characters, different per environment |
| `DATABASE_URL`, `REDIS_URL` | Steps 1–2 | managed PostgreSQL / Redis (TLS: `rediss://`) |
| `RECIPIENT_OTP_PEPPER` | Step 13 | 32+ characters |
| `TRUSTED_CONTACT_OTP_PEPPER` | Step 14 | 32+ characters, **different** from the Recipient pepper |
| `IMAGEKIT_PUBLIC_KEY`, `IMAGEKIT_PRIVATE_KEY`, `IMAGEKIT_URL_ENDPOINT` | Phase 12 | a **separate production ImageKit account**; the private key is backend-only (never `NEXT_PUBLIC_*`) |
| `CLAMAV_HOST` (+ `CLAMAV_PORT`) | Phase 12B | a reachable clamd (e.g. the `clamav/clamav` image as a private service) with `CLAMD_CONF_StreamMaxLength` ≥ 110M; without it every upload fails closed (503) |
| `OBJECT_STORAGE_*` credentials | Step 7 | **legacy, optional**: only while live B2 rows remain (`docs/media-storage.md` §2c) |

### Production settings

| Variable | Production value |
|---|---|
| `NODE_ENV` | `production` (Secure cookies; `TRUST_PROXY_HOPS` is then required) |
| `TRUST_PROXY_HOPS` | `2` on Railway |
| `COOKIE_DOMAIN`, `RECIPIENT_COOKIE_DOMAIN`, `TRUSTED_CONTACT_COOKIE_DOMAIN` | **unset** (host-only cookies on `app.forafter.com.au`, which proxies `/api/v1`); a parent domain would send sessions to the WordPress host |
| `FRONTEND_URL` | `https://app.forafter.com.au` only; it also builds the Checkout and portal return addresses |
| `WORDPRESS_URL` | **unset**: the website only links to the app |
| `EMAIL_PROVIDER` | `microsoft` (Microsoft Graph `sendMail`; startup refuses anything but `microsoft`/`resend` in production) |
| `MS_TENANT_ID`, `MS_CLIENT_ID`, `MS_SENDER_MAILBOX`, `EMAIL_FROM` | the Entra ID app registration and the sender mailbox ([email setup](email-production-setup.md) §7) |
| `MS_CLIENT_SECRET` | secret manager only, and development only: production should use a certificate or federated credential (not implemented yet, §7). **Pending:** live tenant verification |
| `APP_BASE_URL` | `https://app.forafter.com.au` (https required) |
| `DEATH_VERIFICATION_SAFEGUARD_SECONDS` | `1209600` (14 days) or the approved value; **never** a testing value like 60 |
| `STORAGE_LIMIT_BYTES` | per-Customer storage limit; default 5 GiB (Phase 12C, approved 2026-10-08). An enforced active trial gets 100,000,000 bytes instead (`billing.md` §8) |
| `BILLING_ENABLED`, `BILLING_ENFORCE_FROM` | **API only** (the worker reads neither). Selling plans is off unless `BILLING_ENABLED` is exactly `true` (customers without a plan stay read-only either way; never set `BILLING_REQUIRE_PLAN=false` in production); then `BILLING_ENFORCE_FROM` (ISO instant) is required and a missing/invalid value stops the API at startup. Full list: `billing.md` §2 |
| `MEDIA_MALWARE_SCAN_TIMEOUT_MS` | 120000 (download + scan of one file) |

### One-off tasks

- After deploying Step 13 over existing releases: `npm run backfill:access-grants` (dry run), then `-- --apply`.
- Step 14–15 migrations (`add_death_report_intake`, `death_report_owner_deletion`, `add_death_verification_workflow`)
  are additive; run `npx prisma migrate deploy`. Existing Step 14 cases are picked up by the death reconciler.
- Admin accounts: register, then set `User.role` to `ADMIN` in PostgreSQL (no sign-up path). Step 16 adds admin 2FA.
- Phase 12 media move (once per environment that still has B2 media): back up the database, set `IMAGEKIT_*` and
  `CLAMAV_HOST` (clamd running), `npx prisma migrate deploy`, then `npm run migrate:b2-to-imagekit` (dry run) and
  `-- --apply`; check each migrated row (private ImageKit file, size, signed `200` / unsigned refused) and that no live
  B2 row remains. Never `migrate reset` or `db push`. The B2 bucket stays as a backup until its deletion is approved.

---

## 6. Production readiness blockers

These must be solved before Recipients or Trusted Contacts can use production:

| Blocker | Why |
|---|---|
| **Email provider** for OTP and safety notices (Step 17) | With `disabled` mode, codes and safety notices are never sent, so the Recipient Portal, Trusted Contact sign-in and death verification cannot be used |
| **Admin 2FA** (Step 16) | Admins can verify deaths; production must not rely on a password alone |
| ~~**Death-case reopening rule**~~ ✅ | Resolved in Phase 10: a report after `CANCELLED`/`REJECTED` opens a new case ([death-verification.md](death-verification.md) §1.1) |
| **Throttler storage in Redis** | Register/login limits are counted in memory per instance |
| **Separate production media account** | Development uses the development ImageKit account; production needs its own keys (`IMAGEKIT_*`) |
| **clamd service** | Every upload is malware-scanned and fails closed; a deployed API needs a reachable clamd (`CLAMAV_HOST`) |
| **Deployed B2 media** | The Railway demo predates Phase 12: migrate its B2 rows to ImageKit before removing the legacy adapter |
| **Frontend** | Next.js app built locally (Steps 17–19) but not yet deployed; needs a CSP, the production cookie domain and the storage bucket CORS rule before launch ([task.md](task.md)) |

---

## 7. Monitoring and alerting

| Area | Tool |
|---|---|
| Telemetry, logs, traces | NestJS Observe (built in; enabled when keys are set) |
| Error tracking | Sentry (`@sentry/nestjs`), planned |
| Uptime | UptimeRobot, planned |
| Health checks | `GET /health/database`, `GET /health/redis` (built; custom controller) |
| Queue metrics | BullMQ dashboard, planned |
| Infrastructure | AWS CloudWatch (logs, CPU, memory) |
| Dead letters + ops alerts | Built (Phase 17, 2026-10-17), see below |

### Dead letters and operational alerts (Phase 17)

- **Who owns it:** the **worker** (`src/worker.ts` → `QueueWorkersModule`). It records a `DeadLetterJob` row when a
  `message-release`, `death-verification` or `email-delivery` job has used all its retries, and runs the alert
  reconciler. The API process runs none of this; it only serves the Admin views.
- **Alerts are out of band:** one email per new dead letter, sent directly through `EmailProvider` (Microsoft Graph), never via the
  `email-delivery` queue, so a broken email queue cannot block or loop its own alert. Content: queue, job id, entity
  type + id, attempts, error code. No customer data, payloads or provider responses.
- **Configuration (worker service):**

  | Variable | Notes |
  |---|---|
  | `OPS_ALERT_EMAIL` | **Required in production**: a monitored operations inbox. Unset → alerts are recorded `NOT_CONFIGURED` and only logged |
  | `OPS_ALERT_RECONCILE_INTERVAL_SECONDS` | default `300`, `0` = off. Retries `PENDING`/`FAILED` alerts from the last 24 h, 20 per pass, each at most once per 15 min |
  | `EMAIL_PROVIDER`, `MS_*`, `EMAIL_FROM*` | the worker needs them to send alerts (it already has them for release emails) |

- **Testing safely:** never break a real job. Record one synthetic dead letter through `DeadLetterService.record()` (a
  made-up job id, no entity) in a one-off script with `OPS_ALERT_RECONCILE_INTERVAL_SECONDS=0`, check the inbox, then
  `resolve()` the row. Verified locally on 2026-10-17. E2E runs force `EMAIL_PROVIDER=disabled` and turn the reconciler off.
- **Retrying:** Admin → Queues → Dead letters → Retry (`POST /admin/system/dead-letters/:id/retry`). The job is rebuilt
  from the entity id and current PostgreSQL state (never the old payload), the worker re-checks everything, and the row
  becomes `RESOLVED` only when that run completes. Each retry is audited.
- **Post-MVP:** queue-health alerts (waiting-job backlog / oldest-job age, repeated Redis connection failures, recovery
  notices). Today a stuck queue shows in `GET /admin/system/queues` and in failed jobs, but sends no alert.

---

## 8. Backups

- **PostgreSQL:** automated point-in-time recovery (PITR).
- **Object storage:** bucket versioning against accidental overwrites/deletions.
- **Restore tests** are mandatory, not optional.

**Retention: four separate things (Task 24).** No duration below has been legally checked. Nothing deletes content because a plan ended or a person died.

| What | Today | Decision still needed |
|---|---|---|
| Customer content | Kept, read-only after the plan ends. The 30-day and 7-day removal emails are built and off | Legal check of the 90-day direction, then a removal process, then the emails |
| Death evidence | Kept with the case. Opened only by staff, through signed links | How long, who may delete it, and what proof of the decision is kept |
| Billing and audit records | Audit rows can't be changed or deleted. Stripe keeps its own invoices | How long the law requires, from the accountant or lawyer |
| Backups | Deleting something live does not remove it from backups made earlier | A stated lifetime for each kind of backup, and what happens to deleted data after a restore |

---

## 9. TLS

- All domains use HTTPS with TLS 1.3.
- Certificates managed by AWS Certificate Manager (ACM); the load balancer terminates TLS.
