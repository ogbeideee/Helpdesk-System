# AGENTS.md

Durable project knowledge. Read this and `docs/PROJECT_STATE.md` at the start of
a session, then open only the source files the current task needs.

`README.md` is the public front door — what the product is, how to run it, the
stack and the tests. The per-subsystem detail lives in `docs/`, indexed from the
README. `QUICKSTART.md` is the short version for setup and daily commands.
Link to those; don't duplicate them.
The **codebase is the source of truth for implementation**; this file is the
source of truth for architecture and conventions.

---

## Purpose

Internal IT helpdesk ticketing system for one organisation. Employees raise
requests by email; the system creates tickets, classifies and routes them,
assigns an agent, and tracks them to resolution. The live deployment uses the
Microsoft 365-to-Gmail forwarding and IMAP path.

## Stack

| Layer | Technology |
|---|---|
| API | Node.js + Express, **CommonJS** (`require`, not ESM) |
| Database | **PostgreSQL** via Prisma — Supabase in production (`DATABASE_URL` / `DIRECT_URL` in `server/.env`) |
| Frontend | React 18 + Vite SPA, served by the API in production |
| Routing (UI) | **Hash-based**, hand-rolled — no react-router. `parseHash()` in `client/src/App.jsx` |
| Auth | JWT sessions, bcrypt password hashes |
| Tests | Plain Node scripts, no test framework |

## Layering rule

Business rules live in `server/src/services/`. Routes validate input, authorise
the caller and shape the response — they never define a rule. The frontend only
*reflects* decisions the backend already made (e.g. `selectable` flags on
assignment candidates). **An agent must not be able to bypass a rule by calling
the API directly.**

## Theming

One set of component rules; **only token values change between themes**. Never
write a second implementation of a component for light mode.

- `:root` = dark palette, `:root[data-theme="light"]` = light. Same token names.
- `<html data-theme>` is stamped by an inline script in `client/index.html`
  **before first paint** — that is what prevents a flash of the wrong theme.
  `src/theme.js` mirrors that logic; change both together.
- Preference is `light` / `dark` / `system`; only an explicit choice is stored
  (`localStorage` key `td_theme`), so `system` keeps following the OS.
- Any new colour must come from a token. Seeded avatars set `--avatar-h` only;
  saturation and lightness are theme tokens.

## Responsive layout

One implementation, a documented breakpoint ladder, and no second stylesheet
for small screens. The mobile rules live in one section at the end of
`client/src/index.css`; nothing above them changes.

- Ladder, largest first: **1240 / 1180 / 1100 / 1080 / 900 / 860 / 768 / 640 /
  620 / 560**. A new width means editing the ladder and
  `client/mobile-check.mjs` together.
- **Wider than 768px** the rail is a standing column — labelled, or icons below
  900px. **At 768px and below** it is a drawer: `App.jsx` owns `navOpen`,
  `TopBar` renders `.nav-toggle`, `.sidebar` is fixed and slides in, a
  `.nav-scrim` closes it and the page behind it stops scrolling. That width is
  stated twice on purpose — `MOBILE_NAV_QUERY` in `App.jsx` and the
  `max-width: 768px` block — so **change both together**.
- The drawer always shows full labels: it re-points the `--rail-*` tokens for
  `.shell` *and* `.shell.is-collapsed`, because collapsing is a desktop
  preference with no meaning on a phone.
- A table either folds into cards or scrolls inside its own frame — never
  widens the page. Folding is opt-in (`.table-stack` on the wrapper) and every
  cell carries the `data-label` it prints; the ticket queue folds from 860px
  because it is the screen people live in.
- Fields are 16px on phones: below that iOS zooms the page when one takes
  focus and leaves it zoomed.
- `cd client && npm test` includes `mobile-check.mjs`, which pins this contract
  (ladder, drawer wiring, stacked-table labels, input size, safe-area opt-in).
  It is static analysis of the CSS and shell markup, not a browser — it cannot
  see a layout, only the rules that produce it.

## Major modules

**Services** (`server/src/services/`)
| File | Owns |
|---|---|
| `userService.js` | Roles, initial-admin bootstrap, last-admin protection |
| `assignmentPolicy.js` | Who may assign what, to whom (`checkTarget`, `listCandidates`) |
| `assignmentEngine.js` | Picks the agent: `decide()` → group + skill, `assign()` → agent |
| `routingService.js` | Keyword rule matching and precedence |
| `addressedRecipient.js` | Reads the greeting ("Dear Dare,") and resolves it to an agent |
| `defaultRoutingRules.js` | The starter rules (incl. `Software (Advanced)`), seeded when none exist |
| `workloadService.js` | Workload, unattended claiming, `moveTicket` |
| `handoverService.js` | Handover offers, queue, expiry, reroute |
| `settingsService.js` | Admin-configurable values (`Setting` table, env defaults) |
| `intakeScreening.js` | Deterministic gate — recall notices, greeting banners, RFC 3834 headers, ignored subjects/senders, and internal mail that only **copied** the mailbox → `skipped_automated` |
| `emailTriageService.js` | Optional Groq relevance gate → `skipped_non_ticket`; fail-open, policy-gated, audited |
| `ticketIntake.js` / `emailIngestion.js` | Email → ticket pipeline |

**Other** — `src/states.js` (lifecycle), `src/teams.js` (assignment groups),
`src/mailer.js` (the *only* notification sender), `src/email/` (deterministic
parser), `src/graph/` (M365), `src/authMiddleware.js`, `src/rateLimit.js`
(dependency-free in-memory fixed-window limiter).

**Routes** (`server/routes/`) — `auth, profile, tickets, agents, routing,
workload, handovers, dashboard, stats, public, webhooks, dev`. `public.js` is the
only unauthenticated surface besides auth/health: the requester status lookup,
rate-limited and answering 404 for a bad token.

**Client** (`client/src/components/`) — one component per screen plus
`ui.jsx` (shared primitives: `Modal`, `Spinner`, `EmptyState`, `Icon`,
`usePopover`, `useToast`, …). Import from `ui.jsx` rather than rebuilding;
`Icon` is the only icon set, so no screen inlines its own SVG.

**Client view modules** (`client/src/*View.js`, `*View.jsx` sibling files) —
every derivation, formatter and vocabulary lives in a pure module next to the
components that render it, never inside the component: `slaView.js`,
`remoteAccessView.js`, `auditView.js`, `reportsView.js`, `slaReportView.js`,
`slaKpis.js`, `poolView.js`, `emailRulesView.js`, `m365View.js`,
`availabilityHistoryView.js`, `ticketTimelineView.js`, `attachmentView.js`,
`confirmationView.js`. A
screen owns layout, local state and the API call; a view module owns the rule.
Each is pinned by a plain-node check script in `client/` wired into
`cd client && npm test` — the same contract the server suites keep.

A screen that outgrows one file splits **by region**, not by rule:
`TicketDetail.jsx` is the page shell (load, mutate, fold the result back in)
and delegates to `TicketConversation.jsx` (the activity rail),
`TicketInspector.jsx` (the right-hand column) and `TicketModals.jsx`. The
component files are never allowed to grow a private copy of a rule that
already has a view module.

**Client shell** — `App.jsx` renders a navigation rail plus `TopBar.jsx`
(the application header) around the routed screen. Anything that acts on the
product as a whole — global search, appearance, notifications, the account
menu — lives in the header and lives there **once**; the rail carries
navigation, availability and identity only.

**Page titles** come from the header, not the screen: `App.jsx` holds a
per-route default and a screen overrides it through `usePageHeader`
(`src/pageHeader.js`) when it knows better — a live queue count, the ticket
number. No screen draws its own `h1`.

**Hash routing takes a query string** — `#/tickets?agentId=4`,
`?agentId=unassigned`, `?category=Software` — so a link can carry queue
filters. `parseHash()` splits it off before matching the path, and only keys
the queue already filters on are honoured.

## Database

- Conversation display and thread correction are owned by
  `conversationService.js`; see `docs/ticket-conversations.md`.
  `TicketConversationRead` is a per-account monotonic snapshot cursor.
  `Comment.linkedAt` makes a relocated reply unread without changing its
  original timestamp. Admin-only correction moves received replies and their
  attachments atomically, with audits on both tickets. It changes neither
  ownership nor lifecycle. Historical threading reasons are never invented.

- **Schema changes ship as committed migrations.** `server/prisma/migrations/`
  holds the PostgreSQL history (init + dated migrations) and `npm run db:deploy`
  (`prisma migrate deploy`) applies it — the test harness runs `migrate deploy`
  per suite. `prisma migrate dev/reset` is deliberately unused against the
  application database because it can reset it; `npm run db:push` is not the
  workflow either.
- Historical SQLite artifacts and disabled one-off migration/diagnostic scripts
  live under `archive/legacy-database-tools/`, excluded from Docker. A local
  `.db` snapshot stays git-ignored. Active PostgreSQL migration history is retained.
- Primary membership is stored only on `TeamMembership.isPrimary`. The partial
  unique index permits one primary per agent; membership writes take an Agent row
  lock and enforce the three-group cap. `src/lib/membershipClient.js` projects
  `Agent.teamId`/`team` for the existing API and query contract; neither is an
  Agent database column. Use the shared client, including transaction clients.
- Outbound delivery state uses encrypted `Notification` email fields. Payloads
  are cleared on success, failed payloads expire after seven days, and delivered/
  expired metadata is retained for thirty days. `mailer.js` is still the only
  sender; administrator status/retry and intake/alias tools live at
  `/api/admin/operations`. Public `/api/health` returns only `{ ok: true }`;
  detailed diagnostics are administrator-only at `/api/admin/diagnostics`.
- Regenerating the client fails while a dev server holds the query engine DLL
  (Windows `EPERM`): stop the API first.
- Models: `Team` (= assignment group), `Agent` (= every user, any role),
  `Ticket`, `Comment`, `TicketAuditLog`, `UserAuditLog`, `RoutingRule`,
  `RoutingRuleAuditLog`, `Notification`, `HandoverRequest`, `Setting`,
  `TicketSequence`, `GraphSubscription`.
- Historical names: `Team` is the **assignment group**; `Agent` is **every
  account**, including `user` and `admin` roles.

## Business rules

**Lifecycle** — `NEW → IN_PROGRESS → RESOLVED → CLOSED`, plus
`RESOLVED → IN_PROGRESS` rework. Resolving asks the requester to confirm (the
resolve email carries the confirmation link). `CLOSED` is final for people;
only a requester email reply reopens it, via `ticketIntake.js`, which
deliberately bypasses `canTransition`. An explicit administrator override on
`POST /api/tickets/:id/close` (`force: true`, required note) also closes NEW or
IN_PROGRESS directly, without inventing a ticket resolution. The service
`administrativeClosureService.js` owns this exception, compares state/owner,
atomically records both audits, ends the SLA cycle and cancels handovers.
It records `via: administrative_close`; ordinary agents still resolve first.
Five paths write `ticket.closed`, all
compare-and-set and audited with their `via` metadata: an agent closing their
own ticket (plain), an administrator overriding a pending confirmation
(`via: force_close` — the button reads "Force close…", the requester's link
goes dead), the requester's confirmation click (`via:
resolution_confirmation`), and the auto-close sweep (`via: auto_close`) —
unconfirmed RESOLVED tickets close after `resolutionAutoCloseDays` (default 3,
admin-tunable; 0 disables), swept by `src/resolutionSweeper.js`. Every serialized ticket carries the derived
`awaitingConfirmation` flag and, when auto-close is enabled, an absolute
`confirmationAutoCloseAt` deadline — the queue's status cell, the detail
header and the inspector render it through `confirmationView.js`; the client
never re-derives the window.

**Roles** — `user` (no tickets), `agent`, `admin`. First sign-in yields `agent`.
Nobody changes their own role. **At least one active admin always remains** — the
last one can be neither demoted nor deactivated. The first admin comes from
`INITIAL_ADMIN_EMAIL`, and only while zero active admins exist.

**Workload** = tickets owned in `NEW` or `IN_PROGRESS` (`OPEN_STATES`).
`RESOLVED`/`CLOSED` never count. One definition backs the dashboard, the
assignment engine and the balancer.

**Unattended claiming** — a `NEW` ticket becomes claimable by a teammate after
`UNATTENDED_CLAIM_HOURS` (default 4). Admins are exempt.

**Assignment rotation** — default routing picks the least recently assigned
eligible agent. Open-ticket counts enforce eligibility caps.

**Handovers are offers** — the ticket keeps its owner, status, group and SLA
until the recipient accepts, so a pending request counts toward nobody's
workload. Default 2 active per recipient, then a FIFO queue. Expiry pauses while
the recipient is unavailable.

**Routing precedence** — subject-keyword evidence → priority asc →
category-specific over agnostic → more matched keywords → longer keyword →
lower id. Classification and routing read only the sender's own words (quoted
history and the signature are stripped first). Matching is deterministic and
punctuation/case-insensitive. **No LLM anywhere in routing or parsing.**

**Addressing by name** — when a message opens "Dear Dare, …" the ticket is
offered to that agent *before* the routing rule's preferred agent
(`addressedRecipient.js` → `assignmentEngine.assign({ addressed })`). It is a
hint, never an authority:

- Intake decides only **who the message was written for**; the engine decides
  **who may take the work**. The hint passes the engine's ordinary gate —
  active, available, a staff role, skilled enough, under the workload cap — and
  the skill bar applies, because a greeting is not a qualification.
- A greeting **never changes the assignment group**. The rule that routed the
  ticket still owns it; someone working across groups is permitted only for the
  low/moderate tier, the same `supportingMaxPriority` gate the cross-team
  fallback uses, so a high or critical ticket never leaves its group this way.
- The greeting is read from **`cleanBody` only** (first block, known openers
  only), so a trailing "Dear Yemi," sign-off and a quoted "Dear X," can never
  redirect a ticket. The portal and dev intake paths compute no `cleanBody`, so
  the feature is inert there rather than guessing.
- Matching is deterministic and derived from `Agent.name` (there is no nickname
  column). Tiers, strongest first: an **exact** name part; a **suffix**
  fragment ("Yemi" in "Ibiyemi"); a **prefix** fragment ("Bash" in "Bashir");
  then a loose interior fragment. A tier holding more than one candidate
  resolves to **nobody**.
- An agent the caller never described is **not** disqualified: a missing `role`,
  `isActive` or `isAvailable` means "unstated", never "not staff". Reading a
  missing column as a rejection empties the candidate list and makes the whole
  feature inert without a word, so the intake read selects `role`, `isActive`,
  `isAvailable` and `email` alongside `id`/`name` — and a suite check drives the
  real query, not an injected list.
- `intakeAddressedAliases` (env `INTAKE_ADDRESSED_ALIASES`, default empty) pins
  a nickname to one person for the names the derived tiers cannot separate
  ("yemi" also ends "Adeyemi"): `bash = Bashir Oladipo`, right-hand side an
  agent's name or sign-in address. Checked **first**, and matched against every
  account — it states who the message was written for, and the engine still
  decides who may take the work, recording why it refused. An entry naming
  nobody, or several people, falls back to ordinary routing.
- Nothing matched, several matched, no `cleanBody`, or a settings error all mean
  ordinary routing — never a wrong assignment and never a dropped ticket.
- `intakeAddressedRouting` (env `INTAKE_ADDRESSED_ROUTING`, default on) switches
  it off. Audited as `addressedByName` in the `ticket.created` metadata.

Pinned by `test-addressed-routing` A1–A17, B1–B18, C1–C5, D1–D13, E1–E5,
F1–F2, G1–G5, H1–H2, I1–I40, J1–J5 — J runs the real intake pipeline, so the
query, the matcher, the alias list and the engine are covered together rather
than in pieces.

**Skill requirement** — the minimum skill a ticket needs is the bar of the
routing rule that governs it *inside the group that owns it*, plus the priority
boost (`high` +1, `critical` +2, capped at 3) — never a per-category figure.
`assignmentEngine.requiredSkill` derives it on read for `GET /api/tickets/:id`
(`requiredSkillLevel` / `requiredSkillRule`), and `groupSkillBars()` reports a
group's bar as the lowest among its active rules, which is what
`/api/assignment-groups` and the assignment pool display — one source, so no
screen can advertise a bar the engine does not apply. Derived, never stored:
correcting a rule corrects every ticket it governs, past and present, with no
backfill. Software is first-line work, so `Software & Applications` asks for
JUNIOR while `Software (Advanced)` (priority 5, above its own catch-all at 6)
keeps MID for wording that is genuinely advanced — a crash, an error code, data
loss, a deployment, an integration. Seeding never overwrites an
administrator's rules, so an installation seeded earlier is corrected with
`npm run db:relevel-software` (`--apply`), which audits both writes and touches
no ticket row.

**The sender's own words** — `cleanBody` is the body minus quoted history,
forwarded blocks and the signature. `email/signature.js` is pure and
conservative: it strips only a legal/social footer marker, or a *trailing run*
of contact lines behind a closing salutation — never a lone line, never a
contact detail written mid-request. The raw `body` always keeps everything.

**Attachments are a cache, not the record.** The source message stays in the
shared mailbox for good (the poller never moves or deletes it, only flags
`\Seen`), and that is the archive — attachment binaries are not kept long-term
because nobody archives them and they only have to be *viewable*. So
`attachmentService` caches what arrived, and `attachmentFetchService` serves a
view: cache first, then a re-read of the source message by the identity the
`Attachment` row already carries (`messageId` + `source`), matched strictly by
sanitized display name **and** byte size so the wrong bytes are never served. A
miss — deploy, machine replacement, eviction, a cache that could not be written
— costs a re-read, never data, which is why the directory is allowed to be
ephemeral and why a failed cache write **must not** cost the ticket. Everything
here is decided from the sender's message, never from the file: the body stays
text, so decorative inline images (signature logos, social icons, pasted
pictures) are **skipped** — inline images only, they never consume the
size/count limits, and skips are logged and counted in the `ticket.created`
audit metadata (`ATTACHMENT_SKIP_INLINE_IMAGES=false` restores the old
behaviour). Eviction is `ATTACHMENT_CACHE_TTL_DAYS` (default 30, 0 keeps
everything) via `src/attachmentCacheSweeper.js`.

**Only images preview, and only by allowlist.** The download endpoint serves
`inline` with its real type for png/jpeg/gif/webp — the set
`attachmentFetchService.PREVIEW_IMAGE_TYPES` holds — and an inert
`application/octet-stream` with an attachment disposition for everything else,
SVG and HTML included, always with `nosniff`. The client never decides this:
`serializeAttachment` sets a `previewable` flag and the ticket screen renders an
image only when the server said so, through an authenticated blob URL.

**Greeting banners never open a ticket** — a notice whose whole purpose is to
greet somebody (HR's birthday flyer, a farewell, a thank-you) is screened out
deterministically, with no configuration and no model vote.
`intakeScreening.matchBannerSubject` requires the subject — after peeling a
`Re:`/`Fw:`/`Fwd:` chain — to **open** with a known banner, to carry at most
`MAX_BANNER_TAIL_WORDS` words after it, and to contain no request word in the
subject **or in the sender's own words**. Only `cleanBody` is read from the body
half: the corporate footer HR attaches says "please contact us", and a footer is
not a request. "Happy birthday — kindly reset my password" therefore stays a
ticket. A permitted subject (an induction plan) is checked first and still wins.
The result is `skipped_automated`, counted in the poll summary, and
`npm run db:purge-automated` reuses the same predicate to sweep the ones that
arrived before it existed. Pinned by `test-intake-screening` J1–J22.

**Internal mail that only copied the mailbox never opens a ticket** — every
other screen reads the *words*, which is why INC-001838 got through them: an IT
lead's mail to a vendor, with the department copied for visibility, is a
perfectly good request in prose. The header is what makes it not one.
`intakeScreening.screenInternalCopy` requires the sender to be a known `Agent`
account (any role, active or not) or in an explicitly configured exact
`intakeInternalDomains` domain, **and** an ingestion mailbox to be on Cc/Bcc
**and no configured ingestion address** on `To`. That
last clause is the entire rule: addressed to us is a request whatever it reads
like, copied to us is FYI. So an agent mailing the helpdesk directly still gets
a ticket and an outsider who copies us still gets one. It is the one signal that
can discard a real message, so it fails open on every input it cannot read — no
recipient headers (the portal and dev intake paths compute none), no known
mailbox address, a failed agent read, or `intakeInternalCopies=0` all open the
ticket. Addresses come from `intakeMailboxAddresses`, else `GRAPH_SHARED_MAILBOX`
and `IMAP_USER`. `To`/`Cc` ride from the parser through `toIntakePayload` for this
check alone and are **never stored** — which is why `db:purge-automated` only
*reports* the own-account copy-in candidates and never deletes them: with no
headers on the row, only the coarse sender half is replayable, and most mail an
agent sends that reaches the helpdesk at all was deliberately addressed to it.
Remove a confirmed one with `--ticket`. Pinned by `test-intake-screening` K1–K21.

**Email relevance triage** — `emailTriageService` runs only after deterministic
screening and thread resolution, and only for new-ticket candidates. Groq may
recommend `ticket`, `skip`, or `review`; it never chooses category, priority,
assignment group, or agent. `ai_review` interprets intent contextually: clear
requests create tickets, ambiguous non-requests return `held_for_review`, and
confident non-requests return `skipped_non_ticket`. The legacy `auto_skip` mode
retains its broad action-word veto. Suppression requires an allowlisted reason,
the sender policy, no attachment, the local request/security safeguards and a
persisted decision. `intakeReviewService` retains held and suppressed messages
encrypted in `EmailIntakeReview`, provides administrator-only audited release/
dismissal, and exports reviewed labels. Release uses an internal unforgeable
approval through normal intake, routing and assignment. Clear requests still
create tickets with attachments; AI-rejected or uncertain messages with files
enter review. Encrypted holds retain attachment metadata and source/cache
identity; administrator-only downloads reuse the shared fetch service, and
approval transfers the same metadata to the ticket. Unknown attachment
manifests must be recovered from the source before release.
Pending holds notify active administrators in-app. The configured active staff
IDs in `intakeReviewAlertAgentIds` also receive durable email alerts, enqueued
atomically with the hold through mailer.js and the existing Notification table.
Replays create no duplicate alert; email provider failures use normal retries.
Shadow performs real model calls on new candidates but takes no model action.
Every provider,
validation, configuration, or persistence failure fails open to ticket
creation. The admin Profile → Settings surface owns the runtime mode, threshold,
sender/reason allowlists, metrics, and emergency stop; the Groq key is an
environment secret only.

**Staff-sent email gate** — `staffIntakePolicy.js` runs after threading for
Graph, IMAP and Power Automate intake. Emails from registered agent/admin
accounts auto-create only when fresh sender-written text contains an explicit
support action or direct personal problem, and the destination is the shared
helpdesk on To, another active staff account on To, or an unambiguously named
staff colleague with the helpdesk copied. Approval chains, reports, updates,
acknowledgements, missing text and unclear recipients go to intake review;
the AI cannot override this gate, even when AI is disabled. Old reply/forward
subjects, signatures and quoted history provide no request evidence. Clear
staff-to-colleague requests take precedence over internal-copy screening.
Ordinary employee email keeps its existing rules. Strong automated/recall
signals are still screened normally; staff-authored human announcements,
including otherwise permitted induction notices, require a clear request or
review. Known existing-ticket replies attach normally, and an administrator's
explicit review approval uses the existing internal bypass. Holds retain files
and use the existing review alerts. Availability, group, skill and assignment
rules remain the assignment engine's responsibility.

**Session lifetime** — browser sign-in uses a 12h HttpOnly, SameSite=Strict
cookie (Secure in production); localStorage holds only an opaque account-change
marker. Bearer tokens remain supported for API clients. Logout persists a token
digest in `RevokedSession`, checked on every authenticated request; cookie writes
also enforce same-origin Origin/Fetch Metadata. `Agent.passwordChangedAt`
invalidates older sessions across devices: `userService`
stamps it on every password write (self-service or admin reset) and
`requireAuth` rejects any token whose `iat` predates it. `express` runs with
`trust proxy: 1` so rate-limit keys see the real client address behind Fly.

**Email links.** Assignment notices link the ticket number to the authenticated
`#/tickets/:id` page, using `PORTAL_BASE_URL`; no token or access grant is
included. Missing/invalid configuration leaves a usable unlinked notice.
Requester mail carries a URL only in the resolve notification, whose signed `#/confirm/:token` link
lets the requester close their own resolved ticket — the one action a requester
cannot safely express by replying ("yes" is ambiguous against reopen-on-reply).
The page is deliberately two-step (the GET shows the ticket; a button POSTs
closes it), so mail scanners that prefetch links close nothing.
`email/statusLink.js` signs it; `routes/public.js` POST /confirm-resolution
answers it (compare-and-set close from RESOLVED only, rate-limited, audited as
`via: resolution_confirmation`). A requester has no portal account — often
their account is the very thing that is broken — so every other requester notification
stays link-free and the reply-to-this-mail address remains the channel for
everything else. `PORTAL_BASE_URL` gates the link: unset, the resolve mail
falls back to the old "will be closed after confirmation" wording.

**Outbound transport** — `src/mailer.js` picks exactly one: **Microsoft Graph →
SMTP → the console fallback**, in that order. All three speak the same small
interface (`sendMail`, `sendBroadcastMail`, `hasBroadcastTarget`, and
`broadcastTarget` for the configured team target), so no caller and no test changes
when the choice does. `src/smtp/config.js` is the SMTP option: enabled by
`SMTP_HOST` + `SMTP_USER` + `SMTP_PASS`, implicit TLS on 465 by default,
`SMTP_FROM` defaulting to the authenticated user, and `SMTP_BROADCAST_DL`
falling back to `GRAPH_BROADCAST_DL` so a migration never silently stops the team
alert. `publicSmtpConfig()` is the only printable shape — the password is never
logged, stored or returned. `scripts/testdb.js` clears every `SMTP_*` variable for
every suite, so a developer's real App Password can never send real mail from a
test run.

**Throttling** — `src/rateLimit.js` is a fixed-window in-memory limiter,
applied only where guessing is cheap: `POST /api/auth/login` (IP + target
email), `POST /api/profile/password` (account), and both public surfaces
(`GET /ticket-status` and `POST /confirm-resolution`, IP). A 429 never reaches
the handler, so it also caps the bcrypt cost an attacker can impose.
Single-instance by design — a second machine would get its own buckets.

**Concurrency** — every ownership change goes through
`workloadService.moveTicket`, a compare-and-set (`updateMany` with the expected
current owner in the `WHERE`). Handover status changes use the same pattern.
Reuse it; do not write a bare `update` for ownership.

## Constraints

- Never hardcode credentials. **This repository is public**, so a committed
  secret is a published secret — one was, on 2026-09-26, and only GitHub push
  protection stopped it. Credentials live in `server/.env` (git-ignored) and
  the Fly secret store. `docs/credential-rotation.md` is the runbook. A
  pre-commit hook (`npm run hooks:install`) and the `Secret scan` CI workflow
  both block a commit that contains one; run the hook installer once per clone.
- **The live shared mailbox and its domain are forbidden too**, even though
  neither is a credential — publishing the ingestion target is publishing the
  map. Two scanner rules (`production-mailbox`, `production-domain`) block both
  forms, and they assemble the domain from fragments so the scanner and its own
  test suite never contain the value they forbid. They are **forward-only**: the
  current tree and the pre-commit hook apply every rule, the history sweep skips
  just this pair, because a rule forbidding a value already in published history
  fires on every such commit forever. The credential rules still sweep history —
  a credential in history is a live exposure that must be rotated. Use
  `example.com` in `.env.example`, docs and fixtures. **`*.docx` is
  git-ignored**: a deflated-XML binary is skipped by the scanner, `git grep -I`
  and gitleaks alike, which is how the domain reached two committed guides. Keep
  generated documents on disk and commit the text they came from.
- Never expose a client secret or access token to the frontend. Never log
  tokens, secrets or full email bodies.
- **An unauthenticated endpoint publishes no operational target.**
  `GET /api/health` is the liveness probe, so it must not name the shared
  mailbox, the public base URL, or anything derived from them — report
  set/unset booleans and leave the values to an admin-gated route. Scrubbing
  the repo is undone by one careless response field.
- **A check-then-act dedupe is not idempotency.** The unique message identity
  (`Ticket`/`Comment` `graphMessageId` / `internetMessageId`) is the real
  arbiter. A P2002 on either column means a concurrent poller won — report
  `duplicate` and resolve to the winner's row, never throw and never leave the
  message unseen for a retry that races again. Guard **every** write of a
  raced-on identity, including the plain and the transactional variant of the
  same insert.
- The background jobs are **single-instance by design**. One machine polls the
  mailbox; a second one is not "merely wasteful" — it duplicates every poll.
  Keep `min_machines_running = 1`.
- No demo data on startup. `seed:demo` requires `--confirm` and refuses under
  `NODE_ENV=production`.
- Notifications go through `src/mailer.js` and the `Notification` table. Do not
  build a second notification system.
- Received replies/reopens update the conversation and unread indicators but
  send no extra alert email to agents or the DL. The original email is their
  mail notification. Requester acknowledgements, public agent replies and status
  updates remain active. The delivery worker suppresses legacy queued reply alerts.
- Four ticket categories are fixed: `Password Reset`, `Inquiry / Help`,
  `Software`, `Hardware`.
- Tests must never touch the application database (the Supabase PostgreSQL) — see below.

## Commands

### Deployment source fidelity

The Ubuntu image history includes frontend releases that copied only
`client/dist`, leaving older `client/src` inside the image. An image export is
therefore not proof that its source matches the interface it serves. Before
rebuilding a frontend, compare its live HTML entry and referenced bundles with
the intended source and recent deployment notes. Verify My Tickets, Team
Tickets, System Status, the current dashboard, personal dashboard panels and
intake review in the served interface. Do not verify an arbitrary first asset
from the assets directory: older hashed files can remain beside current ones.
Deploy matching `client/src`, public assets, build inputs and `client/dist`
together. The corrected baseline is
`helpdesk:restore-current-frontend-2026-11-23`; its backend retains AI review.

```bash
npm run dev                  # root: API :4000 + UI :5173 via concurrently
cd server && npm test        # all 50 suites (scripts/run-all-tests.js)
cd server && node scripts/run-all-tests.js imap   # a few suites, by substring
cd server && npm run test:pg:up      # one-time: disposable local test PostgreSQL
cd client && npx vite build  # production build
cd client && npm test        # client check scripts, incl. mobile-check.mjs (responsive contract)
cd server && npm run db:deploy       # apply the committed Prisma migrations
cd server && npm run db:init # groups + routing rules + admin bootstrap
cd server && npm run db:purge-demo   # dry run; --apply to remove demo data
cd server && npm run db:purge-signature-images  # dry run; --apply to drop stored signature images
npm run hooks:install         # pre-commit secret scan (once per clone)
npm run scan:secrets          # scan every tracked file for credentials
cd server && npm run test:secret-scan   # the scanner's own suite
```

Shell is **PowerShell / Git Bash on Windows**. Heredocs break on JSX and
backticks — write a Python patch script to the scratchpad instead.

## Test isolation

Every DB-touching suite starts with `require('./lib/testdb').use('<name>')`
**before any Prisma import**. Tests run on a disposable local PostgreSQL
cluster — initialized once by `npm run test:pg:up` into
`%USERPROFILE%\.ticketing-test-pg` (loopback-only, 127.0.0.1:5433) with its
credentials in `server/.env.test`. `use()` drops and recreates a per-suite
database, applies the committed migration history with `prisma migrate
deploy`, and drops the database again afterwards. The helper refuses Supabase
hosts, non-loopback hosts (unless `ALLOW_REMOTE_TEST_DATABASE=1`) and anything
resolving to the application's own `DATABASE_URL`/`DIRECT_URL`. A full run
leaves the application database — and the vestigial `server/prisma/dev.db` —
untouched. Suites create their own fixtures — never assume seeded accounts
exist.

## Intentionally NOT implemented

- **Microsoft Entra ID authentication.** The seam exists
  (`provisionUserFromIdentity`, `Agent.externalId/externalProvider`) but nothing
  calls it. Sign-in is local password only.
- **Live Microsoft Graph verification.** Polling, webhooks and subscription
  renewal are written and tested against mocks; they have never run against real
  Microsoft credentials.
- **Object storage beyond the local filesystem — deliberately not needed.**
  Attachment bytes are cached in a private local directory
  (`src/services/attachmentStorage.js`) behind the injectable `put`/`get`
  provider seam, and re-read from the source message when the cache cannot
  answer. Because the mailbox is the archive, there is no durable blob store to
  build, back up or replicate — no S3 or Azure Blob provider is implemented,
  and adding one would only change where a disposable cache lives.
- **Firebase.** Not used anywhere. (Supabase, by contrast, **is** the
  production PostgreSQL host.)

## Known issues

See `docs/PROJECT_STATE.md` — that file is the live list.
