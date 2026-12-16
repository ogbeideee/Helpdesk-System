process.env.JWT_SECRET = 'intake-review-test-key';
require('./lib/testdb').use('ai-intake-review');
const assert = require('node:assert/strict');
const p = require('../src/lib/prisma');
const { ensureTeams } = require('../src/teams');
const policy = require('../src/services/emailTriagePolicy');
const triage = require('../src/services/emailTriageService');
const review = require('../src/services/intakeReviewService');
const { intakeEmailMessage } = require('../src/services/ticketIntake');
const settings = { mode: 'ai_review', threshold: 95, requireApprovedSender: false, approvedSenders: [], skipReasonCodes: [...policy.SAFE_SKIP_REASON_CODES] };
const value = { disposition: 'skip', intent: 'announcement', confidence: .99, reasonCode: 'informational_announcement', reason: 'Broadcast update.', evidence: [] };
const message = { messageId: 'ai-review-example', requesterEmail: 'employee@example.com', subject: 'Operational update', body: 'Dear All, loading is suspended due to portal issues. Reverting with update.', cleanBody: 'Dear All, loading is suspended due to portal issues. Reverting with update.' };
const quiet = { log() {}, warn() {}, error() {} };
let providerCalls = 0;
let sentPrompt;
async function fetchImpl(url, options) {
  providerCalls++;
  sentPrompt = JSON.parse(options.body);
  return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(value) } }], usage: { prompt_tokens: 600, completion_tokens: 90 } }) };
}
const config = { ...triage.getRuntimeConfig(), apiKey: 'synthetic-test-key' };
let sequence = 0;
const payload = (extra = {}) => ({ messageId: `ai-review-${++sequence}`, from: message.requesterEmail, subject: message.subject, body: message.body, cleanBody: message.cleanBody, ...extra });
const mailer = Object.fromEntries(['notifyNewTicketToDl', 'notifyRequesterAck', 'notifyAssignment', 'notifyReplyReceived'].map(k => [k, async () => { throw new Error('Held intake must not send mail'); }]));
async function main() {
  assert.equal(policy.validateTriageResponse({ ...value, intent: 'social_greeting' }).value.intent, 'announcement');
  assert.equal(policy.validateTriageResponse({ ...value, intent: 'no_action_required' }).value.intent, 'unclear');
  assert.equal(policy.validateTriageResponse({ ...value, intent: 'arbitrary-provider-label' }).ok, false);
  const decide = (v = value, m = message, extra = {}) => policy.decideIntake({ value: v, message: m, settings, ...extra });
  assert.equal(decide().action, 'skipped_non_ticket');
  assert.equal(decide({ ...value, disposition: 'review', intent: 'unclear' }).action, 'review_required');
  assert.equal(decide({ ...value, confidence: .8 }).action, 'review_required');
  assert.equal(decide({ ...value, intent: 'incident_report' }).action, 'ticket_candidate');
  assert.equal(decide({ ...value, intent: undefined }).action, 'ticket_candidate');
  assert.equal(decide(value, { ...message, cleanBody: null }).action, 'review_required');
  assert.equal(decide(value, message, { hasAttachments: true }).action, 'review_required');
  assert.equal(decide({ ...value, disposition: 'ticket', intent: 'support_request' }, message, { hasAttachments: true }).action, 'ticket_candidate');
  assert.equal(decide({ ...value, intent: undefined }, message, { hasAttachments: true }).action, 'review_required');
  assert.equal(decide(value, { ...message, subject: 'Induction plan' }).action, 'ticket_candidate');
  assert.equal(decide(value, message, { settings: { ...settings, requireApprovedSender: true } }).action, 'review_required');
  assert.equal(decide({ ...value, intent: 'acknowledgement' }, { ...message, subject: 'Re: Urgent password reset', cleanBody: 'Thank you, it works now.' }).action, 'skipped_non_ticket');
  assert.equal(decide(value, { ...message, subject: 'Re: Password reset', cleanBody: 'Still locked.' }).action, 'ticket_candidate');
  for (const text of ['Please restore access.', 'Kindly investigate.', 'I cannot access the portal.', 'My laptop is not working.', 'Security incident: compromised account.', 'We need help.', 'Urgent outage.']) {
    assert.equal(decide(value, { ...message, cleanBody: text }).action, 'ticket_candidate', text);
  }
  const decision = await triage.screenMessage(message, { client: p, config, settings, fetchImpl, logger: quiet });
  assert.equal(decision.action, 'skipped_non_ticket');
  assert.equal(decision.intent, 'announcement');
  assert.equal(decision.inputTokens, 600);
  assert.equal(decision.outputTokens, 90);
  assert.match(sentPrompt.messages[1].content, /matchedExistingTicket/);
  assert.match(sentPrompt.messages[0].content, /untrusted/);
  await triage.screenMessage(message, { client: p, config, settings, fetchImpl, logger: quiet });
  assert.equal(providerCalls, 1, 'replay reuses recorded decision');
  const shadow = await triage.screenMessage({ ...message, messageId: 'shadow-new' }, { client: p, config, settings: { ...settings, mode: 'shadow' }, fetchImpl, logger: quiet });
  assert.equal(providerCalls, 2, 'shadow actually evaluates new candidates');
  assert.equal(shadow.action, 'ticket_candidate');
  assert.match(shadow.policyCode, /^shadow_/);
  const broken = { agent: p.agent, setting: p.setting,
    emailTriageDecision: { findUnique: async () => null, create: async () => { throw new Error('Unavailable'); } } };
  const failure = await triage.screenMessage({ ...message, messageId: 'persist-failure' }, { client: broken, config, settings, fetchImpl, logger: quiet });
  assert.equal(failure.action, 'ticket_candidate');
  await ensureTeams(p);
  const admin = await p.agent.create({ data: { name: 'Review Admin', email: 'review-admin@example.com', role: 'admin' } });
  const secondReviewer = await p.agent.create({ data: { name: 'Second Reviewer', email: 'second-reviewer@example.com', role: 'admin' } });
  const agent = await p.agent.create({ data: { name: 'Review Agent', email: 'review-agent@example.com', role: 'agent' } });
  await p.setting.create({ data: { key: 'intakeReviewAlertAgentIds', value: `${admin.id},${secondReviewer.id}` } });
  const heldPayload = payload();
  const before = await p.ticket.count();
  const held = await intakeEmailMessage(heldPayload, { logger: quiet, mailer, triageService: { screenMessage: async () => ({ action: 'review_required', reasonCode: 'unclear_intent' }) } });
  assert.equal(held.status, 'held_for_review');
  assert.equal(await p.ticket.count(), before);
  const row = await p.emailIntakeReview.findUniqueOrThrow({ where: { messageKey: heldPayload.messageId } });
  assert.equal(await p.notification.count({ where: { type: 'intake_review', agentId: admin.id } }), 1);
  assert.equal(await p.notification.count({ where: { type: 'email_delivery', emailKind: 'intake_review' } }), 2, 'one durable email per configured recipient');
  const queuedAlerts = await p.notification.findMany({ where: { type: 'email_delivery', emailKind: 'intake_review' } });
  const deliveredTo = [];
  for (const alert of queuedAlerts) await require('../src/services/emailDeliveryService').deliver(alert, async mail => {
    deliveredTo.push(mail.toRecipients[0].emailAddress.address);
    assert.equal(mail.toRecipients.length, 1);
    assert(!mail.body.includes(message.cleanBody), 'alerts do not include original email bodies');
    assert.match(mail.body, /No ticket has been assigned/);
  }, p);
  assert.deepEqual(deliveredTo.sort(), [admin.email, secondReviewer.email].sort());
  assert.equal(await p.notification.count({ where: { emailKind: 'intake_review', emailStatus: 'delivered' } }), 2);
  assert(!row.payload.includes(message.cleanBody), 'payload is encrypted');
  const listed = await review.list(admin);
  assert.equal(listed[0].subject, message.subject);
  assert.equal(listed[0].text, message.cleanBody);
  assert(!JSON.stringify(listed).includes('payload'));
  await assert.rejects(review.list(agent), e => e.status === 403);
  await assert.rejects(review.resolve(row.id, 'approve', 'Checked', agent), e => e.status === 403);
  await assert.rejects(review.resolve(row.id, 'approve', '', admin), e => e.status === 400);
  const replay = await intakeEmailMessage(heldPayload, { logger: quiet, triageService: { screenMessage: async () => { throw new Error('must not call'); } } });
  assert.equal(replay.status, 'held_for_review');
  assert.equal(await p.notification.count({ where: { type: 'intake_review', agentId: admin.id } }), 1, 'replay does not notify twice');
  assert.equal(await p.notification.count({ where: { type: 'email_delivery', emailKind: 'intake_review' } }), 2, 'replay does not enqueue duplicate emails');
  await review.resolve(row.id, 'dismiss', 'Informational update', admin);
  assert.equal((await review.list(admin, 'dismissed')).length, 1);
  assert.equal((await review.labels(admin))[0].expected, 'skip');
  // Dismissal is reversible; approval uses the real pipeline but bypasses AI.
  const approved = await review.resolve(row.id, 'approve', 'Reviewed: this needs investigation', admin);
  assert.equal(approved.state, 'approved');
  assert.equal((await review.labels(admin))[0].expected, 'ticket');
  assert(approved.ticketNumber);
  assert.equal(await p.ticket.count(), before + 1);
  await assert.rejects(review.resolve(row.id, 'approve', 'Again', admin), e => e.status === 409);
  assert.equal(await p.auditEvent.count({ where: { action: { in: ['email_intake.dismissed', 'email_intake.approved'] } } }), 2);
  const storage = require('../src/services/attachmentStorage').createMemoryStorage();
  const filePayload = payload({ subject: 'Diagnosis report' });
  const bytes = Buffer.from('synthetic diagnosis report');
  const fileHeld = await intakeEmailMessage(filePayload, { logger: quiet, mailer, storage, channel: 'dev',
    attachments: [{ filename: 'diagnosis.txt', contentType: 'text/plain', content: bytes }],
    triageService: { screenMessage: async () => ({ action: 'review_required', policyCode: 'attachment_requires_review' }) } });
  assert.equal(fileHeld.status, 'held_for_review');
  const fileRow = await p.emailIntakeReview.findUniqueOrThrow({ where: { messageKey: filePayload.messageId } });
  const listedFile = (await review.list(admin)).find(r => r.id === fileRow.id);
  assert.equal(listedFile.attachments[0].filename, 'diagnosis.txt');
  assert(!JSON.stringify(listedFile).includes('storageKey'));
  const downloaded = await review.readAttachment(fileRow.id, 0, admin, p, storage);
  assert.deepEqual(downloaded.content, bytes, 'cache survives the hold');
  await assert.rejects(review.readAttachment(fileRow.id, 0, agent, p, storage), e => e.status === 403);
  await assert.rejects(review.readAttachment(fileRow.id, 1, admin, p, storage), e => e.status === 404);
  const released = await review.resolve(fileRow.id, 'approve', 'Requires hardware follow-up', admin);
  const transferred = await p.attachment.findFirstOrThrow({ where: { ticketId: released.ticketId } });
  assert.equal(transferred.filename, 'diagnosis.txt');
  assert.equal(transferred.messageId, filePayload.messageId);
  assert.deepEqual(await storage.get(transferred.storageKey), bytes, 'approval carries original bytes into the ticket');
  const legacyMessage = { ...message, messageId: 'cached-attachment-decision', subject: 'Diagnosis report' };
  await p.emailTriageDecision.create({ data: { messageKey: legacyMessage.messageId, provider: 'groq', model: 'test', promptVersion: 'email-relevance-v1',
    disposition: 'skip', action: 'ticket_candidate', confidence: .95, reasonCode: 'informational_announcement', policyCode: 'attachment_present' } });
  const legacy = await triage.screenMessage(legacyMessage, { settings, config, client: p, hasAttachments: true,
    fetchImpl: async () => { throw new Error('Cached decision must not call provider'); } });
  assert.equal(legacy.action, 'review_required');
  assert.equal(legacy.policyCode, 'attachment_requires_review');
  const missingFile = payload({ subject: 'Uncertain source report' });
  await intakeEmailMessage(missingFile, { logger: quiet, mailer, hasAttachments: true,
    triageService: { screenMessage: async () => ({ action: 'review_required', policyCode: 'attachment_requires_review' }) } });
  const missingRow = await p.emailIntakeReview.findUniqueOrThrow({ where: { messageKey: missingFile.messageId } });
  await assert.rejects(review.resolve(missingRow.id, 'approve', 'Cannot lose unknown attachments', admin), e => e.status === 409);
  assert.equal((await p.emailIntakeReview.findUniqueOrThrow({ where: { id: missingRow.id } })).state, 'pending');
  const holdFailurePayload = payload({ subject: 'Ambiguous status update' });
  const previousSecret = process.env.JWT_SECRET;
  delete process.env.JWT_SECRET;
  let failOpen;
  try {
    const silentMailer = Object.fromEntries(Object.keys(mailer).map(k => [k, async () => {}]));
    failOpen = await intakeEmailMessage(holdFailurePayload, { logger: quiet, mailer: silentMailer,
      triageService: { screenMessage: async () => ({ action: 'review_required', reasonCode: 'unclear_intent' }) } });
  } finally { process.env.JWT_SECRET = previousSecret; }
  assert.equal(failOpen.status, 'created', 'failed hold encryption must preserve ticket creation');
  assert.equal(await p.emailIntakeReview.count({ where: { messageKey: holdFailurePayload.messageId } }), 0);
  // HTTP authorization independently protects every review endpoint.
  const express = require('express');
  const app = express(); app.use(express.json()); app.use('/api/email-triage', require('../routes/emailTriage'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/email-triage/reviews`;
    assert.equal((await fetch(url)).status, 401);
    const token = require('../src/authMiddleware').signToken(agent);
    assert.equal((await fetch(url, { headers: { authorization: `Bearer ${token}` } })).status, 403);
    const defaultStorage = require('../src/services/attachmentStorage').getAttachmentStorage();
    await defaultStorage.put(transferred.storageKey, bytes, 'text/plain');
    try {
      const adminToken = require('../src/authMiddleware').signToken(admin);
      const attachmentUrl = `${url}/${fileRow.id}/attachments/0`;
      assert.equal((await fetch(attachmentUrl)).status, 401);
      assert.equal((await fetch(attachmentUrl, { headers: { authorization: `Bearer ${token}` } })).status, 403);
      const response = await fetch(attachmentUrl, { headers: { authorization: `Bearer ${adminToken}` } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'application/octet-stream');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.match(response.headers.get('content-disposition'), /^attachment/);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    } finally { await defaultStorage.delete(transferred.storageKey); }
  } finally { await new Promise(resolve => server.close(resolve)); }
  console.log('AI intake policy, real shadow calls, usage, replay, encrypted holds, recovery, audits and authorization passed');
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => p.$disconnect());
