const { createHash } = require('node:crypto');
const audit = require('./auditService');

const ACTION = 'email.marked_non_support';

function fingerprint(sender, subject, body) {
  if (!sender || !subject || subject.length >= 160 || !body?.trim()) return null;
  return createHash('sha256').update(JSON.stringify([
    sender.trim().toLowerCase(), subject, body.replace(/\r\n/g, '\n').trim(),
  ])).digest('hex');
}

async function record(ticket, agent, client) {
  await require('./intakeReviewService').captureCorrection(ticket, agent, client);
  await audit.record(client, {
    action: ACTION,
    entityType: 'EmailIntake',
    entityId: ticket.id,
    entityLabel: fingerprint(ticket.requesterEmail, ticket.shortDescription, ticket.body),
    ticketId: ticket.id,
    actor: agent,
    description: `${ticket.ticketNumber} marked as not a support request`,
  });
}

async function matches(message, client) {
  const key = fingerprint(message.requesterEmail, message.subject, message.body);
  if (!key) return false;
  return Boolean(await client.auditEvent.findFirst({
    where: { action: ACTION, entityLabel: key },
    select: { id: true },
  }));
}

module.exports = { record, matches };
