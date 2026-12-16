/* Focused email relevance triage tests. No network and no application DB. */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/triage_unit_test';

const assert = require('assert');
const policy = require('../src/services/emailTriagePolicy');
const triage = require('../src/services/emailTriageService');
const settingsService = require('../src/services/settingsService');

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL  ${name} :: ${err.message}`);
  }
}

const quiet = { log() {}, warn() {}, error() {} };
const baseMessage = {
  messageId: 'triage-test-1',
  internetMessageId: 'triage-test-1@example',
  requesterEmail: 'hr-announcements@example.com',
  subject: 'Annual HR policy update',
  body: 'The annual policy update is attached for information. No action is required.',
  cleanBody: 'The annual policy update is attached for information. No action is required.',
};

const autoSettings = {
  mode: 'auto_skip',
  threshold: 95,
  requireApprovedSender: true,
  approvedSenders: ['hr-announcements@example.com'],
  skipReasonCodes: [...policy.SAFE_SKIP_REASON_CODES],
};

function providerResponse(value, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({ choices: [{ message: { content: JSON.stringify(value) } }] }),
  };
}

function fakeClient() {
  const rows = [];
  return {
    rows,
    emailTriageDecision: {
      async findUnique({ where }) {
        return rows.find((row) => row.messageKey === where.messageKey) || null;
      },
      async create({ data }) {
        const row = { ...data, id: rows.length + 1, createdAt: new Date() };
        rows.push(row);
        return row;
      },
    },
  };
}

async function main() {
  triage._resetCircuit();
  await check('signature-only staff mail is screened while meaningful subject and attachments are preserved', async () => {
    const { isSignatureOnlyStaffMail } = require('../src/services/emailIntentPreview');
    const input = {
      cleanBody: '', subject: 'Account profile', requesterEmail: 'agent@example.com',
      body: 'Kind regards,\nAlex Example\nEmail: agent@example.com\nTel: +1 555 010 1234',
    };
    const client = { agent: { findFirst: async () => ({ id: 1 }) } };
    assert.strictEqual(await isSignatureOnlyStaffMail(input, { client }), true);
    assert.strictEqual(await isSignatureOnlyStaffMail({ ...input, subject: 'Please reset my password' }, { client }), false);
    assert.strictEqual(await isSignatureOnlyStaffMail(input, { client, hasAttachments: true }), false);
    assert.strictEqual(await isSignatureOnlyStaffMail({ ...input, cleanBody: null }, { client }), false);
    assert.strictEqual(await isSignatureOnlyStaffMail(input, { client: { agent: { findFirst: async () => null } } }), false);
  });
  await check('intent preview separates thread matching from action and preserves missing text', async () => {
    const { previewEmailIntent } = require('../src/services/emailIntentPreview');
    const message = { subject: 'Re: Email credential', inReplyTo: ['prior@example.com'] };
    const thread = { thread: { state: 'RESOLVED' }, fromRequester: true };
    assert.deepStrictEqual(await previewEmailIntent({ ...message, cleanBody: '' }, thread), { action: 'append', reason: 'no_new_text' });
    assert.strictEqual((await previewEmailIntent({ ...message, cleanBody: null }, thread)).action, 'review');
    assert.strictEqual((await previewEmailIntent({ ...message, cleanBody: 'Thank you!' }, thread)).action, 'append');
    assert.strictEqual((await previewEmailIntent({ ...message, cleanBody: 'Still locked.' }, thread)).action, 'reopen');
    const staff = { client: { agent: { findFirst: async () => ({ id: 1 }) } } };
    const completion = 'Dear Alex,\n\nYour request has been treated.';
    assert.strictEqual((await previewEmailIntent({ ...message, cleanBody: completion }, staff)).action, 'record_update');
    assert.strictEqual((await previewEmailIntent({ ...message, cleanBody: completion + '\nPlease create the accounts.' }, staff)).action, 'create');
    assert.strictEqual((await previewEmailIntent({ ...message, cleanBody: completion }, { ...staff, hasAttachments: true })).action, 'review');
  });
  await check('announcement replay distinguishes welcoming colleagues from provisioning', () => {
    const { compareAnnouncementPolicy } = require('../src/services/announcementTriagePreview');
    const input = {
      disposition: 'skip', confidence: 0.99, reasonCode: 'informational_announcement',
      subject: 'New Employees Introduction', senderEmail: baseMessage.requesterEmail,
      approvedSenders: autoSettings.approvedSenders,
      body: 'Please join us in welcoming the new colleagues. Please offer them your support as they settle in.',
    };
    const { current, candidate } = compareAnnouncementPolicy(input);
    assert.strictEqual(current.policyCode, 'action_signal');
    assert.strictEqual(candidate.policyCode, 'safe_skip');
    for (const request of ['Please create their accounts.', 'They need access to payroll.', 'Their laptops are not working.']) {
      assert.strictEqual(compareAnnouncementPolicy({ ...input, body: `${input.body} ${request}` }).candidate.allowed, false);
    }
    for (const extra of [{ hasAttachments: true }, { approvedSenders: [] }, { subject: 'New employee induction plan' }]) {
      assert.strictEqual(compareAnnouncementPolicy({ ...input, ...extra }).candidate.allowed, false);
    }
  });
  await check('safe informational message may be skipped', () => {
    const result = policy.canAutoSkip({
      disposition: 'skip',
      confidence: 0.99,
      reasonCode: 'informational_announcement',
      senderEmail: baseMessage.requesterEmail,
      subject: baseMessage.subject,
      body: baseMessage.body,
      approvedSenders: autoSettings.approvedSenders,
      requireApprovedSender: true,
      allowedReasonCodes: autoSettings.skipReasonCodes,
      threshold: 95,
    });
    assert.deepStrictEqual(result, { allowed: true, policyCode: 'safe_skip' });
  });

  await check('explicit request always vetoes a skip', () => {
    const result = policy.canAutoSkip({
      disposition: 'skip',
      confidence: 0.99,
      reasonCode: 'informational_announcement',
      senderEmail: baseMessage.requesterEmail,
      subject: 'Policy update',
      body: 'Please send me the latest onboarding checklist.',
      approvedSenders: autoSettings.approvedSenders,
      requireApprovedSender: true,
      allowedReasonCodes: autoSettings.skipReasonCodes,
    });
    assert.strictEqual(result.allowed, false);
    assert.strictEqual(result.policyCode, 'action_signal');
  });

  await check('negated no-request wording does not veto a safe skip', () => {
    const result = policy.canAutoSkip({
      disposition: 'skip',
      confidence: 0.99,
      reasonCode: 'informational_announcement',
      senderEmail: baseMessage.requesterEmail,
      subject: 'Informational announcement',
      body: 'This is for information only; no request is made.',
      approvedSenders: autoSettings.approvedSenders,
      requireApprovedSender: true,
      allowedReasonCodes: autoSettings.skipReasonCodes,
    });
    assert.strictEqual(result.allowed, true);
  });

  await check('completed laptop reassignment can be skipped without losing outstanding requests', () => {
    const confirmation = 'Dear Alex,\n\nAs per your request, I would like to inform you that the laptop previously assigned to Taylor has now been reassigned to Jordan.\n\nJordan, kindly confirm that the laptop has been reassigned for your use.';
    const input = {
      disposition: 'skip',
      confidence: 0.99,
      reasonCode: 'informational_announcement',
      senderEmail: baseMessage.requesterEmail,
      subject: 'Laptop reassignment',
      body: confirmation,
      approvedSenders: autoSettings.approvedSenders,
    };
    assert.deepStrictEqual(policy.canAutoSkip(input), { allowed: true, policyCode: 'safe_skip' });
    for (const body of [
      `${confirmation}\nKindly provide a replacement charger.`,
      `${confirmation}\nThe device is not working.`,
      'As per your request, the laptop still needs to be reassigned.',
      'As per your request, kindly confirm whether the laptop has now been reassigned.',
    ]) {
      assert.strictEqual(policy.canAutoSkip({ ...input, body }).policyCode, 'action_signal');
    }
    assert.strictEqual(policy.canAutoSkip({ ...input, hasAttachments: true }).policyCode, 'attachment_present');
    assert.strictEqual(policy.canAutoSkip({ ...input, approvedSenders: [] }).policyCode, 'sender_not_allowlisted');
    assert.strictEqual(policy.canAutoSkip({ ...input, confidence: 0.9 }).policyCode, 'below_threshold');
  });

  await check('any attachment vetoes auto-skip', () => {
    const result = policy.canAutoSkip({
      disposition: 'skip',
      confidence: 0.99,
      reasonCode: 'informational_announcement',
      senderEmail: baseMessage.requesterEmail,
      subject: 'Informational notice',
      body: 'No request is made.',
      approvedSenders: autoSettings.approvedSenders,
      requireApprovedSender: true,
      allowedReasonCodes: autoSettings.skipReasonCodes,
      hasAttachments: true,
    });
    assert.strictEqual(result.policyCode, 'attachment_present');
  });

  await check('unapproved sender cannot be auto-skipped', () => {
    const result = policy.canAutoSkip({
      disposition: 'skip',
      confidence: 0.99,
      reasonCode: 'newsletter',
      senderEmail: 'unknown@example.com',
      subject: 'Newsletter',
      body: 'Informational newsletter with no request.',
      approvedSenders: autoSettings.approvedSenders,
      requireApprovedSender: true,
      allowedReasonCodes: autoSettings.skipReasonCodes,
    });
    assert.strictEqual(result.policyCode, 'sender_not_allowlisted');
  });

  await check('response schema rejects malformed output', () => {
    const result = policy.validateTriageResponse({
      disposition: 'skip',
      confidence: 'high',
      reasonCode: '',
      reason: '',
      evidence: 'not-an-array',
    });
    assert.strictEqual(result.ok, false);
    assert.ok(result.problems.length >= 3);
  });

  await check('settings validate conservative triage controls', () => {
    assert.deepStrictEqual(settingsService.parseValue('intakeRelevanceMode', 'auto_skip'), {
      ok: true,
      value: 'auto_skip',
    });
    assert.strictEqual(settingsService.parseValue('intakeRelevanceMode', 'unsafe').ok, false);
    assert.strictEqual(settingsService.parseValue('intakeRelevanceSkipThreshold', 94).ok, false);
    assert.strictEqual(settingsService.parseValue('intakeRelevanceSkipReasonCodes', 'made_up_code').ok, false);
    assert.strictEqual(settingsService.parseValue('intakeRelevanceApprovedSenders', 'bad entry').ok, false);
  });

  await check('disabled mode makes no provider call', async () => {
    const client = fakeClient();
    let called = false;
    const result = await triage.screenMessage(baseMessage, {
      client,
      settings: { ...autoSettings, mode: 'disabled' },
      config: { ...triage.getRuntimeConfig(), apiKey: 'test-key' },
      fetchImpl: async () => {
        called = true;
        throw new Error('must not call');
      },
      logger: quiet,
    });
    assert.strictEqual(called, false);
    assert.strictEqual(result.action, 'ticket_candidate');
    assert.strictEqual(client.rows.length, 0);
  });

  await check('high-confidence approved skip is persisted without body', async () => {
    const client = fakeClient();
    let requestOptions;
    const result = await triage.screenMessage(baseMessage, {
      client,
      settings: autoSettings,
      config: {
        ...triage.getRuntimeConfig(),
        apiKey: 'test-key',
        model: 'test-model',
        timeoutMs: 1000,
      },
      fetchImpl: async (_url, options) => {
        requestOptions = options;
        return providerResponse({
          disposition: 'skip',
          confidence: 0.98,
          reasonCode: 'informational_announcement',
          reason: 'Informational policy update with no request.',
          evidence: ['No action is required'],
        });
      },
      logger: quiet,
      channel: 'imap',
    });
    assert.strictEqual(result.action, 'skipped_non_ticket');
    assert.strictEqual(client.rows.length, 1);
    assert.strictEqual(client.rows[0].action, 'skipped_non_ticket');
    assert.strictEqual(client.rows[0].channel, 'imap');
    assert.ok(requestOptions.headers.authorization === 'Bearer test-key');
    assert.ok(!JSON.stringify(client.rows[0]).includes(baseMessage.body));
    assert.ok(!JSON.stringify(client.rows[0]).includes(baseMessage.subject));
  });

  await check('transient provider failures retry once', async () => {
    triage._resetCircuit();
    const client = fakeClient();
    let calls = 0;
    const result = await triage.screenMessage({ ...baseMessage, messageId: 'triage-retry', internetMessageId: 'triage-retry@example' }, {
      client,
      settings: autoSettings,
      config: { ...triage.getRuntimeConfig(), apiKey: 'test-key' },
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) return { ok: false, status: 503, json: async () => ({}) };
        return providerResponse({
          disposition: 'skip', confidence: 0.99, reasonCode: 'newsletter', reason: 'No action.', evidence: [],
        });
      },
      logger: quiet,
    });
    assert.strictEqual(calls, 2);
    assert.strictEqual(result.action, 'skipped_non_ticket');
  });

  await check('provider failure fails open and records a sanitized code', async () => {
    const client = fakeClient();
    const result = await triage.screenMessage({ ...baseMessage, messageId: 'triage-error', internetMessageId: 'triage-error@example' }, {
      client,
      settings: autoSettings,
      config: { ...triage.getRuntimeConfig(), apiKey: 'test-key' },
      fetchImpl: async () => { throw new Error('secret provider response'); },
      logger: quiet,
    });
    assert.strictEqual(result.action, 'ticket_candidate');
    assert.strictEqual(result.errorCode, 'network_error');
    assert.strictEqual(client.rows[0].errorCode, 'network_error');
    assert.ok(!JSON.stringify(client.rows[0]).includes('secret provider response'));
  });

  await check('decision-log failure cannot suppress a ticket', async () => {
    const client = fakeClient();
    client.emailTriageDecision.create = async () => { throw new Error('database unavailable'); };
    const result = await triage.screenMessage({ ...baseMessage, messageId: 'triage-log-failure', internetMessageId: 'triage-log-failure@example' }, {
      client,
      settings: autoSettings,
      config: { ...triage.getRuntimeConfig(), apiKey: 'test-key' },
      fetchImpl: async () => providerResponse({
        disposition: 'skip', confidence: 0.99, reasonCode: 'newsletter', reason: 'No action.', evidence: [],
      }),
      logger: quiet,
    });
    assert.strictEqual(result.action, 'ticket_candidate');
    assert.strictEqual(result.policyCode, 'decision_log_failed');
  });

  await check('shadow mode never honors a prior auto-skip decision', async () => {
    triage._resetCircuit();
    const client = fakeClient();
    client.rows.push({
      messageKey: baseMessage.internetMessageId,
      provider: 'groq', model: 'test-model', promptVersion: 'v1',
      disposition: 'skip', action: 'skipped_non_ticket', confidence: 0.99,
      reasonCode: 'newsletter', policyCode: 'safe_skip', latencyMs: 10,
    });
    const result = await triage.screenMessage(baseMessage, {
      client,
      settings: { ...autoSettings, mode: 'shadow' },
      config: { ...triage.getRuntimeConfig(), apiKey: 'test-key' },
      fetchImpl: async () => { throw new Error('must not call'); },
      logger: quiet,
    });
    assert.strictEqual(result.action, 'ticket_candidate');
    assert.strictEqual(result.errorCode, 'shadow_mode');
  });

  await check('an existing decision prevents a second provider call', async () => {
    const client = fakeClient();
    client.rows.push({
      messageKey: baseMessage.internetMessageId,
      provider: 'groq', model: 'test-model', promptVersion: 'v1',
      disposition: 'skip', action: 'skipped_non_ticket', confidence: 0.99,
      reasonCode: 'newsletter', policyCode: 'safe_skip', latencyMs: 10,
    });
    let called = false;
    const result = await triage.screenMessage(baseMessage, {
      client,
      settings: autoSettings,
      config: { ...triage.getRuntimeConfig(), apiKey: 'test-key' },
      fetchImpl: async () => { called = true; throw new Error('must not call'); },
      logger: quiet,
    });
    assert.strictEqual(called, false);
    assert.strictEqual(result.action, 'skipped_non_ticket');
  });

  await check('environment kill switch blocks provider checks too', async () => {
    let called = false;
    const result = await triage.testProvider({
      config: { ...triage.getRuntimeConfig(), apiKey: 'test-key', hardKillSwitch: true },
      fetchImpl: async () => { called = true; throw new Error('must not call'); },
    });
    assert.strictEqual(called, false);
    assert.strictEqual(result.errorCode, 'hard_kill_switch');
  });

  await check('synthetic provider test never needs real email data', async () => {
    const result = await triage.testProvider({
      config: { ...triage.getRuntimeConfig(), apiKey: 'test-key', timeoutMs: 1000 },
      fetchImpl: async (_url, options) => {
        assert.ok(!JSON.stringify(options.body).includes(baseMessage.body));
        return providerResponse({
          disposition: 'skip', confidence: 0.99, reasonCode: 'no_action_required', reason: 'Synthetic check.', evidence: [],
        });
      },
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.disposition, 'skip');
  });

  if (failures) {
    console.error(`\n${failures} email triage test(s) failed`);
    process.exit(1);
  }
  console.log('\nAll email triage tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
