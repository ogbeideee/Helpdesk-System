const { isPermittedSubject, hasActionSignal } = require('./emailTriagePolicy');
const { separateQuotedContent } = require('../email/emailParser');

async function isActiveStaff(message, client) {
  return Boolean(await client.agent.findFirst({
    where: { email: { equals: message.requesterEmail, mode: 'insensitive' }, isActive: true, role: { in: ['agent', 'admin'] } },
    select: { id: true },
  }));
}

async function isSignatureOnlyStaffMail(message, { hasAttachments, client }) {
  if (hasAttachments || message.cleanBody !== '' || isPermittedSubject(message.subject)
    || hasActionSignal(message.subject)) return false;
  const parsed = separateQuotedContent(message.body);
  return Boolean(parsed.signature && !parsed.quotedText && !parsed.cleanBody
    && await isActiveStaff(message, client));
}

const ACKNOWLEDGEMENT = /^(?:thanks(?: a lot| again| for (?:your )?help)?|thank you(?: very much| for (?:your )?help)?|(?:it )?(?:works|working) now|confirmed(?: working)?|(?:the )?issue is resolved)[.!\s]*$/i;
const COMPLETION_UPDATE = /^(?:your (?:request|issue|ticket) (?:has been|is now) (?:treated|completed|resolved|fixed)|(?:the )?(?:work|task|request) (?:has been|is now) (?:completed|resolved|done))[.!\s]*$/i;
const NEW_WORK = /\b(?:still (?:locked|broken|failing|down|unavailable|not working|unable to)|(?:cannot|can['’]t|unable to) (?:log in|sign in|access|connect)|(?:please|kindly)\s+(?:assist|check|create|fix|grant|investigate|provide|reset|restore|unlock))\b/i;

async function previewEmailIntent(message, { thread, fromRequester, hasAttachments, client } = {}) {
  if (thread && !['RESOLVED', 'CLOSED'].includes(thread.state)) return null;
  if (thread && !fromRequester) return { action: 'append', reason: 'non_requester' };
  if (!thread && !(message.inReplyTo?.length || message.references?.length || /^\s*re\s*:/i.test(message.subject))) return null;
  if (isPermittedSubject(message.subject) && !thread) return { action: 'create', reason: 'permitted_subject' };
  if (hasAttachments) return { action: 'review', reason: 'attachment' };
  if (typeof message.cleanBody !== 'string') return { action: 'review', reason: 'new_text_unavailable' };

  const text = message.cleanBody.trim().replace(/^(?:dear|hi|hello)\s+[^\n,]{1,80},\s*\n+/i, '').trim();
  if (NEW_WORK.test(text)) return { action: thread ? 'reopen' : 'create', reason: 'new_work' };
  if (thread && (!text || ACKNOWLEDGEMENT.test(text))) {
    return { action: 'append', reason: text ? 'acknowledgement' : 'no_new_text' };
  }
  if (!thread && COMPLETION_UPDATE.test(text)) {
    if (await isActiveStaff(message, client)) return { action: 'record_update', reason: 'staff_completion' };
  }
  return { action: 'review', reason: 'unclear_intent' };
}

module.exports = { previewEmailIntent, isSignatureOnlyStaffMail };
