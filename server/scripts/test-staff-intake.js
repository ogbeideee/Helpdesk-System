process.env.JWT_SECRET = 'staff-intake-test-key';
require('./lib/testdb').use('staff-intake');
const assert = require('node:assert/strict');
const p = require('../src/lib/prisma');
const policy = require('../src/services/staffIntakePolicy');
const { ensureTeams } = require('../src/teams');
const { intakeEmailMessage } = require('../src/services/ticketIntake');
const quiet = { log() {}, warn() {}, error() {} };
const settings = { intakeMailboxAddresses: 'helpdesk@example.com', intakeAddressedAliases: '' };
const agents = [
  { id: 1, name: 'Alex Sender', email: 'alex@example.com', role: 'agent', isActive: true },
  { id: 2, name: 'Farah Receiver', email: 'farah@example.com', role: 'agent', isActive: true },
  { id: 3, name: 'Andra Approver', email: 'andra@example.com', role: 'user', isActive: true },
];
const base = { requesterEmail: 'alex@example.com', subject: 'RE: Tools of trade for a developer',
  cleanBody: 'Dear Andra,\nSee below specification for approval, as we currently do not have a spare available. Laptop: example specifications.',
  recipients: { to: ['andra@example.com', 'helpdesk@example.com'], cc: [] } };
const ask = { ...base, subject: 'Laptop request', cleanBody: 'Dear Farah,\nPlease provide a replacement laptop.' };
async function main() {
  const decide = message => policy.evaluate(message, { agents, settings });
  assert.equal(decide(base).reasonCode, 'staff_not_clear_request');
  for (const text of ['Please approve these specifications.', 'Please find the diagnosis report below.', 'The battery needs replacing.', 'Thanks, it works now.', 'Following diagnosis, we recommend a memory upgrade.', 'The vendor asked us to please provide a laptop.', 'Andra said I cannot access the VPN.']) {
    assert.equal(decide({ ...base, cleanBody: text }).action, 'review_required', text);
  }
  assert.equal(decide(ask).action, 'ticket_candidate', 'clear shared-helpdesk request is permitted');
  assert.equal(decide({ ...ask, recipients: { to: ['farah@example.com'], cc: ['helpdesk@example.com'] } }).action, 'ticket_candidate', 'direct colleague request with copied inbox is permitted');
  assert.equal(decide({ ...ask, recipients: { to: ['andra@example.com'], cc: ['helpdesk@example.com'] } }).action, 'ticket_candidate', 'unambiguous named colleague is permitted');
  assert.equal(decide({ ...ask, cleanBody: 'Dear Andra,\nPlease provide a replacement laptop.', recipients: { to: ['andra@example.com'], cc: ['helpdesk@example.com'] } }).reasonCode, 'staff_recipient_unclear');
  assert.equal(decide({ ...ask, recipients: null }).action, 'review_required');
  assert.equal(decide({ ...base, subject: 'Re: Please reset my password', cleanBody: '' }).action, 'review_required', 'old subject cannot establish fresh work');
  assert.equal(decide({ ...ask, cleanBody: null }).action, 'review_required');
  assert.equal(decide({ ...ask, requesterEmail: 'employee@example.com' }), null);
  assert.equal(decide({ ...ask, requesterEmail: 'andra@example.com' }), null, 'ordinary user account is not staff');
  for (const text of ['I cannot access the VPN.', "My laptop won't turn on.", 'Could you reset my password?']) assert.equal(decide({ ...ask, cleanBody: text }).action, 'ticket_candidate');
  assert.equal(decide({ ...ask, cleanBody: 'Could you please reset my password?' }).action, 'ticket_candidate');
  await ensureTeams(p);
  const sender = await p.agent.create({ data: { name: agents[0].name, email: agents[0].email, role: 'agent' } });
  await p.agent.create({ data: { name: agents[1].name, email: agents[1].email, role: 'agent' } });
  await p.setting.create({ data: { key: 'intakeMailboxAddresses', value: settings.intakeMailboxAddresses } });
  await p.setting.create({ data: { key: 'intakeRelevanceMode', value: 'disabled' } });
  let modelCalls = 0, notifications = 0;
  const triageService = { async screenMessage() { modelCalls++; return { action: 'ticket_candidate', disposition: 'ticket', confidence: .99, intent: 'support_request' }; } };
  const mailer = Object.fromEntries(['notifyNewTicketToDl', 'notifyRequesterAck', 'notifyAssignment', 'notifyReplyReceived'].map(k => [k, async () => { notifications++; }]));
  let seq = 0;
  const intake = message => intakeEmailMessage({ from: message.requesterEmail, messageId: `staff-${++seq}`, subject: message.subject,
    body: message.cleanBody || '> Please fix an old issue.', cleanBody: message.cleanBody, recipients: message.recipients }, { channel: 'power_automate', logger: quiet, mailer, triageService });
  const report = await intake(base);
  assert.equal(report.status, 'held_for_review');
  assert.equal(await p.ticket.count(), 0);
  assert.equal(modelCalls, 0, 'model cannot override staff gate');
  assert.equal(notifications, 0, 'review does not send ticket acknowledgement');
  assert.equal(await p.emailIntakeReview.count({ where: { state: 'pending' } }), 1);
  const staffInduction = await intake({ ...base, subject: 'Induction plan' });
  assert.equal(staffInduction.status, 'held_for_review', 'staff rule also governs otherwise permitted announcements');
  const shared = await intake(ask);
  assert.equal(shared.status, 'created');
  assert.equal(shared.staffPolicy, 'staff_explicit_request');
  const colleague = await intake({ ...ask, recipients: { to: ['farah@example.com'], cc: ['helpdesk@example.com'] } });
  assert.equal(colleague.status, 'created', 'new explicit staff request overrides copied-mail suppression');
  const external = await intake({ ...base, requesterEmail: 'employee@example.com' });
  assert.equal(external.status, 'created', 'ordinary employee flow remains governed by AI');
  assert.equal(modelCalls, 1);
  const thread = await intakeEmailMessage({ from: sender.email, messageId: 'staff-threaded-reply', subject: `Re: ${shared.ticket.ticketNumber}`,
    body: 'Thanks.', cleanBody: 'Thanks.' }, { channel: 'power_automate', logger: quiet, mailer, triageService });
  assert.equal(thread.status, 'comment_added', 'existing replies remain on their ticket');
  const approved = await require('../src/services/intakeReviewService').resolve(
    (await p.emailIntakeReview.findFirstOrThrow({ where: { state: 'pending' } })).id, 'approve', 'Administrator confirmed work', { role: 'admin', name: 'Reviewer' });
  assert.equal(approved.state, 'approved', 'authorized release bypasses staff gate');
  const recall = await intake({ ...base, subject: 'Recall: Tools of trade for a developer' });
  assert.equal(recall.status, 'skipped_automated');
  console.log('Staff intake passed: approval reports held, explicit shared/colleague requests accepted, AI cannot override, ordinary employees and existing replies preserved');
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => p.$disconnect());
