// New-ticket exclusions only. Call AFTER thread resolution, never on replies
// already belonging to a ticket. Unknown text and real files remain eligible.
const { separateQuotedContent } = require('../email/emailParser');
const { isPermittedSubject } = require('./intakeScreening');

function nonTicketReason(message, { hasAttachments = false } = {}) {
  if (hasAttachments || isPermittedSubject(message.subject)
    || typeof message.cleanBody !== 'string') return null;
  const text = message.cleanBody.trim();
  // Re: is insufficient by itself: require independently parsed quoted history
  // and no fresh prose. Forwards may deliberately submit somebody else's work.
  if (!text && /^\s*re\s*:/i.test(message.subject)
    && !/^\s*(?:re\s*:\s*)*(?:fw|fwd)\s*:/i.test(message.subject)) {
    const parsed = separateQuotedContent(message.body);
    if (parsed.quotedText && !parsed.cleanBody.trim()) return 'quoted_only_unmatched_reply';
  }

  // Positive broadcast evidence, with a closed sentence grammar. Do not treat
  // "unable" or "issue" alone as announcements: those are also incident reports.
  if (!/^dear\s+(?:all|colleagues|team)\s*[,!:]/i.test(text)) return null;
  // Also inspect within sentences: the notice's variable activity/system names
  // must not swallow an embedded request or security report.
  if (/\b(?:please|kindly|must|help|assist(?:ance)?|request(?:ed|ing)?|investigate|fix|restore|reset|urgent(?:ly)?|security|phish(?:ing)?|compromised|need(?:s)?)\b|\?/i.test(text)) return null;
  const prose = text.replace(/^dear\s+(?:all|colleagues|team)\s*[,!:]\s*/i, '');
  const sentences = prose.split(/[.!?]+(?:\s+|$)|\n+/).map(s => s.trim()).filter(Boolean);
  const notice = /^(?:i|we) wish to bring to your attention that [^.!?\n]{1,300}\b(?:have|has) been temporarily suspended due to (?:an? )?issue with (?:the )?[^.!?\n]{1,100}(?:, which is currently affecting our operations)?$/i;
  const waiting = /^we are unable to proceed with [^.!?\n]{1,120} until (?:the )?[^.!?\n]{1,100} issue is resolved$/i;
  const update = /^(?:reverting with (?:an? )?update|(?:i|we) will (?:revert|provide (?:an? )?update|keep you (?:updated|informed)))$/i;
  if (sentences.some(s => notice.test(s)) && sentences.some(s => update.test(s))
    && sentences.every(s => notice.test(s) || waiting.test(s) || update.test(s))) {
    // A new request in the subject must also defeat announcement suppression.
    if (/\b(?:please|kindly|help|assist|request|investigate|fix|restore|reset|urgent|security|phishing|compromised)\b|\?/i.test(message.subject)) return null;
    return 'operational_suspension_announcement';
  }
  return null;
}

module.exports = { nonTicketReason };
