# ⚖️ For After — Death Verification Workflow

> From a Trusted Contact's report to the release of death-triggered Messages. Human-in-the-loop by design: a report is
> never proof, a safeguard window protects the account holder, and only an explicit admin decision verifies a death.

| | |
|---|---|
| **Built** | Report intake (Step 14) · safety notice, safeguard window, confirm-alive, admin verify/reject, death-trigger activation and release (Step 15) |
| **Frontend** | Step 19 (`for-after-frontend`): Trusted Contact report form and status page; Customer safety banner with "I'm still alive" (confirm-alive) on every dashboard page. Admin review UI is not built |
| **Phase 10** | A Customer has a history of cases: a report after `CANCELLED`/`REJECTED` opens a NEW case (§1.1); at most one open case; `VERIFIED` never reopens |
| **Phase 19A** | Supporting evidence (death certificate etc.): PDF/JPEG/PNG to private storage, malware-scanned, admin secure view; never verifies or releases anything (§2A) |
| **Phase 19B** | Second Trusted Contact confirmation: a case opened with two contacts needs two distinct reporters before admin verify; never verifies or releases anything (§2B) |
| **Related** | [Trusted Contact auth](trusted-contact-auth.md) · [Scheduling](scheduling.md) · [Message release](message-release.md) · [Threat model](../threat-model.md) |

> ⚠️ **REPORT ≠ VERIFICATION ≠ RELEASE.** A Trusted Contact report never marks anyone dead. Two reports never verify
> anything. An elapsed safeguard never verifies anything. Only an authorized admin's explicit decision does, and even
> then each Message is released only after every Step 12 release check passes.

## 🧭 Contents

1. [Lifecycle](#1-lifecycle)
2. [Report intake (Step 14)](#2-report-intake-step-14) · [2A. Supporting evidence (Phase 19A)](#2a-supporting-evidence-phase-19a) · [2B. Second confirmation (Phase 19B)](#2b-second-trusted-contact-confirmation-phase-19b)
3. [Safety notice and safeguard window](#3-safety-notice-and-safeguard-window)
4. [Customer: confirm alive](#4-customer-confirm-alive)
5. [Admin decision](#5-admin-decision)
6. [Death-trigger activation and release](#6-death-trigger-activation-and-release)
7. [Account holder after VERIFIED](#7-account-holder-after-verified)
8. [Queue, reconciliation and failure handling](#8-queue-reconciliation-and-failure-handling)
9. [Data model](#9-data-model)
10. [Audit trail and logging](#10-audit-trail-and-logging)
11. [Who sees what](#11-who-sees-what)
12. [Configuration](#12-configuration)
13. [Testing](#13-testing)
14. [Not built / open decisions](#14-not-built--open-decisions)
15. [Original plan and terminology](#15-original-plan-and-terminology)

---

## 1. Lifecycle

```mermaid
stateDiagram-v2
    [*] --> PENDING_VERIFICATION: Trusted Contact report
    PENDING_VERIFICATION --> SAFEGUARD_ACTIVE: safety notice sent successfully
    SAFEGUARD_ACTIVE --> READY_FOR_REVIEW: safeguardEndsAt passed
    READY_FOR_REVIEW --> VERIFIED: admin verifies
    READY_FOR_REVIEW --> REJECTED: admin rejects
    PENDING_VERIFICATION --> CANCELLED: Customer confirms alive
    SAFEGUARD_ACTIVE --> CANCELLED: Customer confirms alive
    READY_FOR_REVIEW --> CANCELLED: Customer confirms alive
    VERIFIED --> [*]
    REJECTED --> [*]
    CANCELLED --> [*]
```

```text
REPORT → SAFETY NOTICE → SAFEGUARD → READY_FOR_REVIEW → ADMIN VERIFIED → DEATH TRIGGER ACTIVATION → MESSAGE RELEASE
```

| Status | Meaning | Who moves it on |
|---|---|---|
| `PENDING_VERIFICATION` | Report(s) received; safety notice not yet sent | System, once the notice is sent |
| `SAFEGUARD_ACTIVE` | Notice sent; waiting until `safeguardEndsAt` | System (safeguard job / reconciler) |
| `READY_FOR_REVIEW` | Safeguard over; awaiting a human decision | Admin, or the Customer |
| `VERIFIED` ⛔ | Death approved by an admin; death triggers activate | Terminal |
| `REJECTED` ⛔ | Admin could not verify | Terminal |
| `CANCELLED` ⛔ | Customer confirmed they are alive | Terminal |

Terminal cases never move to another state through any API (e.g. no `VERIFIED → CANCELLED`, no
`REJECTED → VERIFIED`, no `CANCELLED → PENDING_VERIFICATION`). Recovery from a wrong decision is a future, separately
designed workflow.

### 1.1 A new case after a closed one (Phase 10)

**Product decision:** a terminal `REJECTED` or `CANCELLED` case remains immutable history. A later legitimate Trusted
Contact report creates a **new** case. Only one open case may exist per Customer. `VERIFIED` (account `PASSED`) is
never reopened.

```text
Case 1: report → … → CANCELLED (Customer alive)  or  REJECTED (admin)      ← kept exactly as it was
          later: any active Trusted Contact reports
Case 2: PENDING_VERIFICATION (reopenedFromCaseId = case 1) → safety notice → safeguard → review → admin decision
```

| Customer's current case | A Trusted Contact report… |
|---|---|
| none | opens case 1 |
| `PENDING_VERIFICATION` / `SAFEGUARD_ACTIVE` / `READY_FOR_REVIEW` | joins it (one report per contact per case; a second → `409`) |
| `CANCELLED` / `REJECTED` | opens a NEW case linked by `reopenedFromCaseId`; audit `CASE_REOPENED` + `REPORT_RECEIVED` on it |
| `VERIFIED` | `409 This account is not accepting new reports.`; no case, no release |

- **Who:** any active Trusted Contact of that Customer (the same one or another); nothing ties a new case to an old
  reporter. Removed contacts get `404`, as before.
- **Same safety:** the new case starts at `PENDING_VERIFICATION` and goes through the same safety notice, safeguard,
  confirm-alive and admin verification. A report never sets `PASSED`, `verifiedDeathAt` or releases anything.
- **One open case, guaranteed by PostgreSQL:** the old `ownerUserId` unique index is replaced by the partial unique index
  `DeathVerificationCase_one_live_per_owner` on `ownerUserId WHERE status IN (PENDING_VERIFICATION, SAFEGUARD_ACTIVE,
  READY_FOR_REVIEW, VERIFIED)`. Two open cases, or any case beside a `VERIFIED` one, cannot exist.
- **Concurrency:** `submitReport` locks the Customer's `User` row (`FOR UPDATE`), so concurrent reports are serialised:
  two contacts reporting at once after `CANCELLED` produce exactly one new case with both reports. It then reads the
  current case with `… ORDER BY "openedAt" DESC, id DESC LIMIT 1 FOR UPDATE`, which waits for an in-flight confirm-alive
  or admin decision and sees its committed status, so a new case is never opened from stale state.
- **Who sees what:** Customer and Trusted Contact routes describe the **current (newest)** case only. Admins see every
  case in `GET /admin/death-verifications` and each case's own reports, audit trail and `reopenedFromCaseId` in the
  detail view; `GET /admin/users/:id` shows the current case.

---

## 2. Report intake (Step 14)

`POST /api/v1/trusted-contact/accounts/:trustedContactId/death-reports` (Trusted Contact session):

```json
{ "reportedDateOfDeath": "2026-09-28", "note": "Fictional test report.", "confirmReport": true }
```

- At most one open `DeathVerificationCase` per Customer (Phase 10, §1.1; earlier: one case ever); each Trusted Contact
  files at most one `DeathReport` per case (`409 A report has already been submitted for this account.`).
- Reports are accepted while the case is **open** (`PENDING_VERIFICATION`, `SAFEGUARD_ACTIVE`, `READY_FOR_REVIEW`):
  a second contact's report is that contact's independent **confirmation** (Phase 19B, §2B). After
  `CANCELLED`/`REJECTED` a report opens a new case; after `VERIFIED` it is refused (`409`).
- `reportedDateOfDeath` is reporter-provided information only (date-only, not in the future). It is **never** used as
  the verified time of death.
- `confirmReport: true` is a deliberate-action safeguard, not a legal attestation. `note` ≤ 2000 chars, never logged.
- Reporter details are snapshotted (`reporterFirstNameSnapshot`, …), so later contact edits never change a report.
- `201 {caseId, reportId, status, reportedAt, message}`; the first report then triggers the safety notice (§3).

---

## 2A. Supporting evidence (Phase 19A)

> ⚠️ **EVIDENCE ≠ VERIFICATION ≠ RELEASE.** Uploading, completing or viewing evidence never changes the case status,
> the account (`User.status`), Messages, schedules, activations, releases, grants or notifications. Only the existing
> admin verify (§5) decides, with the same rules as before: evidence is **not** a precondition for verify.

Policy approved by the product owner on 2026-10-13 (accepted-evidence part of the open "evidence / confirmations /
review rules" decision; the number of confirmations and other review rules stay open):

| Rule | V1 |
|---|---|
| Required? | **Optional.** A case proceeds exactly as before without evidence |
| Who uploads | A signed-in Trusted Contact with an active relationship, on the Customer's **open** case (`PENDING_VERIFICATION`, `SAFEGUARD_ACTIVE`, `READY_FOR_REVIEW`), who has **their own report** in it. Evidence is not a report or a confirmation |
| Types | **PDF, JPEG, PNG** (`application/pdf`, `image/jpeg`, `image/png`), proven by file signature, never by name or declared type |
| Limits | 20 MB per file (`DEATH_EVIDENCE_MAX_BYTES`), 5 pending/ready files per reporter per case (`DEATH_EVIDENCE_MAX_FILES`) |
| Admin | Sees metadata (cleaned file name, type, size, state, which report) and opens READY files through a short-lived signed URL |
| Uploader | Sees their own READY files (type, size, date; no file name) and may re-view them through a short-lived signed URL |
| Other Trusted Contact, Customer, Recipient | Nothing: no content, metadata or existence |
| Quota | **Not** Customer content: never counted in the storage quota, never in the Storage Manager, never deletable by the Customer |
| Deletion / retention | No delete feature in V1. Failed or abandoned uploads are removed by media cleanup; READY files stay with the case (and go with it if the account is deleted). **A retention period is unresolved** (legal/product decision) |
| Automated checks | None of the content: no OCR, no extraction, no AI or automatic judgement |

**Flow** (same pipeline as all media, [media-storage.md](media-storage.md)):

```
TC → POST /trusted-contact/accounts/:trustedContactId/death-verification/evidence/upload-url
       {originalFileName, mimeType, sizeBytes}         (case, report, account derived on the server)
     → case share-locked + open? own report (row-locked)? < 5 files? ≤ 20 MB? → PENDING_UPLOAD row + signed upload
browser → ImageKit (private file, server-chosen key /for-after/users/<ownerId>/death-verification/<caseId>/evidence/<id>.pdf)
TC → POST …/evidence/:evidenceId/complete {providerFileId}
     → case still open? → provider check (path, private, exact size, type) → %PDF- / JPEG / PNG signature → ClamAV
     → READY + EVIDENCE_UPLOADED audit event, in one transaction that re-checks the case under a share lock
```

- **Race safety:** if the case closes (confirm-alive, verify, reject) between upload-url and complete, complete returns
  `409` and the upload is discarded (soft-deleted, file removed); it is never attached to a closed case. A closed case
  accepts no new evidence (`409`).
- **Failures:** type mismatch or malware → `400`, row `FAILED`, file removed (never viewable). Missing provider file →
  `409`, still pending. Scanner down → `503`, still pending (retry). Duplicate complete → the READY file, no second event.
- **Routes:** `GET …/evidence` (own READY files of the current case), `GET …/evidence/:evidenceId/access-url` (own READY
  file), `GET /admin/death-verifications/:caseId/evidence/:evidenceId/access-url` (admin, MFA session; records
  `EVIDENCE_VIEWED_BY_ADMIN` on the case timeline before the URL is issued). The admin case detail includes `evidence`
  (metadata only). The Trusted Contact status adds `canUploadEvidence`.
- **Never returned or logged:** storage key, provider file id, signed URLs (only returned to the authorized caller,
  never stored, logged or audited). Logs carry ids only.
- **Second contact:** a second Trusted Contact's report is their independent confirmation; see §2B for the
  confirmation rules. A second contact cannot see the first one's evidence.

---

## 2B. Second Trusted Contact confirmation (Phase 19B)

> ⚠️ **FIRST REPORT ≠ SECOND CONFIRMATION ≠ ADMIN VERIFICATION ≠ RELEASE.** A confirmation only unlocks the admin's
> verify. It never sets `VERIFIED`, never makes the account `PASSED`, never activates `ON_DEATH`/`AFTER_DEATH` and never
> releases, grants or notifies. Only the explicit admin verify (§5) does, exactly as before.

Policy approved by the product owner on 2026-10-13 (the number-of-confirmations part of the open "evidence /
confirmations / review rules" decision):

| Rule | V1 |
|---|---|
| A confirmation | A `DeathReport` (each is an explicit `confirmReport: true` by one signed-in Trusted Contact). No separate confirmation model or route: the second contact uses the existing report action |
| Required | `DeathVerificationCase.requiredConfirmations`, **snapshotted when the case opens** (same transaction, under the Customer row lock): **1** if one contact identity can confirm, **2** if two. DB CHECK: 1 or 2 |
| Who counts toward the requirement | The Customer's contacts who can actually confirm: not removed, with an email or mobile, **not declined** (`declinedRole`, the same rule as sign-in and reporting, [trusted-contact-auth.md](trusted-contact-auth.md) §11a; since 2026-11-26 a failed resend after a decline no longer re-counts the decliner), deduplicated by person, plus the reporter (eligible by then), capped at 2 |
| Never recalculated | Adding or removing a contact later never changes an open (or any) case's number |
| Received | Distinct `reporterEmailNormalized` among the case's reports (`emailKey`: trim + lowercase). Two contact rows with one email count **once** (this does not decide whether duplicate contacts are allowed; it only stops one person confirming twice). Evidence (§2A) never counts |
| Who may provide the missing confirmation | Any **current** Trusted Contact of the Customer with a distinct email, while the case is open: only the **number** is snapshotted, not the people. A removed contact can no longer report |
| Admin verify | Additionally requires `received ≥ required`, checked inside the verify transaction after the Customer `User` row lock and then the case row lock (the same order a report takes; PROD-002 fix 2026-11-26, previously case-then-User and a deadlock with a concurrent report), so a verify never uses a stale count. Otherwise `409` (§5). Safety notice, safeguard and `READY_FOR_REVIEW` are still required. **No override** |
| Admin reject, confirm-alive | Unchanged: reject is available from `READY_FOR_REVIEW` whatever the count; the Customer can confirm alive while the case is open |
| No new status | `READY_FOR_REVIEW` + "requirement not met" covers waiting for the second confirmation |
| Who sees counts | Admins only (`requiredConfirmations`, `receivedConfirmations`, `confirmationRequirementMet` in the case detail). Trusted Contacts, the Customer and Recipients see nothing new |

**Edge cases**

- **Second person never confirms:** a case needing 2 cannot be verified on 1. Safe exits: the Customer confirms alive,
  an admin rejects, or a future manual procedure. There is deliberately no force-verify.
- **Report after a closed case:** a stale second contact reporting after confirm-alive or reject opens a **new** case
  (Phase 10 reopen rule, with its own safety notice and its own snapshot). The closed case is never changed.
- **Cases opened before 19B** (migration `add_death_verification_confirmation_requirement`): open cases were backfilled
  from stored history: the distinct emails of the contacts that existed when the case opened (created before
  `openedAt`, not removed before it) plus the first reporter's snapshot email, capped at 2. Emails edited since and
  declined invitations could not be reconstructed for those older cases. Closed cases stay `NULL` (never verified again).
  A `NULL` open case is refused by verify (`409 This case has no recorded confirmation requirement…`); it never means 1.

---

## 3. Safety notice and safeguard window

```text
report → PENDING_VERIFICATION → send safety notice → success?
                                        ├─ yes → SAFEGUARD_ACTIVE (safetyNoticeSentAt, safeguardStartedAt, safeguardEndsAt)
                                        └─ no  → stays PENDING_VERIFICATION; retried by the reconciler
```

- **The countdown starts only after a successful send.** `safeguardEndsAt = sentAt + DEATH_VERIFICATION_SAFEGUARD_SECONDS`
  (default 1,209,600 s = 14 days) is **stored on the case**, so a later config change never moves a running window.
- **Notice content** (provider-neutral `DeathNoticeDelivery.sendAccountHolderSafetyNotice({caseId, email, displayName,
  safeguardEndsAt})`): "A death report has been submitted regarding your For After account. If you are able to access
  your account, please sign in and confirm that you are alive before the safeguard period ends." Never the reporter,
  their note, Message titles/content, recipients, Memory Vault, My Story or My Wishes.
- **Delivery** (Step 24): an email through `EMAIL_PROVIDER` ([email setup](email-production-setup.md)), subject
  "Action needed on your For After account", a link to the sign-in page only (confirming stays a signed-in action),
  idempotency key `death-safety/<caseId>`. With `EMAIL_PROVIDER=disabled` every send **fails**, so no safeguard
  can start; `console` (development only) prints the email to the API terminal.
- **Failure:** the case stays `PENDING_VERIFICATION`, `safetyNoticeAttemptCount` / `safetyNoticeLastAttemptAt` record
  the attempt (no provider error text is stored), the report is kept, and the reconciler retries each interval. Each
  attempt is claimed atomically, so two instances never send at once.
- **Step 14 cases** (`PENDING_VERIFICATION`, ≥ 1 report, `safetyNoticeSentAt = null`) are picked up by the reconciler
  automatically; no data needs deleting.
- **When the window ends:** `SAFEGUARD_ACTIVE → READY_FOR_REVIEW`, only if the case is still `SAFEGUARD_ACTIVE`, the
  notice was sent and `safeguardEndsAt ≤ now` (re-read from PostgreSQL). Never `VERIFIED`; nothing is released.

---

## 4. Customer: confirm alive

Customer session (`SessionAuthGuard` + `CustomerGuard`):

| Endpoint | Result |
|---|---|
| `GET /api/v1/death-verification/me` | `{status, safeguardEndsAt, canConfirmAlive}`; `status: null` when there is no case |
| `POST /api/v1/death-verification/me/confirm-alive` `{"confirmAlive": true}` | open case → `200 CANCELLED` (`cancelledAt`, audit `CUSTOMER_CONFIRMED_ALIVE`) |

- Allowed while `PENDING_VERIFICATION`, `SAFEGUARD_ACTIVE` or `READY_FOR_REVIEW`. The Customer is **not** blocked before
  an actual verification: they can sign in, see the state and respond.
- `404` with no case; `409` if the case is already closed (`CANCELLED`, `REJECTED`, or `VERIFIED` in a race).
- Reports and history are kept. A stale safeguard job for the cancelled case is a no-op.
- The body accepts **only** `confirmAlive` (no free-text note in Step 15; unknown fields → `400`).
- The response never includes Trusted Contact identity, report notes, report count or admin notes.

---

## 5. Admin decision

Step 15 admin API, part of the Step 16 admin backend ([admin.md](admin.md)): admins must have completed TOTP. `SessionAuthGuard` + `AdminGuard`: **`ADMIN` and
`SUPER_ADMIN` only**. Customers get `403`; Recipient and Trusted Contact sessions get `401`. There is no way to register
as an admin: an operator sets `User.role`.

| Endpoint | Purpose |
|---|---|
| `GET /api/v1/admin/death-verifications[?status&page&limit]` | `{items, pagination}` (Step 16; `limit` ≤ 100, default 25), newest first: status, dates, report count, account holder (id, email, name) |
| `GET /api/v1/admin/death-verifications/:caseId` | Full review: timeline, account holder, every report (snapshots, date, **note**), audit trail, activations with Message status (no content). Each view writes `ADMIN_VIEWED_DEATH_CASE` to `AuditLog` (Step 16) |
| `POST /api/v1/admin/death-verifications/:caseId/verify` | `READY_FOR_REVIEW → VERIFIED` |
| `POST /api/v1/admin/death-verifications/:caseId/reject` | `READY_FOR_REVIEW → REJECTED` |

### Verify

```json
{ "verifiedDeathAt": "2026-09-28T14:30:00+10:00", "confirmVerification": true, "decisionNote": "Verified during manual review." }
```

- `verifiedDeathAt`: **required**, ISO 8601 with an explicit timezone, not in the future; stored as UTC. Supplied by
  the admin; never inferred from `reportedDateOfDeath` and never defaulted to midnight.
- `confirmVerification` must be `true`; `decisionNote` optional, ≤ 2000, admin-only, never logged.
- Requires `status = READY_FOR_REVIEW`, `safetyNoticeSentAt` set and `safeguardEndsAt ≤ now`. During
  `PENDING_VERIFICATION`/`SAFEGUARD_ACTIVE` → `409`. **There is no force/override.**
- Phase 19B: also requires the case's distinct confirmations (§2B), counted under a row lock in the same transaction:
  `409 Another independent Trusted Contact confirmation is required before this case can be verified.` (or `409 This
  case has no recorded confirmation requirement and cannot be verified.` for an older case without one).
- One transaction sets `VERIFIED`, `verifiedAt = now`, `verifiedDeathAt`, `verifiedByUserId`, `adminDecisionNote`,
  `resolvedAt`, sets the account holder to `PASSED` (§7) and writes `ADMIN_VERIFIED`. Death triggers are activated
  after commit (§6).
- Already `VERIFIED`, `REJECTED` or `CANCELLED` → `409` (never a second activation).

### Reject

`{ "confirmRejection": true, "decisionNote": "Unable to verify." }` → `REJECTED` (`rejectedAt`, `rejectedByUserId`,
note, audit `ADMIN_REJECTED`). Only from `READY_FOR_REVIEW`. Nothing is activated or released; the Customer is untouched.

Both decisions also write a generic `AuditLog` row (`DEATH_VERIFICATION_VERIFIED` / `DEATH_VERIFICATION_REJECTED`, actor
admin, subject the case) in the same transaction (Step 16). `DeathVerificationAuditEvent` is unchanged.

### verifiedAt vs verifiedDeathAt

| Field | Meaning | Used for |
|---|---|---|
| `verifiedDeathAt` | the approved time of death (admin-supplied) | `AFTER_DEATH` due times |
| `verifiedAt` | when For After approved the verification | `ON_DEATH` due time |

### Races

Confirm-alive, verify and reject are each a single conditional `UPDATE … WHERE status = <expected>` inside a
transaction. PostgreSQL row locking guarantees exactly one wins; the others see zero rows updated and return `409`
(or `401` for a Customer whose account became `PASSED` first). Tested with concurrent requests.

---

## 6. Death-trigger activation and release

Only `DeathVerificationCase.status = VERIFIED` authorizes activation. A `DeathReport` or `reportedDateOfDeath` never does.

**`DeathTriggeredMessageActivation`** (one per Message, `messageId` unique) is the durable execution record.
`MessageSchedule` keeps its original meaning; `scheduledFor` stays `FIXED_DATE`-only.

| Trigger | `dueAt` | Example |
|---|---|---|
| `ON_DEATH` | `verifiedAt` (release as soon as verification succeeds, never at the historical time of death) | verified 2026-09-29T05:00Z → due then |
| `AFTER_DEATH` | `verifiedDeathAt + afterDeathDays` (UTC days) | died 2026-09-20T10:00Z, 30 days → 2026-10-20T10:00Z |
| `AFTER_DEATH`, 0 days | `verifiedDeathAt` | usually due immediately |
| `ANNUAL_AFTER_DEATH` (Phase 16) | first anniversary of `verifiedDeathAt` (local date in the schedule's zone, at its local time); one `MessageRecipientRelease` per live Recipient created in the same transaction, then yearly | died 2026-09-20 18:00 Perth, 09:00 Perth → 2027-09-20T01:00Z |
| `BIRTHDAY`, `ANNIVERSARY`, `CUSTOM_EVENT` | not death triggers | |

- **Activation** (after commit, and by the reconciler): for every `SCHEDULED`, non-deleted Message of the Customer with an
  `ON_DEATH`/`AFTER_DEATH` schedule and no activation yet → one row (`createMany … skipDuplicates`), under a row lock on
  the case. Sets `deathTriggersActivatedAt` once (activation state built, **not** proof of release) with audit
  `DEATH_TRIGGER_ACTIVATION_STARTED`/`_COMPLETED`. Re-running is safe.
- **Execution** reuses the Step 12 `message-release` queue and `MessageReleaseService`: job `{messageId}`, the worker
  re-reads PostgreSQL. A death-trigger Message releases only if `SCHEDULED`, the schedule trigger matches the activation,
  the case is `VERIFIED`, `afterDeathDays` is valid (AFTER_DEATH) and `dueAt ≤ now`.
- **Overdue** (`dueAt ≤ now`, e.g. death 60 days ago + `AFTER_DEATH` 30) → queued with no delay, releases promptly.
  **Future** → delayed job when within the 24 h lookahead; otherwise the release reconciler queues it later.
- **Same release transaction as Step 12/13:** exactly one `MessageRelease` (`triggerType` `ON_DEATH`/`AFTER_DEATH`,
  `scheduledFor` = the activation `dueAt`), `SCHEDULED → RELEASED`, and `RecipientMessageAccessGrant` rows. The
  Recipient Portal needs no special casing.
- **Idempotent:** `MessageRelease.messageId` unique + row lock; retries never duplicate releases, grants or transitions.

---

## 7. Account holder after VERIFIED

The verify transaction sets `User.status = PASSED` and `User.passedAt = verifiedDeathAt`. These fields already existed
(Step 1), and both auth checks already rely on them:

- **Login** refuses non-`ACTIVE` accounts: `403 This account cannot sign in.` (after a correct password; no
  death-verification details are revealed).
- **Existing sessions:** `SessionAuthGuard` reloads the user from PostgreSQL on every request, so an old Redis session
  gets `401` immediately. No session index is needed.
- **Admins** are other `User` rows and are unaffected.

The verified `DeathVerificationCase` stays the only authority for death-trigger execution; `PASSED` is the account-access
consequence, written in the same transaction so the two cannot disagree. No `isDead` flag was added.

---

## 8. Queue, reconciliation and failure handling

PostgreSQL is the source of truth; Redis/BullMQ only accelerates execution.

| Piece | What it does |
|---|---|
| `death-verification` queue | One delayed job per active safeguard: id `death-verification-safeguard-<caseId>` (BullMQ forbids a single `:` in custom ids), payload `{caseId}` only |
| Safeguard worker | Re-reads PostgreSQL. Due → `READY_FOR_REVIEW`. Early → moved back to delayed for the stored `safeguardEndsAt`. Cancelled/rejected/verified/advanced → no-op |
| Death reconciler (startup + every `DEATH_VERIFICATION_RECONCILE_INTERVAL_SECONDS`) | ① `PENDING` cases with a report and no notice → send notice (retry). ② `SAFEGUARD_ACTIVE` → overdue ones advance now, others get their job ensured. ③ `VERIFIED` cases with `deathTriggersActivatedAt = null` or a death-trigger Message missing an activation → activate + queue |
| Release reconciler (Step 12, extended) | Also queues every `VERIFIED`, still-`SCHEDULED` activation due within the lookahead |

The safeguard worker and the death reconciler run only in the worker process (`DeathVerificationProcessor`, Phase 17B);
the API sends the safety notice right after a report and queues the safeguard job, and the reconciler retries anything
that step missed.

| Failure | Behaviour |
|---|---|
| Notice provider down | Case stays `PENDING_VERIFICATION`; retried; the timer never starts early |
| Redis down during safeguard | Timestamps in PostgreSQL stay authoritative; when Redis returns the reconciler recreates the job, or advances an overdue case directly |
| Redis down after verification | `VERIFIED` is **not** rolled back; activations are in PostgreSQL; the reconcilers re-queue releases when Redis returns |
| Duplicate / stale jobs | Deterministic job ids; every worker decision re-reads PostgreSQL; releases are unique per Message |

---

## 9. Data model

**`DeathVerificationCase`** (extended): `ownerUserId` (many per Customer since Phase 10; partial unique index above),
`reopenedFromCaseId` (Phase 10, plain id), `status` (6 values), `openedAt`, `resolvedAt`, `safetyNoticeSentAt`,
`safetyNoticeLastAttemptAt`, `safetyNoticeAttemptCount`, `safeguardStartedAt`, `safeguardEndsAt`, `verifiedAt`,
`verifiedDeathAt`, `verifiedByUserId`, `rejectedAt`, `rejectedByUserId`, `cancelledAt`, `adminDecisionNote`,
`deathTriggersActivatedAt`. Admin ids are plain history columns (no FK).

**`DeathReport`** (Step 14, unchanged): one per Trusted Contact per case, with reporter snapshots. Never deleted when a
case is cancelled, rejected or verified.

**`DeathVerificationAuditEvent`**: `deathVerificationCaseId`, `eventType`, `actorType` (`SYSTEM`, `CUSTOMER`,
`TRUSTED_CONTACT`, `ADMIN`), `actorUserId?`, `actorTrustedContactId?`, `createdAt`. No free text or JSON.

**`DeathTriggeredMessageActivation`**: `messageId` (unique), `deathVerificationCaseId`, `triggerType`, `activatedAt`,
`dueAt`, timestamps.

Migrations: `add_death_report_intake`, `death_report_owner_deletion` (Step 14), `add_death_verification_workflow`
(Step 15, additive only), `trusted_contact_invitations_and_case_history` (Phase 10: drops the `ownerUserId` unique
index, adds the partial one and `reopenedFromCaseId`; existing cases and ids are untouched). Details: [database.md](database.md).

---

## 10. Audit trail and logging

**Audit events** (written in the same transaction as the change): `REPORT_RECEIVED`, `CASE_REOPENED` (Phase 10: on the
new case, actor = the reporting Trusted Contact; the previous case is the case's `reopenedFromCaseId`), `SAFETY_NOTICE_SENT`,
`SAFEGUARD_STARTED`, `SAFEGUARD_ELAPSED`, `CUSTOMER_CONFIRMED_ALIVE`, `ADMIN_VERIFIED`, `ADMIN_REJECTED`,
`DEATH_TRIGGER_ACTIVATION_STARTED`, `DEATH_TRIGGER_ACTIVATION_COMPLETED`. Visible to admins only.

**Log categories:** `death_report_submitted`, `death_report_duplicate`, `death_safety_notice_sent`,
`death_safety_notice_failed`, `death_safeguard_started`, `death_safeguard_ready_for_review`, `death_safeguard_stale_job`,
`death_customer_confirmed_alive`, `death_admin_verified`, `death_admin_rejected`, `death_trigger_activation_created`,
`death_trigger_release_queued`, `death_reconciliation_error`, `death_verification_status_viewed`, `death_case_reopened`.

Logs carry ids, masked emails and categories only. **Never:** report notes, admin decision notes, Message content,
My Story, My Wishes, OTPs, session ids, secrets or presigned URLs. There is no `death_verified` log without an admin.

---

## 11. Who sees what

| | Customer | Trusted Contact | Recipient | Admin |
|---|:--:|:--:|:--:|:--:|
| Case status | ✅ own | ✅ (minimal) | ❌ | ✅ |
| `safeguardEndsAt` | ✅ | ❌ | ❌ | ✅ |
| Reporter identity, report notes, report count | ❌ | ❌ (not even other reporters) | ❌ | ✅ |
| Confirmations required / received (Phase 19B) | ❌ | ❌ | ❌ | ✅ |
| `verifiedDeathAt`, admin name, decision note | ❌ | ❌ | ❌ | ✅ |
| Audit trail | ❌ | ❌ | ❌ | ✅ |
| Evidence (Phase 19A) | ❌ | own files only (no name) + re-view | ❌ | ✅ metadata + secure view |
| Message / vault content | own | ❌ | released + granted only | ❌ |

---

## 12. Configuration

| Variable | Default | Notes |
|---|:--:|---|
| `DEATH_VERIFICATION_SAFEGUARD_SECONDS` | `1209600` (14 days) | Local testing may use `60`/`120`; never in production. Stored per case at start |
| `DEATH_VERIFICATION_QUEUE_NAME` | `death-verification` | Tests use their own |
| `DEATH_VERIFICATION_RECONCILE_INTERVAL_SECONDS` | `60` | Also the notice retry cadence |
| `DEATH_VERIFICATION_JOB_ATTEMPTS` | `5` | Safeguard job attempts |
| `DEATH_VERIFICATION_JOB_BACKOFF_MS` | `5000` | Exponential backoff base |
| `QUEUE_REDIS_URL` / `REDIS_URL` | | Same Redis as the release queue |
| `DEATH_EVIDENCE_MAX_BYTES` | `20971520` (20 MB) | Phase 19A, per evidence file |
| `DEATH_EVIDENCE_MAX_FILES` | `5` | Phase 19A, pending + ready files per reporter per case |

A safeguard job that exhausts its attempts becomes a durable dead letter (entity `DeathVerificationCase`, ids only:
never notes or reporter data) with one operator alert (Phase 17A, [admin.md §8](admin.md#8-queue-monitoring-and-failed-job-retry)).
An admin retry only queues the job again: the worker re-reads the case, so a `CANCELLED`, `REJECTED` or `VERIFIED`
case is never advanced (outcome `stale`) and a not-yet-due one goes back to its stored time.

A safeguard job that exhausts its attempts becomes a durable dead letter (entity `DeathVerificationCase`, ids only:
never notes or reporter data) with one operator alert (Phase 17A, [admin.md §8](admin.md#8-queue-monitoring-and-failed-job-retry)).
An admin retry only queues the job again: the worker re-reads the case, so a `CANCELLED`, `REJECTED` or `VERIFIED`
case is never advanced (outcome `stale`) and a not-yet-due one goes back to its stored time.

---

## 13. Testing

- **Unit:** `src/death-verification/death-verification-workflow.service.spec.ts` (due-time maths, release eligibility,
  DTOs, AdminGuard, notice modes, notice success/failure, safeguard timing, stale/early jobs),
  `death-verification.service.spec.ts` (intake), `src/message-release/*.spec.ts` (activation reconciliation).
- **E2E:** `test/death-verification.e2e-spec.ts` with real PostgreSQL, Redis and both BullMQ queues, a 2 s safeguard
  and fake notice/OTP delivery: full lifecycle, early-verify `409`, real safeguard job, verify validation, activations and
  due times, releases via the queue, idempotency, Recipient Portal visibility, login/session lockout, confirm-alive,
  stale job, reject, confirm-alive vs verify race, notice failure + retry.
- **Postman:** folder `16-Death-Verification` (fresh fictional customers each run; see the folder notes).

---

## 14. Not built / open decisions

**Built in Phase 19A:** supporting evidence (§2A). **Unresolved:** evidence retention period; whether evidence should
ever be mandatory; identity/medical document types beyond PDF/JPEG/PNG.

**Built in Phase 19B:** second-contact confirmation (§2B). **Still open:** other admin review rules; whether duplicate
same-email Trusted Contacts should be allowed at all (19B only stops one email counting twice).

**Not built:**
automatic/consensus verification (deliberately never), production email/SMS notice (Step 17), full admin backend and
admin 2FA (Step 16), recovery/reversal of a wrong decision.

**Resolved (Phase 10):** reopening. A closed `CANCELLED`/`REJECTED` case stays as history and a later report opens a
new case (§1.1).

**Open decisions:**
- Should a Customer who keeps getting false reports be protected from repeated new cases (e.g. a cool-down)? Today each
  new case sends a new safety notice; Trusted Contacts are limited to 2 and each can file one report per case.
- Should a Customer's "I am alive" response carry a note (not supported in Step 15)?
- Should Trusted Contacts or Recipients ever see `verifiedDeathAt`?
- May admins reject before `READY_FOR_REVIEW` (currently no)?

---

## 15. Original plan and terminology

The original plan (before Steps 14–15) used different names. Mapping:

| Original plan | As built |
|---|---|
| `POST /death-verifications/report` | `POST /trusted-contact/accounts/:trustedContactId/death-reports` |
| `DeathReport` holding status and review fields | `DeathVerificationCase` (status, review) + `DeathReport` (per reporter) |
| `REPORTED` | `PENDING_VERIFICATION` |
| `WAITING` (cooling-off) | `SAFEGUARD_ACTIVE` |
| `AWAITING_ADMIN_REVIEW` | `READY_FOR_REVIEW` |
| `AWAITING_SECOND_CONFIRMATION` | not a status: `READY_FOR_REVIEW` + `confirmationRequirementMet = false` (Phase 19B, §2B) |
| `APPROVED` | `VERIFIED` |
| `REJECTED`, `CANCELLED` | same |
| `AuditLog` entry | `DeathVerificationAuditEvent` |
| "BullMQ jobs dispatched with delay offsets" | `DeathTriggeredMessageActivation` + the Step 12 release queue |
| `DeathDocument` | `DeathVerificationEvidence` (Phase 19A, §2A) |
| `DeathConfirmation` | a `DeathReport` (Phase 19B, §2B) + `DeathVerificationCase.requiredConfirmations` |

Original security considerations still apply: evidence in private storage only (done, §2A); every status change
audited (done); admin actions to require 2FA (Step 16).
