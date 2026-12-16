// An explicit staff-sender rule, independent of the AI vote. Existing-ticket
// replies have already threaded before this policy runs. Manual portal/dev
// creation is a separate, deliberate action, not inbound staff email.
const screening = require('./intakeScreening');
const addressed = require('./addressedRecipient');
const settingsService = require('./settingsService');
const CHANNELS = new Set(['power_automate', 'imap', 'graph']);

function isClearRequest(message) {
  if (typeof message.cleanBody !== 'string') return false;
  // Old reply subjects, signatures and quoted history cannot provide the ask.
  const subject = /^\s*(?:re|fw|fwd)\s*:/i.test(message.subject) ? '' : message.subject || '';
  const text = `${subject}\n${message.cleanBody}`;
  const directed = /(?:^|[.!?\n,])\s*(?:please|kindly|(?:can|could|would) you(?: please)?)\s+(?:help|assist|fix|repair|reset|unlock|restore|investigate|check|create|grant|enable|disable|configure|install|remove|replace|set up|add)\b/i;
  const provision = /(?:^|[.!?\n,])\s*(?:please|kindly|(?:can|could|would) you(?: please)?)\s+(?:provide|supply|provision)\s+(?:(?:me|us)\s+with\s+)?(?:(?:a|an|the|my|our|new|replacement)\s+)*(?:laptop|computer|keyboard|mouse|printer|monitor|account|access|email|internet|connection|support|assistance)\b/i;
  const directProblem = /(?:^|[.!?\n,])\s*(?:(?:i|we)\s+(?:need (?:help|assistance)|cannot (?:access|connect|log|sign|print|open|use)|can['’]t (?:access|connect|log|sign|print|open|use))\b|my\s+[^.!?\n]{1,50}\s+(?:is (?:broken|not working)|won['’]t (?:start|connect|open|turn on))\b)/i;
  return directed.test(text) || provision.test(text) || directProblem.test(text);
}

function evaluate(message, { agents, settings = {} }) {
  const sender = String(message.requesterEmail || '').trim().toLowerCase();
  const staff = agents.filter(a => ['agent', 'admin'].includes(a.role));
  if (!staff.some(a => String(a.email).toLowerCase() === sender)) return null;
  if (!isClearRequest(message)) return { action: 'review_required', reasonCode: 'staff_not_clear_request', policyCode: 'staff_not_clear_request' };
  let mailboxes = screening.parseAddressEntries(settings.intakeMailboxAddresses);
  if (!mailboxes.length) mailboxes = screening.defaultMailboxAddresses();
  const to = screening.addressList(message.recipients?.to);
  const copied = [...screening.addressList(message.recipients?.cc), ...screening.addressList(message.recipients?.bcc)];
  const helpdeskOnTo = mailboxes.some(email => to.includes(email));
  const helpdeskCopied = mailboxes.some(email => copied.includes(email));
  const colleagues = staff.filter(a => a.isActive !== false && String(a.email).toLowerCase() !== sender
    && !mailboxes.includes(String(a.email).toLowerCase()));
  const colleagueOnTo = colleagues.some(a => to.includes(String(a.email).toLowerCase()));
  const named = addressed.resolveAddressedAgent(message.cleanBody, colleagues, { aliases: settings.intakeAddressedAliases || '' });
  const namedColleague = Boolean(named.agentId && colleagues.some(a => a.id === named.agentId));
  if (!(helpdeskOnTo || colleagueOnTo || (helpdeskCopied && namedColleague))) {
    return { action: 'review_required', reasonCode: 'staff_recipient_unclear', policyCode: 'staff_recipient_unclear' };
  }
  return { action: 'ticket_candidate', reasonCode: 'staff_explicit_request', policyCode: 'staff_explicit_request' };
}

async function assess(message, { client, channel } = {}) {
  if (!CHANNELS.has(channel) || screening.isRecallSubject(message.subject) || screening.screenHeaders(message)) return null;
  const results = await Promise.allSettled([
    client.agent.findMany({ select: { id: true, email: true, name: true, role: true, isActive: true } }),
    settingsService.getAll(client, 'intake'),
  ]);
  if (results[0].status !== 'fulfilled') return { action: 'review_required', reasonCode: 'staff_context_unavailable', policyCode: 'staff_context_unavailable' };
  return evaluate(message, { agents: results[0].value, settings: results[1].status === 'fulfilled' ? results[1].value : {} });
}
module.exports = { assess, evaluate, isClearRequest };
