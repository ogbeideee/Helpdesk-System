const { canAutoSkip } = require('./emailTriagePolicy');

const INTRODUCTION_SUBJECT = /^(?:(?:re|fwd?):\s*)*(?:new employees? introduction|introducing (?:our )?new (?:colleagues|employees|team members))\s*[.!]?$/i;
const WELCOME_INVITATION = /\bplease (?=(?:join (?:me|us) in welcoming|welcome)\b)/gi;
const WELCOME_SUPPORT = /\b(?:please )?(?:offer|extend|lend) (?:them )?your support (?:as they settle in|as they join the team)\b/gi;

// Offline comparison only. Preserve the existing decision and show whether
// recognizing a welcome invitation would change it under the same safeguards.
function compareAnnouncementPolicy(input) {
  const current = canAutoSkip(input);
  if (current.policyCode !== 'action_signal' || input.reasonCode !== 'informational_announcement'
    || !INTRODUCTION_SUBJECT.test(String(input.subject || '').trim())) {
    return { current, candidate: current };
  }
  const body = String(input.body || '').replace(WELCOME_INVITATION, '').replace(WELCOME_SUPPORT, '');
  return { current, candidate: canAutoSkip({ ...input, body }) };
}

module.exports = { compareAnnouncementPolicy };
