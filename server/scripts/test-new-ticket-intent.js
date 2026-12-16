require('./lib/testdb').use('new-ticket-intent');
const assert = require('node:assert/strict');
const prisma = require('../src/lib/prisma');
const { nonTicketReason } = require('../src/services/newTicketIntent');
const { intakeEmailMessage } = require('../src/services/ticketIntake');
const { ensureTeams } = require('../src/teams');
const announcement = {
  subject: 'Temporary Suspension of Loading Activities Due to Portal Issues',
  cleanBody: 'Dear All,\n\nI wish to bring to your attention that loading activities have been temporarily suspended due to an issue with the portal, which is currently affecting our operations.\n\nWe are unable to proceed with loading until the portal issue is resolved.\n\nReverting with update.',
};
announcement.body = announcement.cleanBody;
const quoted = { subject: 'Re: URGENT: INTERNET SERVICE DEPLOYMENT', cleanBody: '', body: '> Please deploy internet service at the station.' };
const cases = [
  ['announcement', announcement, {}, 'operational_suspension_announcement'],
  ['quoted reply', quoted, {}, 'quoted_only_unmatched_reply'],
  ['unknown cleaned text', { ...quoted, cleanBody: null }, {}, null],
  ['missing cleaned text', { ...quoted, cleanBody: undefined }, {}, null],
  ['subject-only request', { ...quoted, body: '' }, {}, null],
  ['forward', { ...quoted, subject: 'Fw: Internet deployment' }, {}, null],
  ['replied forward', { ...quoted, subject: 'Re: Fwd: Internet deployment' }, {}, null],
  ['fresh request', { ...quoted, cleanBody: 'Please investigate.' }, {}, null],
  ['parser disagreement', { ...quoted, body: 'Please fix my connection.' }, {}, null],
  ['reply attachment', quoted, { hasAttachments: true }, null],
  ['announcement attachment', announcement, { hasAttachments: true }, null],
  ['induction exception', { ...quoted, subject: 'Re: Induction plan' }, {}, null],
  ['incident without please', { ...announcement, cleanBody: 'Dear All,\nThe portal is unavailable and we cannot load.' }, {}, null],
  ['no broadcast greeting', { ...announcement, cleanBody: announcement.cleanBody.replace('Dear All,', 'Dear IT,') }, {}, null],
  ['missing update commitment', { ...announcement, cleanBody: announcement.cleanBody.replace('Reverting with update.', '') }, {}, null],
  ['subject request', { ...announcement, subject: 'Please restore the portal' }, {}, null],
  ['security subject', { ...announcement, subject: 'Security incident announcement' }, {}, null],
  ['embedded request', { ...announcement, cleanBody: announcement.cleanBody.replace('the portal,', 'the portal please fix it,') }, {}, null],
];
for (const extra of ['Please fix the portal.', 'IT must investigate this.', 'Can you restore service?', 'We need help.', 'The account is compromised.', 'Kindly reset access.', 'Investigate urgently.']) {
  cases.push([`additional action: ${extra}`, { ...announcement, cleanBody: `${announcement.cleanBody}\n${extra}` }, {}, null]);
}
async function main() {
  for (const [name, message, options, expected] of cases) {
    assert.equal(nonTicketReason(message, options), expected, name);
  }
  await ensureTeams(prisma);
  let sequence = 0;
  let notifications = 0;
  const options = {
    logger: { log() {}, warn() {}, error() {} },
    triageService: { async screenMessage() { return { action: 'ticket_candidate' }; } },
    mailer: Object.fromEntries(['notifyNewTicketToDl', 'notifyRequesterAck', 'notifyAssignment', 'notifyReplyReceived'].map(key => [key, async () => { notifications++; }])),
  };
  const intake = (message, extra = {}) => intakeEmailMessage({
    messageId: `intent-${++sequence}`, from: 'employee@example.com', ...message,
  }, { ...options, ...extra });
  for (const message of [announcement, quoted]) {
    const before = notifications;
    const count = await prisma.ticket.count();
    const result = await intake(message);
    assert.equal(result.status, 'skipped_non_ticket');
    assert.equal(await prisma.ticket.count(), count);
    assert.equal(notifications, before);
  }
  const original = await intake({ subject: 'Portal problem', body: 'Unable to load.', cleanBody: 'Unable to load.' });
  assert.equal(original.status, 'created');
  for (const message of [announcement, quoted]) {
    const result = await intake({ ...message, inReplyTo: [original.ticket.graphMessageId] });
    assert.equal(result.status, 'comment_added', 'thread resolution precedes suppression');
    assert.equal(result.ticket.id, original.ticket.id);
  }
  const fresh = await intake({ ...announcement, cleanBody: `${announcement.cleanBody}\nPlease restore service.` });
  assert.equal(fresh.status, 'created');
  for (const message of [announcement, quoted]) {
    const withFile = await intake(message, { hasAttachments: true });
    assert.equal(withFile.status, 'created', 'unread attachment preserves intake');
  }
  const network = await prisma.team.findUniqueOrThrow({ where: { key: 'network' } });
  await prisma.routingRule.create({ data: {
    name: 'Quoted keyword must not route', keywords: JSON.stringify(['password']),
    priority: 1, teamId: network.id,
  } });
  // Empty cleaned text remains authoritative even when raw history has a
  // password keyword. No "Re:" means this remains an eligible new request.
  const history = await intake({ subject: 'Station enquiry', body: '> password reset', cleanBody: '' });
  assert.equal(history.status, 'created');
  assert.equal(history.ticket.category, 'Inquiry / Help');
  assert.notEqual(history.ticket.teamId, network.id, 'quoted password does not choose network group');
  console.log(`Passed ${cases.length} intent policy cases and intake persistence/thread/notification checks`);
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => prisma.$disconnect());
