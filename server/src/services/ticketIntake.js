// Ticket intake pipeline — turns an inbound message into a ticket.
//
// Used by POST /api/tickets/from-email today and designed to back the future
// Microsoft Graph ingestion without changing business logic:
//   validate -> dedupe -> thread -> screen -> relevance triage
//            -> classify -> number -> resolve addressee -> route -> assign -> audit
//
// The addressed-agent hint (services/addressedRecipient.js) is computed here
// from the sender's own greeting and handed to the assignment engine, which
// applies its own eligibility gate to it. Intake decides who the message was
// WRITTEN FOR; the engine decides who may take the work. Neither decides both.
//
// No real email is sent from here; notifications go through the isolated
// notification service which logs them in development mode.
const prisma = require("../lib/prisma");
const { classify } = require("../graph/categoryRules");
const { nextTicketNumber } = require("../ticketNumbers");
const { computeDueAt } = require("../sla");
const slaService = require("../slaService");
const assignmentEngine = require("./assignmentEngine");
const intakeScreening = require("./intakeScreening");
const emailTriageService = require("./emailTriageService");
const addressedRecipient = require("./addressedRecipient");
const settingsService = require("./settingsService");
const notificationService = require("../mailer");
const auditService = require("./auditService");
const {
  prepareForStorage,
  uploadAll,
  deleteUploaded,
  createRows,
} = require("./attachmentService");
const { getAttachmentStorage } = require("./attachmentStorage");

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const COMMENT_MAX = 8000;
const DEFAULT_PRIORITY = "moderate"; // per intake policy; rules may classify category only

class IntakeValidationError extends Error {
  constructor(errors) {
    super(errors.join("; "));
    this.errors = errors;
  }
}

/**
 * One RFC 5322 Message-ID as every store here keeps it: angle brackets off,
 * trimmed. Dedupe, reference threading and the intake ledger all compare ids to
 * the Ticket/Comment columns that hold this exact shape, so the stripping lives
 * in one place.
 */
function stripMessageId(value) {
  return String(value || "").replace(/^</, "").replace(/>$/, "").trim();
}

/**
 * Split a header value (one string, possibly space-separated) into a comparable
 * list of stripped ids.
 */
function messageIdList(value) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  const out = [];
  for (const item of list) {
    for (const token of String(item).split(/\s+/)) {
      const id = stripMessageId(token);
      if (id) out.push(id);
    }
  }
  return out;
}

/**
 * The To/Cc/Bcc lists as plain lowercase addresses, in any shape a caller may
 * hold them (`{email}` objects from the parser, bare strings from a test).
 * Bounded, because a message can carry hundreds of recipients and the screening
 * gate only ever asks whether ONE address is on a list.
 */
const MAX_RECIPIENTS = 100;

function normalizeRecipients(value) {
  if (!value || typeof value !== "object") return null;
  const pick = (list) => {
    const out = [];
    for (const item of Array.isArray(list) ? list.slice(0, MAX_RECIPIENTS) : []) {
      const raw = item && typeof item === "object" ? item.email : item;
      const address = String(raw === null || raw === undefined ? "" : raw)
        .trim()
        .toLowerCase();
      if (address) out.push(address);
    }
    return out;
  };
  const recipients = { to: pick(value.to), cc: pick(value.cc), bcc: pick(value.bcc) };
  // No usable header at all: report the absence rather than three empty lists,
  // so the screening rule can tell "not addressed anywhere" from "we cannot see
  // the headers" and stays inert instead of guessing.
  if (!recipients.to.length && !recipients.cc.length && !recipients.bcc.length) return null;
  return recipients;
}

function normalizeMessage(payload = {}) {
  const internetMessageId = stripMessageId(payload.internetMessageId) || null;
  return {
    messageId: String(payload.messageId || "").trim(),
    // The RFC identity every ingestion source shares (Graph supplies it as
    // internetMessageId, IMAP as the Message-ID header). Dedupe and reference
    // threading match on it, so one mailbox fed by two sources cannot double-
    // ticket, and replies thread across sources.
    internetMessageId,
    inReplyTo: messageIdList(payload.inReplyTo),
    references: messageIdList(payload.references),
    conversationId: payload.conversationId
      ? String(payload.conversationId).trim()
      : null,
    subject: String(payload.subject || "").trim(),
    body: String(payload.body || ""),
    // The quote/signature-stripped view of the body, when the source could
    // compute one (the email parser does; the portal and dev endpoints do
    // not). Only the classifier and relevance gate consume it — never stored.
    cleanBody: typeof payload.cleanBody === "string" ? payload.cleanBody : null,
    // Who the message was addressed to, as the parser reported it. Read by the
    // screening gate only (see intakeScreening.copiedInboxAddress) and never
    // stored: it is a property of the message, not of the ticket.
    recipients: normalizeRecipients(payload.recipients),
    hasAttachments: Boolean(
      payload.hasAttachments ||
      (Array.isArray(payload.attachments) && payload.attachments.length > 0),
    ),
    requesterEmail: String(payload.from || "").trim(),
    requesterName: payload.name ? String(payload.name).trim() : null,
    // Automated-mail signals (RFC 3834 + bulk markers) for the screening
    // gate. Bounded — they are diagnostic header values, never stored.
    autoSubmitted: truncate(payload.autoSubmitted, 100) || null,
    precedence: truncate(payload.precedence, 100) || null,
    listId: truncate(payload.listId, 200) || null,
    listUnsubscribe: truncate(payload.listUnsubscribe, 200) || null,
  };
}

function validate(msg) {
  const errors = [];
  if (!msg.messageId) errors.push("messageId is required");
  else if (msg.messageId.length > 256)
    errors.push("messageId must be <= 256 characters");
  if (!EMAIL_RE.test(msg.requesterEmail))
    errors.push("from must be a valid email address");
  if (!msg.subject) errors.push("subject is required");
  else if (msg.subject.length > 200)
    errors.push("subject must be <= 200 characters");
  if (msg.requesterName && msg.requesterName.length > 120)
    errors.push("name must be <= 120 characters");
  if (msg.conversationId && msg.conversationId.length > 256)
    errors.push("conversationId must be <= 256 characters");
  if (errors.length) throw new IntakeValidationError(errors);
}

/**
 * Find an existing ticket this message belongs to:
 * explicit ticket-number reference first, then the RFC threading headers
 * (In-Reply-To / References) matched against either stored message identity,
 * then same-conversation reply from the same requester.
 */
async function resolveThread(msg) {
  const { extractTicketRef } = require("../ticketNumbers");
  const ref = extractTicketRef(msg.subject, msg.body);
  if (ref) {
    const byRef = await prisma.ticket.findUnique({
      where: { ticketNumber: ref },
    });
    if (byRef) return { ...byRef, threadMatch: { reason: 'ticket_number', matchedMessageId: null } };
  }
  // Threading headers. Works across sources: a reply fetched over IMAP can
  // reference a message whose ticket was created by Graph, because both store
  // the same stripped Message-ID.
  const chain = [
    ...new Set([...(msg.inReplyTo || []), ...(msg.references || [])]),
  ];
  if (chain.length) {
    const byMessage = await prisma.ticket.findFirst({
      where: {
        OR: [
          { graphMessageId: { in: chain } },
          { internetMessageId: { in: chain } },
        ],
      },
      orderBy: { createdAt: "desc" },
    });
    if (byMessage) return { ...byMessage, threadMatch: { reason: 'message_reference', matchedMessageId: byMessage.internetMessageId || byMessage.graphMessageId } };
    const byComment = await prisma.comment.findFirst({
      where: {
        OR: [
          { graphMessageId: { in: chain } },
          { internetMessageId: { in: chain } },
        ],
      },
      include: { ticket: true },
      orderBy: { createdAt: "desc" },
    });
    if (byComment) return { ...byComment.ticket, threadMatch: { reason: 'reply_reference', matchedMessageId: byComment.internetMessageId || byComment.graphMessageId } };
  }
  if (msg.conversationId && msg.requesterEmail) {
    const candidates = await prisma.ticket.findMany({
      where: { graphConversationId: msg.conversationId },
      orderBy: { createdAt: "desc" },
      take: 10,
    });
    const own = candidates.find(
      (t) =>
        (t.requesterEmail || "").toLowerCase() ===
        msg.requesterEmail.toLowerCase(),
    );
    if (own) return { ...own, threadMatch: { reason: 'conversation_requester', matchedMessageId: null } };
  }
  return null;
}

function truncate(value, max) {
  const str = String(value || "");
  return str.length <= max ? str : str.slice(0, max);
}

/**
 * True when a Prisma error is a unique-constraint violation on one of the two
 * message-identity columns.
 *
 * The dedupe pre-checks below are a check-then-act pair, so two ingestion
 * channels (or two processes polling the same mailbox) can both pass the check
 * and then race to the insert. The database is the authority: the loser of that
 * race gets P2002 here, which proves a winner already recorded this message.
 * Any other P2002 — a ticket-number collision, say — is a real fault and keeps
 * propagating.
 */
function isMessageIdentityConflict(err) {
  if (!err || err.code !== "P2002") return false;
  const target = err.meta && err.meta.target;
  const fields = Array.isArray(target) ? target : [target];
  return fields.some(
    (f) => f === "graphMessageId" || f === "internetMessageId",
  );
}

/**
 * The row a lost race lost to: the ticket that now owns this message identity,
 * whether it was recorded as a ticket or as a comment. Null when the insert
 * failed for some other reason and no winner exists.
 */
async function resolveRaceWinner(identityFilter) {
  const ticket = await prisma.ticket.findFirst({
    where: { OR: identityFilter },
  });
  if (ticket) return ticket;
  const comment = await prisma.comment.findFirst({
    where: { OR: identityFilter },
    include: { ticket: true },
  });
  return comment ? comment.ticket : null;
}


/**
 * Process one inbound message end-to-end.
 *
 * options.allowThreading (default true): when false, reply/thread matching is
 * skipped and every non-duplicate message becomes a brand-new ticket. The
 * Microsoft Graph integration passes false during the polling-only phase
 * (reply handling arrives in a later phase).
 *
 * Returns one of:
 *   { status: 'created',           ticket, assignment }
 *   { status: 'duplicate',         ticket }
 *   { status: 'comment_added',     ticket, comment }
 *   { status: 'reopened',          ticket, comment, assignment: null }
 *   { status: 'skipped_self',      ticket: null }
 *   { status: 'skipped_automated', ticket: null, reason }
 *   { status: 'skipped_non_ticket', ticket: null, reason }
 *
 * options.mailer (default: the shared notification mailer) is injectable so
 * tests can capture exactly which emails a message produces.
 *
 * options.ruleEvaluator (default: the stored admin-configurable email parsing
 * rules) decides keyword-rule overrides; it may return {matches, effective}
 * or null. It influences ONLY the fields its rules explicitly set.
 *
 * options.classifier (default: the keyword classifier in
 * graph/categoryRules.js) decides the category when no parsing rule does. It
 * receives {subject, body, cleanBody, text} and returns {category}.
 *
 * options.triageService (default: emailTriageService) runs only after thread
 * resolution and deterministic screening. Its only authoritative output is
 * skipped_non_ticket; every other result continues to normal ticket intake.
 * options.hasAttachments is a safety signal from the normalized email parser;
 * any attachment vetoes auto-skip.
 */
/**
 * Read the greeting and resolve it to an agent, if the message names one.
 *
 * Three deliberate guards, all about evidence rather than enthusiasm:
 *
 *   - `cleanBody` is required. The parser strips quoted history and signatures
 *     to produce it, so the greeting we read is the sender's own opening line.
 *     The portal and dev intake paths do not compute one; scanning the raw body
 *     there would match "Dear X," inside quoted history, so the feature stays
 *     off for them rather than guessing.
 *   - The `intakeAddressedRouting` setting can switch the whole thing off, so
 *     an installation that finds the matching too eager can turn it away
 *     without a deploy.
 *   - The `intakeAddressedAliases` setting lets an administrator pin a nickname
 *     the derived match cannot separate ("yemi" is also the end of "Adeyemi").
 *     An alias is checked first and is matched against every account, because it
 *     says who the message was written FOR; the engine still decides who may
 *     take the work and records why it refused.
 *
 * Fail-open throughout: a settings read error, a database error or an
 * unresolved name all yield no hint, and the message routes normally.
 *
 * @returns {{agentId:number|null, matchedName:string|null, matchType:string|null,
 *   tier:string|null, reason:string}}
 */
async function resolveAddressed(msg, client = prisma) {
  const none = {
    agentId: null,
    matchedName: null,
    matchType: null,
    reason: "no agent addressed by name",
  };

  const extracted = addressedRecipient.extractAddressee(msg.cleanBody || "");
  const to = [...new Set(msg.recipients?.to || [])];
  const direct = !extracted && to.length === 1 ? to[0] : null;
  if (!extracted && !direct) return none;

  let enabled = true;
  let aliases = "";
  let mailboxes = [];
  try {
    const all = await settingsService.getAll(client, "intake");
    enabled = String(all.intakeAddressedRouting ?? "1").trim() !== "0";
    aliases = all.intakeAddressedAliases || "";
    mailboxes = intakeScreening.parseAddressEntries(all.intakeMailboxAddresses ||
      [process.env.GRAPH_SHARED_MAILBOX, process.env.IMAP_USER].filter(Boolean).join(","));
  } catch {
    // Fail open to the built-in default (on), matching how intakeScreening
    // degrades. A configuration problem must not silently stop addressing.
    if (direct) return { ...none, reason: "mailbox settings unavailable" };
    enabled = true;
  }
  if (!enabled) return { ...none, reason: "addressing by greeting is switched off" };

  // Every account that could be named, active or not: the engine's gate is the
  // authority on who may take work, and it needs the rejected candidates too so
  // it can say "he is on leave" rather than "nobody was found".
  //
  // These columns are not optional. The matcher narrows a *derived* guess to
  // people who could take the work (role, isActive, isAvailable) and an
  // administrator's alias points at an email, so leaving one out does not make
  // the read cheaper — it makes every candidate look like a non-staff account
  // and the greeting silently resolve to nobody.
  let agents;
  try {
    agents = await client.agent.findMany({
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        isActive: true,
        isAvailable: true,
      },
    });
  } catch {
    return { ...none, reason: "agent list unavailable" };
  }

  if (extracted) return addressedRecipient.resolveAddressee(extracted, agents, { aliases });
  if (mailboxes.includes(direct) || direct === msg.requesterEmail?.trim().toLowerCase()) return none;
  const matches = agents.filter(agent => ["agent", "admin"].includes(agent.role) &&
    agent.email?.trim().toLowerCase() === direct);
  if (matches.length !== 1) return none;
  const agent = matches[0];
  return { ...none, agentId: agent.id, matchedName: agent.name, matchType: "to_recipient",
    reason: "single staff recipient on the To line" };
}

/**
 * The default rule evaluator: the admin-configurable email parsing rules,
 * loaded from the database. Injectable via options.ruleEvaluator so tests can
 * drive specific rule sets without touching the table.
 */

async function defaultRuleEvaluator({ subject, body }) {
  const { evaluateForMessage } = require("./emailParsingRuleService");
  return evaluateForMessage({ subject, body }, prisma);
}

/**
 * The default classifier: the deterministic keyword rules in
 * graph/categoryRules.js. Injectable via options.classifier so a future
 * AI-assisted classifier can replace it without touching this pipeline — the
 * seam only, no provider is wired up here.
 *
 * Receives the subject, the full body, the quote/signature-stripped cleanBody
 * and the pre-joined text; returns { category } (priority and group stay with
 * the parsing rules, routing rules and intake defaults).
 */
async function defaultClassifier({ subject, body, cleanBody }) {
  // Classify the sender's own words. The full body is kept for storage and
  // threading, but quoted history and signatures are noise for classification:
  // they are exactly what used to pull tickets into the wrong category.
  return classify(`${subject}\n${cleanBody ?? body}`);
}

async function processEmailMessage(
  payload,
  {
    logger = console,
    allowThreading = true,
    mailer = notificationService,
    channel = null,
    ruleEvaluator = defaultRuleEvaluator,
    classifier = defaultClassifier,
    triageService = emailTriageService,
    hasAttachments = false,
    attachments = [],
    storage = null,
    intakeApproval = null,
    retainedAttachments = [],
  } = {},
) {
  const msg = normalizeMessage(payload);
  validate(msg);
  const approvedIntake = require('./intakeReviewService').isApproval(intakeApproval);

  // Loop guard parity with the Graph pipeline: never process our own mailbox.
  const selfMailbox = (channel === 'power_automate'
    ? process.env.POWER_AUTOMATE_MAILBOX || process.env.GRAPH_SHARED_MAILBOX || ''
    : process.env.GRAPH_SHARED_MAILBOX || '').trim().toLowerCase();
  if (selfMailbox && msg.requesterEmail.toLowerCase() === selfMailbox) {
    logger.log(`[intake] skipped self-addressed message ${msg.messageId}`);
    return { status: "skipped_self", ticket: null };
  }

  // 1) messageId already processed? -> never duplicate. Both stored identities
  // are checked so a message that already arrived through the OTHER source
  // (Graph or IMAP) collapses to a duplicate too.
  const identityFilter = [
    { graphMessageId: msg.messageId },
    ...(msg.internetMessageId
      ? [{ internetMessageId: msg.internetMessageId }]
      : []),
  ];
  const existingByMessage = await prisma.ticket.findFirst({
    where: { OR: identityFilter },
  });
  if (existingByMessage) {
    logger.log(
      `[intake] message ${msg.messageId} already processed (${existingByMessage.ticketNumber})`,
    );
    return { status: "duplicate", ticket: existingByMessage };
  }

  // Same guarantee for activities: a redelivered reply (webhook retry, or the
  // poller racing the webhook) must not append the same comment twice.
  const existingByComment = await prisma.comment.findFirst({
    where: { OR: identityFilter },
    include: { ticket: true },
  });
  if (existingByComment) {
    logger.log(
      `[intake] message ${msg.messageId} already recorded as activity on ${existingByComment.ticket.ticketNumber}`,
    );
    return { status: "duplicate", ticket: existingByComment.ticket };
  }

  // Attachment persistence — the ONE shared path for every channel (IMAP,
  // Graph, dev endpoint). Planning is pure; binaries cache only after the
  // dedupe gates, so a replayed message never stores anything twice.
  //
  // The cached bytes are NOT the record (see services/attachmentStorage.js and
  // services/attachmentFetchService.js): the source message in the mailbox is,
  // and a cache miss re-reads it. So a cache write failure is logged and the
  // ticket is created anyway — losing the ticket because a disk filled up
  // would be the wrong way round. The attachment row keeps its key and
  // metadata, and the first view re-reads and re-caches the bytes.
  const storageClient = storage || getAttachmentStorage();
  const plan = approvedIntake && retainedAttachments.length
    ? { accepted: retainedAttachments, skipped: [], rejected: [] }
    : prepareForStorage(attachments);
  if (plan.skipped.length) {
    // Deliberate, not silent: decorative inline images (signature logos, social
    // icons, pasted pictures) are never persisted — the ticket body is text, so
    // storing them only grows the object store. Reported by name, once per
    // message.
    logger.log(
      `[intake] ${plan.skipped.length} inline image(s) not stored: ` +
        plan.skipped.map((s) => s.filename).join("; "),
    );
  }
  if (plan.rejected.length) {
    logger.warn(
      `[intake] ${plan.rejected.length} attachment(s) rejected: ` +
        plan.rejected.map((r) => `${r.filename} (${r.reason})`).join("; "),
    );
  }
  if (plan.accepted.length && !(approvedIntake && retainedAttachments.length)) {
    try {
      await uploadAll(plan.accepted, storageClient);
    } catch (err) {
      // Degrade to metadata-only. The message is not left unseen for a retry:
      // a retry would re-race the dedupe gates for the same outcome.
      logger.warn(
        `[intake] ${plan.accepted.length} attachment(s) could not be cached: ${err.message} — ` +
          'the ticket is created with attachment metadata; the bytes are re-read on first view'
      );
    }
  }

  // Requester reply on an existing ticket?
  if (allowThreading) {
    const thread = await resolveThread(msg);
    if (thread) {
      let result;
      try {
        result = await prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM "Ticket" WHERE id = ${thread.id} FOR UPDATE`;
          const locked = await tx.ticket.findUniqueOrThrow({ where: { id: thread.id } });
          const fromRequester = msg.requesterEmail.trim().toLowerCase() === locked.requesterEmail.trim().toLowerCase();
          const comment = await tx.comment.create({ data: {
            ticketId: locked.id,
            threadingMetadata: JSON.stringify(thread.threadMatch),
            authorName: truncate(msg.requesterName || "", 120),
            authorEmail: msg.requesterEmail,
            isRequester: fromRequester,
            viaEmail: true,
            graphMessageId: msg.messageId,
            internetMessageId: msg.internetMessageId,
            body: truncate(msg.body.trim() || "(empty message)", COMMENT_MAX),
          } });
          if (plan.accepted.length) await createRows(plan.accepted, {
            ticketId: locked.id, commentId: comment.id, messageId: msg.messageId, source: channel,
          }, tx);
          await require("./emailResponseService").recordEmailResponse(locked, msg, comment, tx);
          const reopened = fromRequester && ["RESOLVED", "CLOSED"].includes(locked.state);
          if (!reopened) {
            const current = await tx.ticket.update({
              where: { id: locked.id }, data: { updatedAt: new Date() },
              include: { assignedAgent: true, team: true },
            });
            return { current, reopened, comment, previousState: locked.state };
          }
          let current;
          current = await tx.ticket.update({
            where: { id: locked.id },
            data: {
              state: "IN_PROGRESS",
              resolvedAt: null,
              closedAt: null,
              resolution: null,
              auditLogs: {
                create: {
                  fromState: locked.state,
                  toState: "IN_PROGRESS",
                  actor: msg.requesterEmail,
                  note: "Reopened by requester reply",
                },
              },
            },
            include: { assignedAgent: true, team: true },
          });
          // Unified trail: the requester is a string actor (an email, not an
          // Agent row), so actorId stays null on purpose.
          await auditService.record(tx, {
            action: "ticket.reopened",
            entityType: "Ticket",
            entityId: locked.id,
            entityLabel: locked.ticketNumber,
            ticketId: locked.id,
            actor: msg.requesterEmail,
            from: { state: locked.state },
            to: { state: "IN_PROGRESS" },
            description: `${locked.ticketNumber} reopened by requester reply`,
            metadata: { via: "email", ...(channel ? { channel } : {}) },
          });
          // Approved policy 7: reopening preserves the previous SLA cycle and
          // starts the next one, with fresh targets from the reopen instant.
          current = await slaService.restartCycle(current, {
            client: tx,
            actor: msg.requesterEmail,
            reason: "Reopened by requester reply",
            include: {
              assignedAgent: true,
              team: true,
              slaCycles: { orderBy: { cycleNumber: "asc" } },
            },
          });
          if (locked.state === "CLOSED" && mailer.hasDurableDelivery) {
            await mailer.notifyClosedTicketReopened(current, current.assignedAgent, tx);
          }
          return { current, reopened, comment, previousState: locked.state };
        }, { timeout: 20000 });
      } catch (err) {
        if (plan.accepted.length) await deleteUploaded(plan.accepted, storageClient);
        if (!isMessageIdentityConflict(err)) throw err;
        const winner = await resolveRaceWinner(identityFilter);
        if (!winner) throw err;
        return { status: "duplicate", ticket: winner };
      }
      const { current, reopened, comment } = result;

      if (reopened && result.previousState === "CLOSED" && !mailer.hasDurableDelivery) {
        await mailer.notifyClosedTicketReopened?.(current, current.assignedAgent);
      }

      logger.log(
        `[intake] ${reopened ? "reopened" : "reply appended to"} ${current.ticketNumber}`,
      );
      return {
        status: reopened ? "reopened" : "comment_added",
        ticket: current,
        comment,
        assignment: null,
        intentContext: {
          thread: { state: result.previousState }, fromRequester: comment.isRequester,
          hasAttachments: attachments?.length ? Boolean(plan.accepted.length || plan.rejected.length) : Boolean(msg.hasAttachments || hasAttachments),
        },
      };
    }
  }
  // when allowThreading is false, fall through to brand-new ticket creation

  if (!approvedIntake) {
    try {
      const priorHold = await prisma.emailIntakeReview.findUnique({ where: { messageKey: msg.internetMessageId || msg.messageId } });
      if (priorHold && priorHold.state !== 'approved') {
        await deleteUploaded(plan.accepted, storageClient);
        return { status: ['pending', 'processing'].includes(priorHold.state) ? 'held_for_review' : 'skipped_non_ticket', ticket: null, reason: priorHold.reasonCode };
      }
    } catch {
      logger.warn('[intake] review lookup unavailable — continuing intake');
    }
  }

  // Automated-mail screening. Deliberately AFTER thread resolution: an
  // automated reply that references an existing ticket still attaches as a
  // comment — only NEW-ticket creation is blocked. This is what keeps Google
  // security alerts, quarantine digests, bounces and noreply notifications
  // out of the queue (and stops the ack-to-noreply bounce loop at the root).
  // Definitive outcome, handled exactly like skipped_self by both channels.
  const staffDecision = approvedIntake ? null : await require('./staffIntakePolicy').assess(msg, { client: prisma, channel });
  const screening = approvedIntake || staffDecision ? null : await intakeScreening.screenMessage(msg, { client: prisma });
  if (screening) {
    // Attachment binaries were uploaded before thread resolution; remove
    // them best-effort so a screened message never orphans objects.
    await deleteUploaded(plan.accepted, storageClient);
    logger.log(
      `[intake] skipped automated message ${msg.messageId} (${screening.reason})`,
    );
    return { status: "skipped_automated", ticket: null, reason: screening.reason };
  }

  // Keep real files eligible for intake, including files rejected by storage.
  const hasNonDecorativeAttachments = Array.isArray(attachments) && attachments.length > 0
    ? plan.accepted.length > 0 || plan.rejected.length > 0
    : msg.hasAttachments || hasAttachments;
  let aiInterpretsIntent = false;
  if (!approvedIntake) {
    try { aiInterpretsIntent = ['ai_review', 'shadow'].includes((await emailTriageService.getSettings(prisma)).mode); }
    catch { /* Preserve deterministic behavior when settings are unavailable. */ }
  }
  const intentReason = approvedIntake || staffDecision || aiInterpretsIntent ? null : require('./newTicketIntent').nonTicketReason(msg, {
    hasAttachments: hasNonDecorativeAttachments,
  });
  if (intentReason) {
    try {
      await require('./intakeReviewService').hold(msg, { channel, reasonCode: intentReason, action: 'skipped_non_ticket' });
      await deleteUploaded(plan.accepted, storageClient);
      logger.log(`[intake] skipped non-ticket message ${msg.messageId} (${intentReason})`);
      return { status: 'skipped_non_ticket', ticket: null, reason: intentReason };
    } catch {
      logger.warn('[intake] recoverable intake record unavailable — continuing intake');
    }
  }
  if (!approvedIntake && !staffDecision && channel && !hasNonDecorativeAttachments) {
    try {
      if (await require('./emailIntentPreview').isSignatureOnlyStaffMail(msg, { client: prisma, hasAttachments: false })) {
        await require('./intakeReviewService').hold(msg, { channel, reasonCode: 'signature_only_staff_mail', action: 'skipped_non_ticket' });
        return { status: 'skipped_non_ticket', ticket: null, reason: 'signature_only_staff_mail' };
      }
      if (await require('./intakeFeedback').matches(msg, prisma)) {
        await require('./intakeReviewService').hold(msg, { channel, reasonCode: 'administrator_feedback', action: 'skipped_non_ticket' });
        return { status: 'skipped_non_ticket', ticket: null, reason: 'Matches administrator intake feedback' };
      }
    } catch {
      logger.warn('[intake] local non-ticket check unavailable — continuing intake');
    }
  }

  // Groq relevance triage is deliberately after deterministic screening and
  // thread resolution. It can only choose whether a NEW-ticket candidate is
  // safe to suppress; category, priority, routing and assignment remain the
  // existing deterministic pipeline below.
  let triageResult;
  try {
    triageResult = approvedIntake ? { action: 'ticket_candidate' } : staffDecision || await triageService.screenMessage(msg, {
      client: prisma,
      logger,
      channel,
      hasAttachments: hasNonDecorativeAttachments,
    });
  } catch {
    // The service is designed to fail open, but intake keeps its own guard so
    // an unexpected programming/database failure can never drop a message.
    triageResult = { action: "ticket_candidate", errorCode: "triage_exception" };
  }
  if (triageResult && ['skipped_non_ticket', 'review_required'].includes(triageResult.action)) {
    let held = false;
    try {
      await require('./intakeReviewService').hold(msg, { channel,
        reasonCode: triageResult.policyCode === 'attachment_requires_review' ? triageResult.policyCode : triageResult.reasonCode || triageResult.policyCode || 'unclear_intent', action: triageResult.action,
        attachments: plan.accepted, rejectedAttachments: plan.rejected, hasAttachments: hasNonDecorativeAttachments });
      held = true;
    } catch {
      logger.warn('[intake] review persistence unavailable — continuing intake');
    }
    if (held) {
      // Retain cached bytes and encrypted metadata for review and later release.
      logger.log(
        `[intake] ${triageResult.action} message ${msg.messageId} ` +
          `(reason=${triageResult.reasonCode || "policy"})`,
      );
      return {
        status: triageResult.action === 'review_required' ? 'held_for_review' : 'skipped_non_ticket',
        ticket: null,
        reason: triageResult.reasonCode || "policy",
      };
    }
  }

  // Admin-configurable parsing rules run first. They influence ONLY the
  // fields their rules explicitly set — everything else falls back to the
  // existing keyword classifier and the default priority. Fail-open: a broken
  // rule configuration can never block inbound mail.
  let ruleResult = { matches: [], effective: {} };
  try {
    const evaluated = await ruleEvaluator({
      subject: msg.subject,
      body: msg.body,
    });
    if (evaluated) ruleResult = evaluated;
  } catch (err) {
    logger.warn(
      `[intake] parsing-rule evaluation failed, continuing without rules: ${err.message}`,
    );
  }

  // New ticket: classify category. A parsing rule that sets a category wins;
  // otherwise the classifier decides. The classifier is injectable
  // (options.classifier); if an injected one returns no usable category the
  // default keyword classifier answers instead, so intake can never stall on
  // a bad classifier.
  const classifierInput = {
    subject: msg.subject,
    body: msg.body,
    cleanBody: msg.cleanBody,
    text: `${msg.subject}\n${msg.body}`,
  };
  let classified = (await classifier(classifierInput)) || {};
  if (typeof classified.category !== "string" || !classified.category.trim()) {
    logger.warn(
      "[intake] classifier returned no usable category — falling back to the keyword classifier",
    );
    classified = await defaultClassifier(classifierInput);
  }
  const category = ruleResult.effective.category ?? classified.category;

  // Priority policy for inbound email: MODERATE until triaged otherwise.
  const priority = ruleResult.effective.priority ?? DEFAULT_PRIORITY;

  // A rule that names an assignment group forces that group; the assignment
  // engine still picks the agent inside it. An unknown or inactive group
  // falls back to normal routing with a warning.
  let forceTeamId = null;
  if (ruleResult.effective.teamKey) {
    const forced = await prisma.team.findUnique({
      where: { key: ruleResult.effective.teamKey },
    });
    if (forced && forced.isActive) forceTeamId = forced.id;
    else
      logger.warn(
        `[intake] parsing rule names unknown/inactive group "${ruleResult.effective.teamKey}" — normal routing applies`,
      );
  }

  // 2) assignment engine decides group + skill + best agent.
  // The routing rules match on the ticket text, so the engine needs it — the
  // sender's own words rather than an entire mail thread, so a keyword in
  // quoted history or a signature cannot decide routing. The subject is passed
  // explicitly: a keyword the sender wrote in the subject outranks body-only
  // matches (see routingService's precedence).
  const routingText = `${msg.subject}\n${msg.cleanBody ?? msg.body}`;

  // An agent named in the greeting is offered the ticket ahead of the rule's
  // preferred agent, but still through the engine's own eligibility gate. Pure
  // read of the sender's own words; it never chooses the group, the category
  // or the priority.
  let addressed = await resolveAddressed(msg, prisma);
  const provisioning = /\b(?:email(?: (?:account|address))?|mailbox) (?:creation|provisioning|setup)\b|\b(?:creat(?:e|ing)|provision(?:ing)?|set(?:ting)? up) (?:[\w-]+ ){0,5}(?:email (?:accounts?|addresses?)|e?mailboxes?|e?mailbox|emails?)\b|\bnew (?:email (?:accounts?|addresses?)|mailboxes|mailbox)\b/i;
  const routingConfig = provisioning.test(msg.subject) || provisioning.test(msg.cleanBody || "")
    ? await prisma.setting.findUnique({ where: { key: "emailProvisioningAssignment" } })
    : null;
  const provisioningAssignment = routingConfig ? JSON.parse(routingConfig.value) : null;
  if (provisioningAssignment && addressed.agentId !== provisioningAssignment.addressedAgentId) {
    addressed = { agentId: null };
  }
  if (addressed.agentId) {
    logger.log(`[intake] ${addressed.reason}`);
  }

  const assignment = await assignmentEngine.assign(
    {
      category,
      priority,
      subject: msg.subject,
      text: routingText,
      restrictedAgentIds: provisioningAssignment?.agentIds ?? null,
      ...(forceTeamId ? { forceTeamId } : {}),
      ...(addressed.agentId
        ? { addressed: { agentId: addressed.agentId, matchedName: addressed.matchedName } }
        : {}),
    },
    prisma,
    logger,
  );

  // 3) create atomically with the ticket-number sequence. If the transaction
  // rolls back, the already-uploaded binaries are removed best-effort so no
  // orphaned objects accumulate; the message stays unseen for a clean retry.
  let ticket;
  try {
    ticket = await prisma.$transaction(async (tx) => {
      const ticketNumber = await nextTicketNumber(tx);
      // The routing decision is part of the ticket's permanent history.
      const ruleNote = assignment.ruleName
        ? `rule "${assignment.ruleName}"` +
          (assignment.matchedKeywords && assignment.matchedKeywords.length
            ? ` (matched: ${assignment.matchedKeywords.join(", ")})`
            : "")
        : "no routing rule matched — default group";
      const auditNote = assignment.agent
        ? `Auto-routed to ${assignment.groupName} via ${ruleNote}; assigned to ${assignment.agent.name}` +
          (assignment.crossTeam ? " from another team (group unchanged)" : "") +
          `: ${assignment.reason}`
        : `Routed to ${assignment.groupName || "triage"} via ${ruleNote} — awaiting assignment (${assignment.reason})`;
      return tx.ticket
        .create({
          data: {
            ticketNumber,
            shortDescription: truncate(msg.subject, 160),
            body: msg.body,
            category,
            priority,
            state: "NEW",
            source: "email",
            requesterEmail: msg.requesterEmail,
            requesterName: msg.requesterName,
            graphMessageId: msg.messageId,
            internetMessageId: msg.internetMessageId,
            graphConversationId: msg.conversationId,
            teamId: assignment.teamId ?? null,
            // Recorded once at creation and never changed afterwards.
            originatingTeamId: assignment.teamId ?? null,
            assignedAgentId: assignment.agent ? assignment.agent.id : null,
            dueAt: computeDueAt(priority),
            auditLogs: {
              create: {
                fromState: null,
                toState: "NEW",
                actor: "system",
                note: auditNote,
              },
            },
          },
          include: { assignedAgent: true, team: true, auditLogs: true },
        })
        .then(async (row) => {
          await auditService.record(tx, {
            action: "ticket.created",
            entityType: "Ticket",
            entityId: row.id,
            entityLabel: row.ticketNumber,
            ticketId: row.id,
            // Intake is a system path: no Agent acts, so actorId stays null.
            actor: "system",
            to: { state: "NEW", priority, category, source: "email" },
            description: `${row.ticketNumber} created from inbound email`,
            metadata: {
              group: assignment.groupName ?? null,
              assignedAgent: assignment.agent ? assignment.agent.name : null,
              rule: assignment.ruleName ?? null,
              ...(assignment.addressedWorkloadExemptAgentId
                ? { addressedWorkloadExemptAgentId: String(assignment.addressedWorkloadExemptAgentId) }
                : {}),
              // Which ingestion channel delivered the message (graph | imap) —
              // diagnostics only; Ticket.source stays 'email' for every channel.
              ...(channel ? { channel } : {}),
              // Which admin parsing rules matched and which of them decided each
              // overridden field (structured metadata, never the message text).
              ...(ruleResult.matches.length
                ? { emailRules: ruleResult.matches.map((m) => m.name) }
                : {}),
              // How many attachments were persisted with the ticket (a count —
              // never names, keys or storage details).
              ...(plan.accepted.length
                ? { attachments: plan.accepted.length }
                : {}),
              // Assigned because the sender addressed somebody by name. The
              // greeting is a fact about the message, so it belongs in the
              // trail — the agent's identity is already on the ticket.
              ...(assignment.addressedAgentUsed
                ? addressed.matchType === "to_recipient"
                  ? { addressedByEmailRecipient: assignment.addressedName }
                  : { addressedByName: assignment.addressedName }
                : {}),
              // Decorative inline images (signature logos and the like) are
              // deliberately not stored; the count is part of the trail.
              ...(plan.skipped.length
                ? { inlineImagesSkipped: plan.skipped.length }
                : {}),
            },
          });
          // Attachment metadata rows commit with the ticket itself.
          await createRows(
            plan.accepted,
            { ticketId: row.id, messageId: msg.messageId, source: channel },
            tx,
          );
          return row;
        });
    });
  } catch (err) {
    await deleteUploaded(plan.accepted, storageClient);
    // Lost the insert race to a concurrent poller that listed the same unseen
    // message. Both passed the dedupe pre-check, and the unique message
    // identity decided: the winner's ticket is the real one. Returning
    // 'duplicate' makes the loser a no-op and stops the message being left
    // unseen for a retry that would only race again.
    if (isMessageIdentityConflict(err)) {
      const winner = await resolveRaceWinner(identityFilter);
      if (winner) {
        logger.log(
          `[intake] message ${msg.messageId} lost an insert race and already exists (${winner.ticketNumber}) — treating as duplicate`,
        );
        return { status: "duplicate", ticket: winner };
      }
    }
    throw err;
  }

  // SLA cycle 1, same policy as the portal path (startCycle also syncs the
  // Ticket.dueAt / responseDueAt mirrors to the working-calendar targets).
  await slaService.startCycle(ticket, {
    cycleNumber: 1,
    startedAt: ticket.createdAt,
  });
  ticket = await prisma.ticket.findUnique({
    where: { id: ticket.id },
    include: {
      assignedAgent: true,
      team: true,
      auditLogs: true,
      slaCycles: { orderBy: { cycleNumber: "asc" } },
    },
  });

  // 4) notifications (development mode: logged, not sent).
  await mailer.notifyNewTicketToDl(ticket);
  await mailer.notifyRequesterAck(ticket);
  if (assignment.agent) {
    await mailer.notifyAssignment(ticket, assignment.agent);
  }

  logger.log(
    `[intake] created ${ticket.ticketNumber} from message ${msg.messageId} ` +
      `(category=${category}, group=${assignment.groupName || "none"}, ` +
      `agent=${assignment.agent ? assignment.agent.email : "awaiting assignment"})`,
  );

  return { status: "created", ticket, assignment, staffPolicy: staffDecision?.policyCode || null, intentContext: { hasAttachments: hasNonDecorativeAttachments } };
}

// The existing audit trail records intake outcomes without retaining subject,
// body, recipient headers or provider tokens. Audit failure never drops mail.
//
// It DOES record who wrote in and which message the row is about. Without those
// two fields a row says only "something happened at 16:19", and the operator
// reading it cannot match the mail in front of them to the outcome the gate
// recorded — which is the single question this ledger exists to answer ("did
// this email get parsed, and where did it go?"). A skipped message is stored
// nowhere else at all, so for those rows the sender is the only way back to the
// message. Still no subject and no body: the sender and the RFC Message-ID are
// facts the mailbox itself publishes on every message.
function ledgerIdentity(payload = {}) {
  const msg = normalizeMessage(payload);
  return {
    sender: msg.requesterEmail || null,
    messageId: msg.internetMessageId || stripMessageId(msg.messageId) || null,
  };
}

async function intakeEmailMessage(payload, options = {}) {
  const result = await processEmailMessage(payload, options);
  if (result.status !== 'duplicate') {
    try {
      const message = normalizeMessage(payload);
      let intentPreview = null;
      if (options.channel && ['created', 'skipped_non_ticket', 'comment_added', 'reopened'].includes(result.status)) {
        try {
          intentPreview = await require('./emailIntentPreview').previewEmailIntent(message, {
            hasAttachments: message.hasAttachments || options.hasAttachments || Boolean(options.attachments?.length),
            ...result.intentContext,
            client: prisma,
          });
        } catch {
          intentPreview = { action: 'review', reason: 'preview_unavailable' };
        }
      }
      await auditService.record(prisma, {
        action: `intake.${result.status}`, entityType: 'EmailIntake',
        ticketId: result.ticket?.id || null,
        entityLabel: result.ticket?.ticketNumber || 'Inbound email',
        description: result.status.replace(/_/g, ' '),
        metadata: {
          channel: options.channel || 'unknown', outcome: result.status,
          ...ledgerIdentity(payload),
          ...(intentPreview ? { intentPreview } : {}),
          reason: result.reason || result.assignment?.reason || null,
          staffPolicy: result.staffPolicy || null,
          greeting: result.assignment?.addressedDecision || null,
          group: result.assignment?.groupName || null,
          agent: result.assignment?.agent?.name || null,
        },
      });
    } catch { (options.logger || console).warn('[intake] decision audit unavailable'); }
  }
  return result;
}

module.exports = {
  intakeEmailMessage,
  IntakeValidationError,
  normalizeMessage,
  resolveAddressed,
  validate,
};
