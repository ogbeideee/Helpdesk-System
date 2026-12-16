// Admin-only recoverable intake holds. No ticket, workload, SLA or mail exists
// until approval. Payloads use authenticated encryption, separate from delivery.
const crypto = require('node:crypto');
const prisma = require('../lib/prisma');
const audit = require('./auditService');
const APPROVAL = Symbol('intake-review-approval');
function isApproval(value) { return value === APPROVAL; }
function cryptKey() {
  if (!process.env.JWT_SECRET) throw new Error('Intake encryption unavailable');
  return crypto.createHash('sha256').update(`ticketdesk-intake:${process.env.JWT_SECRET}`).digest();
}
function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', cryptKey(), iv);
  const bytes = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return [iv, cipher.getAuthTag(), bytes].map(v => v.toString('base64')).join('.');
}
function decrypt(value) {
  const [iv, tag, bytes] = value.split('.').map(v => Buffer.from(v, 'base64'));
  const cipher = crypto.createDecipheriv('aes-256-gcm', cryptKey(), iv);
  cipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([cipher.update(bytes), cipher.final()]).toString());
}
function requireAdmin(actor) {
  if (!actor || actor.role !== 'admin') throw Object.assign(new Error('Administrator access required'), { status: 403 });
}
async function hold(message, { channel, reasonCode, action, attachments = [], rejectedAttachments = [], hasAttachments = false }, client = prisma) {
  const messageKey = message.internetMessageId || message.messageId;
  // Never keep unbounded arbitrary metadata, raw provider prose or attachments.
  const payload = encrypt({
    messageId: message.messageId, internetMessageId: message.internetMessageId,
    conversationId: message.conversationId, from: message.requesterEmail,
    name: message.requesterName, subject: message.subject,
    body: message.body, cleanBody: message.cleanBody,
    inReplyTo: message.inReplyTo, references: message.references,
    attachmentNotice: Boolean(hasAttachments),
    attachments: attachments.map(a => ({ filename: a.filename, mimeType: a.mimeType, size: a.size,
      storageKey: a.storageKey, messageId: message.messageId, source: channel })),
    rejectedAttachments: rejectedAttachments.map(a => ({ filename: a.filename, reason: a.reason })),
  });
  const data = { messageKey, payload, channel, reasonCode,
    state: action === 'skipped_non_ticket' ? 'suppressed' : 'pending' };
  try {
    return await client.$transaction(async tx => {
      const row = await tx.emailIntakeReview.create({ data });
      if (row.state === 'pending') {
        const admins = await tx.agent.findMany({ where: { role: 'admin', isActive: true }, select: { id: true } });
        if (admins.length) await tx.notification.createMany({ data: admins.map(admin => ({ agentId: admin.id,
          type: 'intake_review', title: 'Email needs intake review', body: 'Review held email in Settings → Intake review.' })) });
        const settings = await require('./settingsService').getAll(tx, 'intake');
        const ids = String(settings.intakeReviewAlertAgentIds || '').split(',').map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
        if (ids.length) {
          const recipients = await tx.agent.findMany({ where: { id: { in: ids }, isActive: true, role: { in: ['admin', 'agent'] } }, select: { email: true } });
          for (const recipient of recipients) await require('../mailer').queueIntakeReviewAlert({ id: row.id, subject: message.subject, reasonCode,
            attachmentCount: attachments.length }, recipient, tx);
        }
      }
      return row;
    });
  }
  catch (error) {
    if (error.code !== 'P2002') throw error;
    return client.emailIntakeReview.findUniqueOrThrow({ where: { messageKey } });
  }
}
async function list(actor, state = 'pending', client = prisma) {
  requireAdmin(actor);
  if (!['pending', 'suppressed', 'dismissed', 'approved', 'processing'].includes(state)) throw Object.assign(new Error('Invalid intake state'), { status: 400 });
  const rows = await client.emailIntakeReview.findMany({ where: { state }, orderBy: { createdAt: 'asc' }, take: 100 });
  return rows.map(({ payload, ...row }) => {
    const mail = decrypt(payload);
    const parsed = require('../email/emailParser').separateQuotedContent(mail.body);
    return { ...row, subject: mail.subject, sender: mail.from, text: mail.cleanBody ?? '(Sender-written text unavailable)', quotedText: parsed.quotedText || null,
      attachmentNotice: Boolean(mail.attachmentNotice),
      attachments: (mail.attachments || []).map((a, index) => ({ index, filename: a.filename, size: a.size })),
      rejectedAttachments: mail.rejectedAttachments || [] };
  });
}
async function resolve(id, choice, note, actor, client = prisma) {
  requireAdmin(actor);
  if (!Number.isSafeInteger(id) || id < 1 || !['approve', 'dismiss'].includes(choice)
    || typeof note !== 'string' || !note.trim() || note.length > 500) {
    throw Object.assign(new Error('Choose approve or dismiss and provide a note (1–500 characters)'), { status: 400 });
  }
  const row = await client.emailIntakeReview.findUnique({ where: { id } });
  if (!row) throw Object.assign(new Error('Intake item not found'), { status: 404 });
  if (choice === 'dismiss') {
    return client.$transaction(async tx => {
      const changed = await tx.emailIntakeReview.updateMany({ where: { id, state: { in: ['pending', 'suppressed'] } }, data: {
        state: 'dismissed', reviewedBy: actor.id, reviewNote: note.trim(), reviewedAt: new Date(),
      } });
      if (!changed.count) throw Object.assign(new Error('Intake item already reviewed'), { status: 409 });
      await audit.record(tx, { actor, action: 'email_intake.dismissed', entityType: 'EmailIntakeReview', entityId: id,
        description: 'Intake message marked as non-support', metadata: { reasonCode: row.reasonCode, note: note.trim() } });
      return { state: 'dismissed' };
    });
  }
  const leaseUntil = new Date(Date.now() + 10 * 60000);
  const claimed = await client.emailIntakeReview.updateMany({ where: { id, OR: [
    { state: { in: ['pending', 'suppressed', 'dismissed'] } },
    { state: 'processing', leaseUntil: { lt: new Date() } },
  ] }, data: { state: 'processing', leaseUntil } });
  if (!claimed.count) throw Object.assign(new Error('Intake item already reviewed or being processed'), { status: 409 });
  try {
    const mail = decrypt(row.payload);
    let retainedAttachments = mail.attachments || [];
    let recoveredParts = [];
    if ((mail.attachmentNotice && !retainedAttachments.length) || mail.rejectedAttachments?.length) {
      const fetcher = require('./attachmentFetchService').defaultSourceFetchers()[row.channel];
      if (fetcher) recoveredParts = await fetcher({ attachment: { messageId: mail.messageId, source: row.channel }, logger: console });
      if (!Array.isArray(recoveredParts) || !recoveredParts.length) throw Object.assign(new Error('Original attachments must be recovered before this message can be released'), { status: 409 });
      retainedAttachments = [];
    }
    const result = await require('./ticketIntake').intakeEmailMessage(mail, { channel: row.channel, intakeApproval: APPROVAL,
      retainedAttachments, attachments: recoveredParts, hasAttachments: Boolean(mail.attachmentNotice) });
    if (!result.ticket) throw new Error('Approval did not create or locate a ticket');
    await client.$transaction(async tx => {
      await tx.emailIntakeReview.update({ where: { id }, data: { state: 'approved', leaseUntil: null,
        ticketId: result.ticket.id, reviewedBy: actor.id, reviewNote: note.trim(), reviewedAt: new Date() } });
      await audit.record(tx, { actor, action: 'email_intake.approved', entityType: 'EmailIntakeReview', entityId: id,
        ticketId: result.ticket.id, description: 'Intake message released to ticket pipeline', metadata: { note: note.trim() } });
    });
    return { state: 'approved', ticketId: result.ticket.id, ticketNumber: result.ticket.ticketNumber };
  } catch (error) {
    await client.emailIntakeReview.updateMany({ where: { id, state: 'processing', leaseUntil }, data: { state: row.state === 'processing' ? 'pending' : row.state, leaseUntil: null } });
    throw error;
  }
}
async function labels(actor, client = prisma) {
  requireAdmin(actor);
  const rows = await client.emailIntakeReview.findMany({ where: { state: { in: ['approved', 'dismissed'] }, reviewedAt: { not: null } }, orderBy: { id: 'asc' }, take: 1000 });
  return rows.map(row => {
    const mail = decrypt(row.payload);
    return { id: `intake-${row.id}`, subject: mail.subject, cleanBody: mail.cleanBody ?? '',
      from: mail.from, expected: row.state === 'approved' ? 'ticket' : 'skip' };
  });
}
async function captureCorrection(ticket, actor, client = prisma) {
  requireAdmin(actor);
  if (ticket.source !== 'email') return;
  const parsed = require('../email/emailParser').separateQuotedContent(ticket.body);
  const messageKey = `feedback-ticket:${ticket.id}`;
  const data = {
    payload: encrypt({ messageId: ticket.graphMessageId, internetMessageId: ticket.internetMessageId,
      from: ticket.requesterEmail, subject: ticket.shortDescription, body: ticket.body, cleanBody: parsed.cleanBody }),
    state: 'dismissed', reasonCode: 'administrator_feedback', ticketId: ticket.id,
    reviewedBy: actor.id, reviewedAt: new Date(), reviewNote: 'Existing ticket marked as non-support',
  };
  await client.emailIntakeReview.upsert({ where: { messageKey }, create: { messageKey, ...data }, update: data });
}
async function readAttachment(id, index, actor, client = prisma, storage = null) {
  requireAdmin(actor);
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(index) || index < 0) throw Object.assign(new Error('Attachment not found'), { status: 404 });
  const row = await client.emailIntakeReview.findUnique({ where: { id } });
  if (!row) throw Object.assign(new Error('Attachment not found'), { status: 404 });
  const attachment = (decrypt(row.payload).attachments || [])[index];
  if (!attachment) throw Object.assign(new Error('Attachment not found'), { status: 404 });
  const result = await require('./attachmentFetchService').readAttachmentContent({ attachment,
    storage: storage || require('./attachmentStorage').getAttachmentStorage() });
  return { filename: attachment.filename, content: result.content };
}
module.exports = { hold, list, resolve, labels, captureCorrection, readAttachment, isApproval };
