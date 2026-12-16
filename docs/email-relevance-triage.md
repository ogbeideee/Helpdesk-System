# Email relevance triage

## Purpose

The relevance gate is a narrow, fail-open filter for new inbound email. It asks:

> Does this message require helpdesk action?

It does **not** choose a category, priority, assignment group, or agent. Those
remain deterministic application responsibilities.

## Runtime order

```text
normalize → deduplicate → resolve existing-ticket replies
→ deterministic screening (recall, ignored subjects/senders, automated headers)
→ local intent checks in legacy modes; AI interprets intent in ai_review/shadow
→ Groq relevance triage
→ existing category classification
→ existing routing and assignment
→ SLA, audit and notifications
```

A reply that resolves to an existing ticket never reaches the relevance gate.

## AI review mode

### Explicit staff-sender rule

For production email channels, `staffIntakePolicy` assesses registered agent
and administrator senders before the AI vote. A clear support request to the
shared helpdesk or another staff colleague can create a ticket. Hardware
specifications submitted for approval, reports, acknowledgements and other
unclear staff messages enter review even if a model would call them requests.
Positive request evidence comes from fresh prose or a fresh subject, not an old
Re:/Fw: subject, quoted history, a signature, or technical vocabulary alone.
The destination must be the helpdesk on To, another active staff account on To,
or a uniquely named colleague with the helpdesk copied. Clear staff-colleague
requests are not discarded by copied-mail screening. Borderline wording is
held conservatively; the model cannot override this explicit sender rule.

The gate is independent of AI mode. Human staff announcements, including
induction notices without a clear ask, enter review. Ordinary employee intake
and existing-ticket threading retain their existing paths. Recall/automated
headers still follow deterministic screening. Approved review releases bypass
the gate through the same private approval token, preserving attachments and
normal routing. Only new holds produce the configured review notifications.

`ai_review` uses one model assessment (plus a bounded retry for transient
failure), with six intent classes: support request, incident report,
announcement, progress update, acknowledgement and unclear. The prompt treats
all email content as untrusted and differentiates a broadcast about a problem
from an incident reported to the helpdesk. Context supplies known-account,
direct-To/copied status when available, reply/forward indicators, presence of
quoted history, and attachment presence; it sends neither attachment bytes nor
recipient address lists. Category, priority, routing and lifecycle remain
deterministic. Existing-ticket replies bypass this assessment.

Clear requests and protected direct/security requests create tickets. A valid
ambiguous recommendation, incomplete text, low-confidence non-request or
sender/reason-policy veto enters `held_for_review`. Confident permitted
non-requests enter `skipped_non_ticket`. Clear support requests still create
tickets with files, but an AI-rejected or uncertain email with attachments is
held under `attachment_requires_review`. The model never receives the bytes.
Known legacy attachment veto decisions are reevaluated on replay in AI review
mode; their historical rows are not rewritten. Missing intent without this
attachment uncertainty, or
provider/validation/persistence failure preserves ticket creation as well.

Both held and AI-suppressed mail must be retained successfully in the encrypted
`EmailIntakeReview` table before intake can withhold a ticket. Holds have no
ticket, owner, SLA or acknowledgement. New holds create one in-app notification
per active administrator using the existing Notification table. Configured
active staff account IDs in `intakeReviewAlertAgentIds` also receive one email
each. Emails are encrypted and enqueued in the hold transaction by `mailer.js`,
then sent/retried by the existing delivery worker even when the webpage is
closed. They contain the subject, reason, attachment count and an authenticated
Settings link, with no original body, attachment bytes or access token. An empty
recipient setting disables email alerts; deactivated/non-staff accounts are
excluded. Redelivery reuses the hold and does not notify or enqueue twice.
Pending messages remain held across
mode changes; disabling AI does not release an existing review backlog.

Administrators use **Profile → Settings → Intake review** to see sender-written
text, separate quoted history and downloadable attachments, dismiss a message with a note, or release it
through normal intake. Dismissal remains reversible. Release is leased, audited
and idempotent against ticket message identity; a crashed lease can be retried
after ten minutes. A private in-process approval token bypasses the gates on
release; no HTTP request field can grant that bypass. Accepted attachment keys,
names, sizes and source identities stay encrypted in the hold, while bytes stay
in the existing cache/mailbox. Approval creates normal Attachment rows in the
ticket transaction without losing those references. Unknown/rejected manifests
require a successful source re-read before release. Review downloads are
administrator-only, inert attachment responses with nosniff and no-store.
Payload encryption derives
a domain-separated key from JWT_SECRET, so rotation requires preserving or
migrating pending intake records first. No payload is put in an audit log.

The reviewed-examples export produces the labeled JSON format consumed by
`bench:ai:triage`. It contains email text and stays administrator-only. Notes
label examples; they do not retrain the model or broaden sender exclusions.
Review labels and historical AI flags are not evidence of measured accuracy.

`shadow` now actually evaluates new candidates, records their proposed policy
outcome and always lets them continue as tickets. Previously the service
returned before calling the model. The prompt version comes from shipped code;
recorded usage includes input/output tokens when Groq supplies them. Existing
decision replay does not call the model again. Metrics cover the latest 500
decisions, and provider failures/circuit state remain visible in settings.

Apply migration `20261123090000_intake_review` with `npm run db:deploy` and
regenerate Prisma before deploying. Keep the current runtime mode until shadow
results have been evaluated, then explicitly select AI review. No migration or
production setting is changed merely by running the test suites.

Local intent checks return `skipped_non_ticket` with a reason code and send no
acknowledgement or assignment notice. `quoted_only_unmatched_reply` requires a
`Re:` subject, explicitly empty cleaned text, independently recognized quoted
history, and no real attachment; forwards and missing cleaned text remain
eligible. The subject may describe old work and does not count as fresh prose.
`operational_suspension_announcement` requires a broadcast greeting, a suspension
notice and an update commitment, with every sentence matching the supported
notice grammar. Additional requests, security signals, unrecognized prose or
attachments preserve ticket creation. This deliberately narrow rule covers the
loading/portal broadcast without treating every outage report as informational.
Induction subjects remain exempt. These checks run after existing-ticket
threading, so a matching reply is still saved to its ticket.

An empty `cleanBody` is authoritative for classification, routing and model
triage; raw body fallback occurs only when cleaned text is unavailable. Raw
messages remain unchanged for conversation display and threading.
A provider error, timeout, malformed response, missing key, decision-log
failure always creates a ticket. In legacy auto-skip, low-confidence results,
`review` and policy vetoes also create tickets; AI review holds them as above.
Transient provider failures get one bounded retry; repeated failures
open a short in-memory circuit and subsequent messages continue through ticket
creation until it closes.

## Safe auto-skip policy

A message is suppressed only when all of the following are true:

1. Mode is `auto_skip`.
2. The environment kill switch is not engaged.
3. Groq returns valid JSON with `disposition: "skip"`.
4. Confidence meets the configured threshold (minimum 95%).
5. The reason code is in the administrator's allowlist.
6. The sender matches the approved-sender list when that requirement is on.
7. No attachment is present. Attachment bytes are never sent to Groq, and any
   attachment currently vetoes auto-skip until a later policy explicitly
   classifies it as safe.
8. The local action-signal guard finds no request, incident, access, password,
   outage, installation, repair, or similar signal.

The model is advisory. The local policy makes the final decision.

## Configuration

Secrets are environment/Fly secrets and must never enter the database, browser,
logs, or source control:

```text
GROQ_API_KEY
GROQ_TRIAGE_MODEL
GROQ_TRIAGE_TIMEOUT_MS
GROQ_TRIAGE_MAX_BODY_CHARS
GROQ_TRIAGE_MAX_OUTPUT_TOKENS
INTAKE_TRIAGE_KILL_SWITCH
```

For the Fly deployment, set the key and the initial stop through Fly secrets,
then deploy and apply the committed migration:

```bash
fly secrets set GROQ_API_KEY=...
fly secrets set INTAKE_TRIAGE_KILL_SWITCH=true
fly deploy
fly ssh console -C "cd /app/server && npx prisma migrate deploy"
```

Do not remove the environment stop until the admin has reviewed the policy and
provider check.

Administrators manage the effective policy from **Profile → Settings** while
signed in as an admin:
- `Disabled` — no model calls
- `Shadow` — record recommendations but always create tickets
- `Auto-skip` — allow only policy-approved skips
- `AI review` — contextual create/hold/exclude with recoverable records
- Minimum confidence
- Approved sender list
- Allowed reason codes
- Metrics and recent sanitized decisions
- Provider check
- Immediate **Disable auto-skip now** action

The environment-level `INTAKE_TRIAGE_KILL_SWITCH=true` is independent of the
database setting and cannot be cleared from the UI.

## Data handling

`EmailTriageDecision` stores message identity, channel, provider/model/prompt
version, intent, disposition, final action, confidence, policy/error code, usage, latency and
timestamp. It deliberately stores no email body, subject, attachment, evidence
excerpt, raw model response, or API key.

## Benchmark

The existing category/priority AI benchmark is separate. Run the relevance
smoke set with:

```bash
cd server
npm run bench:ai:triage -- --mock
```

For a real provider run, use a redacted/synthetic administrator-labeled JSON
file:

```bash
GROQ_API_KEY=... npm run bench:ai:triage -- --file labels.json --json report.json
```

The launch decision must be based on labeled ticket recall and skip precision,
not model self-confidence. The synthetic smoke set is only a wiring check.
