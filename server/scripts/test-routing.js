/* Assignment groups, skills and configurable routing rules.

   Runs against a live ephemeral server. Every rule the tests rely on is
   created by the test itself, so the outcome never depends on the seeded
   defaults. No Graph, no email, no credentials.

   Usage: npm run test:routing  (from server/) */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.PORT = process.env.PORT || '4177';

// Isolated database: this suite never touches the application's dev.db.
// Must come before anything that loads the Prisma client.
const testdb = require('./lib/testdb').use('routing');

const { spawn } = require('child_process');
const path = require('path');
const bcrypt = require('bcryptjs');
const prisma = require('../src/lib/prisma');
const { ensureTeams } = require('../src/teams');
const routingService = require('../src/services/routingService');
const { DEFAULT_RULES } = require('../src/services/defaultRoutingRules');
const engine = require('../src/services/assignmentEngine');

const BASE = `http://localhost:${process.env.PORT}`;
const MARK = 'routing-test-';
const DOMAIN = 'routing.example';
const PASSWORD = 'RoutingPass!123';
const quiet = { log() {}, warn() {}, error() {} };

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures += 1;
    console.log(`FAIL  ${name}${extra ? ` :: ${extra}` : ''}`);
  }
}
function eq(name, actual, expected) {
  check(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

async function req(pathname, { method = 'GET', token, body } = {}) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

async function waitForServer(proc) {
  for (let i = 0; i < 60; i++) {
    if (proc.exitCode !== null) throw new Error('server exited early');
    try { if ((await fetch(`${BASE}/api/health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server did not become ready');
}

/* ---- fixtures ------------------------------------------------------- */

let parkedRuleIds = [];
/**
 * Deactivate the seeded default rules for the duration of the suite, so the
 * assertions depend only on rules this test creates.
 */
async function parkExistingRules() {
  const rows = await prisma.routingRule.findMany({
    where: { isActive: true, NOT: { name: { startsWith: MARK } } },
    select: { id: true },
  });
  parkedRuleIds = rows.map((r) => r.id);
  if (parkedRuleIds.length) {
    await prisma.routingRule.updateMany({ where: { id: { in: parkedRuleIds } }, data: { isActive: false } });
  }
}
async function unparkExistingRules() {
  if (parkedRuleIds.length) {
    await prisma.routingRule.updateMany({ where: { id: { in: parkedRuleIds } }, data: { isActive: true } });
  }
  parkedRuleIds = [];
}

let parkedIds = [];
/** Park every pre-existing agent so only this test's agents are eligible. */
async function parkEveryoneElse() {
  const rows = await prisma.agent.findMany({
    where: { isAvailable: true, NOT: { email: { endsWith: `@${DOMAIN}` } } },
    select: { id: true },
  });
  parkedIds = rows.map((r) => r.id);
  if (parkedIds.length) {
    await prisma.agent.updateMany({ where: { id: { in: parkedIds } }, data: { isAvailable: false } });
  }
}
async function unparkEveryoneElse() {
  if (parkedIds.length) {
    await prisma.agent.updateMany({ where: { id: { in: parkedIds } }, data: { isAvailable: true } });
  }
  parkedIds = [];
}

async function cleanup() {
  await prisma.routingRule.deleteMany({ where: { name: { startsWith: MARK } } });
  await prisma.routingRuleAuditLog.deleteMany({ where: { ruleName: { startsWith: MARK } } });
  const tickets = await prisma.ticket.findMany({
    where: { OR: [{ graphMessageId: { startsWith: MARK } }, { requesterEmail: { endsWith: `@${DOMAIN}` } }] },
    select: { id: true },
  });
  for (const t of tickets) {
    await prisma.comment.deleteMany({ where: { ticketId: t.id } });
    await prisma.ticketAuditLog.deleteMany({ where: { ticketId: t.id } });
    await prisma.ticket.delete({ where: { id: t.id } }).catch(() => {});
  }
  const users = await prisma.agent.findMany({ where: { email: { endsWith: `@${DOMAIN}` } }, select: { id: true } });
  if (users.length) {
    const ids = users.map((u) => u.id);
    await prisma.ticket.updateMany({ where: { assignedAgentId: { in: ids } }, data: { assignedAgentId: null } });
    await prisma.routingRule.updateMany({ where: { preferredAgentId: { in: ids } }, data: { preferredAgentId: null } });
    await prisma.userAuditLog.deleteMany({ where: { agentId: { in: ids } } });
    await prisma.agent.deleteMany({ where: { id: { in: ids } } });
  }
}

const hash = bcrypt.hashSync(PASSWORD, 10);
const mkAgent = (name, local, teamId, skillLevel, extra = {}) =>
  prisma.agent.create({
    data: {
      name, email: `${local}@${DOMAIN}`, teamId, skillLevel,
      role: 'agent', isActive: true, isAvailable: true, passwordHash: hash,
      lastAssignedAt: null, ...extra,
    },
  });

/** Route a ticket description and return the engine's decision. */
const route = (text, category, priority = 'moderate') =>
  engine.assign({ category, priority, text }, prisma, quiet);

async function main() {
  await ensureTeams(prisma);
  await cleanup();

  const teams = Object.fromEntries((await prisma.team.findMany()).map((t) => [t.key, t]));
  const network = teams.network;
  const hardware = teams.hardware;
  const general = teams.service_desk;

  /* ================================================================== */
  /* Keyword normalisation (deterministic, no LLM)                      */
  /* ================================================================== */
  {
    const hay = routingService.normalise('My Wi-Fi keeps DROPPING!!');
    const hayC = routingService.compact('My Wi-Fi keeps DROPPING!!');
    for (const variant of ['wifi', 'Wi-Fi', 'WIFI', 'wi fi', 'WI-FI']) {
      check(`keywords: "${variant}" matches "Wi-Fi" in text`, routingService.keywordMatches(variant, hay, hayC));
    }
    check('keywords: case is ignored', routingService.keywordMatches('DROPPING', hay, hayC));
    check('keywords: punctuation is ignored', routingService.keywordMatches('dropping', hay, hayC));

    const h2 = routingService.normalise('please advance the request');
    const h2c = routingService.compact('please advance the request');
    check('keywords: no partial-word false positives ("van" vs "advance")',
      !routingService.keywordMatches('van', h2, h2c));

    // The separator-insensitive form must stay word-bounded too: it exists so
    // "wi fi" matches "wifi", not so a keyword can be a prefix of a longer word.
    const h4 = routingService.normalise('the display is physically damaged');
    const h4c = routingService.compact('the display is physically damaged');
    check('keywords: separator-insensitive matching is word-bounded ("physical" does not match "physically")',
      !routingService.keywordMatches('physical', h4, h4c));
    check('keywords: and the real separator case still matches ("wifi" matches "wi fi")',
      routingService.keywordMatches('wifi', routingService.normalise('the wi fi is down'), routingService.compact('the wi fi is down')));

    const h3 = routingService.normalise('the docking station is broken');
    const h3c = routingService.compact('the docking station is broken');
    check('keywords: multi-word phrase matches', routingService.keywordMatches('docking station', h3, h3c));

    eq('keywords: serialisation de-duplicates', routingService.serialiseKeywords(['wifi', 'WiFi', ' wifi ']), 'wifi');
    eq('keywords: parsing splits on commas and newlines',
      routingService.parseKeywords('a, b\nc; d').join('|'), 'a|b|c|d');

    eq('skills: JUNIOR is 1', routingService.skillValue('JUNIOR'), 1);
    eq('skills: MID is 2', routingService.skillValue('MID'), 2);
    eq('skills: SENIOR is 3', routingService.skillValue('SENIOR'), 3);
    eq('skills: name round-trips', routingService.skillName(3), 'SENIOR');

    const defaultFieldOps = DEFAULT_RULES.find((rule) => rule.name === 'Field Operations');
    const genericFieldOpsTerms = ['field', 'on-site', 'site', 'pos', 'outlet', 'premises', 'branch', 'installation', 'install', 'physical'];
    check('default field operations rule excludes generic words that misroute ordinary tickets',
      genericFieldOpsTerms.every((term) => !defaultFieldOps.keywords.includes(term)),
      defaultFieldOps.keywords.join(','));

    const defaultHardware = DEFAULT_RULES.find((rule) => rule.name === 'Hardware & Devices');
    check('default hardware rule recognises laptop screen failures',
      defaultHardware.keywords.includes('laptop') && defaultHardware.keywords.includes('screen'));

    // Software is first-line work: the category catch-all must not demand more
    // than JUNIOR, and the bar may only rise through a rule that names the
    // advanced wording explicitly — a blanket MID levelled every software
    // ticket, plain ones included, at L2.
    const defaultSoftware = DEFAULT_RULES.find((rule) => rule.name === 'Software & Applications');
    eq('default software catch-all requires JUNIOR', defaultSoftware.minimumSkillLevel, 'JUNIOR');
    const defaultAdvanced = DEFAULT_RULES.find((rule) => rule.name === 'Software (Advanced)');
    check('default advanced software rule exists and requires MID',
      Boolean(defaultAdvanced) && defaultAdvanced.minimumSkillLevel === 'MID');
    check('the advanced rule is Software-category and beats its own catch-all',
      defaultAdvanced.category === 'Software' && defaultAdvanced.priority < defaultSoftware.priority,
      `advanced priority ${defaultAdvanced.priority} vs catch-all ${defaultSoftware.priority}`);
    check('the advanced rule keys on complexity, never on plain software words',
      ['error code', 'crash', 'corrupt'].every((k) => defaultAdvanced.keywords.includes(k))
        && ['install', 'update', 'access', 'licence', 'license'].every((k) => !defaultAdvanced.keywords.includes(k)),
      defaultAdvanced.keywords.join(','));
  }

  /* ================================================================== */
  /* Rules, agents and routing behaviour                                */
  /* ================================================================== */
  await parkEveryoneElse();
  await parkExistingRules();

  // Network team: a senior, a mid and a junior.
  const netSenior = await mkAgent('Net Senior', 'net.senior', network.id, 3);
  const netMid = await mkAgent('Net Mid', 'net.mid', network.id, 2);
  const netJunior = await mkAgent('Net Junior', 'net.junior', network.id, 1);
  // General IT Support.
  const genAgent = await mkAgent('General Tech', 'general.tech', general.id, 2);
  // Hardware, used for the cross-team fallback.
  const hwAgent = await mkAgent('Hardware Tech', 'hardware.tech', hardware.id, 3);

  const mkRule = (data) =>
    prisma.routingRule.create({
      data: {
        name: `${MARK}${data.name}`,
        keywords: routingService.serialiseKeywords(data.keywords || []),
        category: data.category ?? null,
        teamId: data.teamId,
        preferredAgentId: data.preferredAgentId ?? null,
        minimumSkillLevel: data.minimumSkillLevel ?? null,
        priority: data.priority,
        isActive: data.isActive !== false,
      },
    });

  /* ---- Network Issues -> Network Team ------------------------------ */
  const networkRule = await mkRule({
    name: 'Network Issues',
    priority: 10,
    keywords: ['wifi', 'wi-fi', 'internet', 'network', 'lan', 'vpn', 'router', 'connection'],
    teamId: network.id,
    minimumSkillLevel: 2, // MID
  });

  {
    for (const text of [
      'Cannot connect to WiFi',
      'Wi-Fi keeps dropping',
      'WIFI is down!!!',
      'The VPN will not connect',
      'Our LAN is unreachable',
    ]) {
      const d = await route(text, 'Hardware');
      check(`network: "${text}" -> Network Team`, d.groupName === network.name, `${d.ruleName} -> ${d.groupName}`);
    }
    const d = await route('Cannot connect to WiFi', 'Hardware');
    eq('network: matched rule reported', d.ruleName, `${MARK}Network Issues`);
    check('network: matched keywords reported', d.matchedKeywords.length > 0, JSON.stringify(d.matchedKeywords));
    eq('network: rule minimum skill applied (MID)', d.minSkillLevel, 2);
    check('network: a MID or SENIOR agent was chosen', d.agent && d.agent.skillLevel >= 2, d.agent && d.agent.name);
  }

  /* ---- preferred agent --------------------------------------------- */
  {
    await prisma.routingRule.update({ where: { id: networkRule.id }, data: { preferredAgentId: netSenior.id } });

    const d = await route('WiFi outage on floor 2', 'Hardware');
    eq('preferred: named agent is selected', d.agent && d.agent.id, netSenior.id);
    eq('preferred: flagged in the decision', d.preferredAgentUsed, true);

    // Unavailable preferred agent -> fall back inside the group.
    await prisma.agent.update({ where: { id: netSenior.id }, data: { isAvailable: false } });
    const d2 = await route('WiFi outage on floor 3', 'Hardware');
    check('preferred: unavailable preferred agent falls back to the group',
      d2.agent && d2.agent.id !== netSenior.id, d2.agent && d2.agent.name);
    eq('preferred: fallback is still inside the group', d2.agent.teamId, network.id);
    eq('preferred: flag reflects the fallback', d2.preferredAgentUsed, false);
    await prisma.agent.update({ where: { id: netSenior.id }, data: { isAvailable: true } });

    // Insufficient skill -> fall back.
    await prisma.routingRule.update({ where: { id: networkRule.id }, data: { preferredAgentId: netJunior.id } });
    const d3 = await route('WiFi outage on floor 4', 'Hardware');
    check('preferred: under-skilled preferred agent falls back',
      d3.agent && d3.agent.id !== netJunior.id, d3.agent && d3.agent.name);
    check('preferred: replacement meets the minimum skill', d3.agent.skillLevel >= 2);

    // Deactivated account -> fall back.
    await prisma.routingRule.update({ where: { id: networkRule.id }, data: { preferredAgentId: netSenior.id } });
    await prisma.agent.update({ where: { id: netSenior.id }, data: { isActive: false } });
    const d4 = await route('WiFi outage on floor 5', 'Hardware');
    check('preferred: deactivated preferred agent falls back', d4.agent && d4.agent.id !== netSenior.id);
    await prisma.agent.update({ where: { id: netSenior.id }, data: { isActive: true } });
    await prisma.routingRule.update({ where: { id: networkRule.id }, data: { preferredAgentId: null } });
  }

  /* ---- round-robin across unequal workloads ---------------------------- */
  {
    const { nextTicketNumber } = require('../src/ticketNumbers');
    const giveTickets = async (agentId, count) => {
      for (let i = 0; i < count; i++) {
        await prisma.ticket.create({
          data: {
            ticketNumber: await nextTicketNumber(prisma),
            shortDescription: `${MARK}load-${agentId}-${i}`,
            body: 'load', category: 'Hardware', priority: 'moderate', state: 'NEW', source: 'portal',
            requesterEmail: `load@${DOMAIN}`, graphMessageId: `${MARK}load-${agentId}-${i}`,
            teamId: network.id, assignedAgentId: agentId,
          },
        });
      }
    };

    await giveTickets(netSenior.id, 3);
    const long = new Date('2020-01-01T00:00:00Z');
    const recent = new Date();
    await prisma.agent.update({ where: { id: netMid.id }, data: { lastAssignedAt: recent } });
    await prisma.agent.update({ where: { id: netSenior.id }, data: { lastAssignedAt: long } });
    const rr = await route('Network switch failure', 'Hardware');
    eq('round-robin: least recently assigned wins with more open tickets', rr.agent && rr.agent.id, netSenior.id);

    // And the winner is stamped, so the next assignment goes the other way.
    const rr2 = await route('Another network switch failure', 'Hardware');
    eq('round-robin: rotates on the next ticket', rr2.agent && rr2.agent.id, netMid.id);

    const restricted = await engine.assign({
      category: 'Hardware', priority: 'moderate', forceTeamId: network.id,
      restrictedAgentIds: [netSenior.id],
    }, prisma, quiet);
    eq('restricted rotation only picks a listed agent', restricted.agent?.id, netSenior.id);
    const explicit = await engine.assign({
      category: 'Hardware', priority: 'moderate', forceTeamId: network.id,
      restrictedAgentIds: [netSenior.id], addressed: { agentId: netMid.id },
    }, prisma, quiet);
    eq('explicit addressee can take precedence over the rotation', explicit.agent?.id, netMid.id);
  }

  /* ---- no matching rule -> General IT Support ----------------------- */
  {
    const d = await route('Where do I find the staff handbook?', 'Inquiry / Help');
    eq('no rule: falls back to the default group', d.groupName, general.name);
    check('no rule: the default group is the configured one', general.isDefault === true);
    eq('no rule: no rule reported', d.ruleName, null);
    eq('no rule: assigned inside the default group', d.agent && d.agent.teamId, general.id);
  }

  /* ---- General IT Support unavailable -> global fallback ------------ */
  {
    await prisma.agent.update({ where: { id: genAgent.id }, data: { isAvailable: false } });

    const d = await route('Where do I find the travel policy?', 'Inquiry / Help');
    eq('global fallback: assignment group is STILL General IT Support', d.groupName, general.name);
    eq('global fallback: group id unchanged', d.teamId, general.id);
    check('global fallback: an agent from another team took it', d.agent && d.agent.teamId !== general.id, d.agent && d.agent.name);
    eq('global fallback: flagged as cross-team', d.crossTeam, true);
    check('global fallback: reason explains it', /across teams/.test(d.reason), d.reason);

    await prisma.agent.update({ where: { id: genAgent.id }, data: { isAvailable: true } });
  }

  /* ---- nobody anywhere -> awaiting assignment, group kept ----------- */
  {
    const mine = await prisma.agent.findMany({ where: { email: { endsWith: `@${DOMAIN}` } }, select: { id: true } });
    await prisma.agent.updateMany({ where: { id: { in: mine.map((m) => m.id) } }, data: { isAvailable: false } });

    const d = await route('Nobody is around to help', 'Inquiry / Help');
    eq('no agent at all: awaiting assignment', d.awaitingAssignment, true);
    eq('no agent at all: no agent chosen', d.agent, null);
    eq('no agent at all: group still recorded', d.groupName, general.name);

    await prisma.agent.updateMany({ where: { id: { in: mine.map((m) => m.id) } }, data: { isAvailable: true } });
  }

  /* ---- precedence: specific beats generic --------------------------- */
  {
    const generic = await mkRule({
      name: 'Generic Hardware', priority: 70, category: 'Hardware', keywords: [], teamId: hardware.id,
    });
    const d = await route('Cannot connect to WiFi on my laptop', 'Hardware');
    eq('precedence: lower priority number wins', d.groupName, network.name);
    eq('precedence: the specific rule is the one reported', d.ruleName, `${MARK}Network Issues`);

    // Flip the priorities. Under the precedence contract a bare catch-all
    // still loses: the Network rule matched "wifi" in the SUBJECT, and subject
    // evidence is evaluated before raw priority.
    await prisma.routingRule.update({ where: { id: generic.id }, data: { priority: 5 } });
    const d2 = await route('Cannot connect to WiFi on my laptop', 'Hardware');
    eq('precedence: subject keyword evidence beats a bare catch-all whatever the priority',
      d2.groupName, network.name);

    // Give the catch-all its own subject evidence: now priority decides again.
    await prisma.routingRule.update({
      where: { id: generic.id },
      data: { keywords: routingService.serialiseKeywords(['wifi']) },
    });
    const d2b = await route('Cannot connect to WiFi on my laptop', 'Hardware');
    eq('precedence: with equal evidence, priority decides', d2b.groupName, hardware.name);
    eq('precedence: and the lower-priority rule is the one reported', d2b.ruleName, `${MARK}Generic Hardware`);
    await prisma.routingRule.update({
      where: { id: generic.id },
      data: { priority: 70, keywords: '' },
    });

    // A subject match beats a body-only match at equal priority.
    const subjRule = await mkRule({
      name: 'Subject Alpha', priority: 40, category: null, keywords: ['alpha'], teamId: network.id,
    });
    const bodyRule = await mkRule({
      name: 'Body Beta', priority: 40, category: null, keywords: ['beta'], teamId: hardware.id,
    });
    const dSubj = await route('alpha outage please help\nwe also noticed beta behaviour in passing', 'Inquiry / Help');
    eq('precedence: a subject match beats a body-only match at equal priority',
      dSubj.ruleName, `${MARK}Subject Alpha`);
    check('precedence: the body-only keyword is still recorded as a matched alternative',
      dSubj.matchedKeywords.includes('alpha') && !dSubj.matchedKeywords.includes('beta'),
      JSON.stringify(dSubj.matchedKeywords));
    await prisma.routingRule.deleteMany({ where: { id: { in: [subjRule.id, bodyRule.id] } } });

    // At equal priority, a category-specific rule beats a category-agnostic one.
    const anyCat = await mkRule({
      name: 'Any Category Catch', priority: 40, category: null, keywords: ['gadget'], teamId: general.id,
    });
    const catSpecific = await mkRule({
      name: 'Hardware Gadget', priority: 40, category: 'Hardware', keywords: ['gadget'], teamId: hardware.id,
    });
    const d3 = await route('My gadget is broken', 'Hardware');
    eq('precedence: category-specific beats category-agnostic at equal priority', d3.ruleName, `${MARK}Hardware Gadget`);

    // At equal priority and specificity, more matched keywords wins.
    await prisma.routingRule.update({ where: { id: anyCat.id }, data: { category: 'Hardware', keywords: routingService.serialiseKeywords(['gadget', 'broken']) } });
    const d4 = await route('My gadget is broken', 'Hardware');
    eq('precedence: more matched keywords wins', d4.ruleName, `${MARK}Any Category Catch`);

    await prisma.routingRule.deleteMany({ where: { id: { in: [generic.id, anyCat.id, catSpecific.id] } } });
  }

  /* ---- inactive rules and groups are ignored ------------------------ */
  {
    await prisma.routingRule.update({ where: { id: networkRule.id }, data: { isActive: false } });
    const d = await route('Cannot connect to WiFi', 'Hardware');
    check('inactive rule: is not applied', d.ruleName !== `${MARK}Network Issues`, String(d.ruleName));
    await prisma.routingRule.update({ where: { id: networkRule.id }, data: { isActive: true } });

    await prisma.team.update({ where: { id: network.id }, data: { isActive: false } });
    const d2 = await route('Cannot connect to WiFi', 'Hardware');
    check('inactive group: its rules are skipped', d2.groupName !== network.name, String(d2.groupName));
    await prisma.team.update({ where: { id: network.id }, data: { isActive: true } });
  }

  /* ================================================================== */
  /* HTTP: admin rule management + originating group                    */
  /* ================================================================== */
  const admin = await mkAgent('Routing Admin', 'routing.admin', null, 3, { role: 'admin' });
  const plainAgent = await prisma.agent.findUnique({ where: { id: netMid.id } });

  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, INITIAL_ADMIN_EMAIL: '' }, stdio: 'ignore',
  });

  try {
    await waitForServer(server);
    const login = async (email) =>
      (await req('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } })).data.token;
    const adminT = await login(admin.email);
    const agentT = await login(plainAgent.email);
    check('setup: admin and agent signed in', Boolean(adminT && agentT));

    /* ---- authorization --------------------------------------------- */
    eq('authz: agent cannot list routing rules', (await req('/api/routing/rules', { token: agentT })).status, 403);
    eq('authz: unauthenticated cannot list routing rules', (await req('/api/routing/rules')).status, 401);
    eq('authz: admin can list routing rules', (await req('/api/routing/rules', { token: adminT })).status, 200);
    eq('authz: agent cannot create a rule',
      (await req('/api/routing/rules', { method: 'POST', token: agentT, body: { name: 'x', assignmentGroupId: network.id } })).status, 403);

    /* ---- CRUD ------------------------------------------------------- */
    const created = await req('/api/routing/rules', {
      method: 'POST', token: adminT,
      body: {
        name: `${MARK}HTTP Rule`,
        keywords: ['projector', 'hdmi'],
        category: 'Hardware',
        assignmentGroupId: hardware.id,
        minimumSkillLevel: 'SENIOR',
        priority: 15,
      },
    });
    eq('rules: admin can create a rule', created.status, 201);
    eq('rules: keywords stored as a list', created.data.keywords.join(','), 'projector,hdmi');
    eq('rules: minimum skill stored by name', created.data.minimumSkillName, 'SENIOR');
    eq('rules: assignment group linked', created.data.assignmentGroup.id, hardware.id);
    const ruleId = created.data.id;

    const badCategory = await req('/api/routing/rules', {
      method: 'POST', token: adminT,
      body: { name: 'bad', category: 'Nonsense', assignmentGroupId: hardware.id },
    });
    eq('rules: unknown category rejected', badCategory.status, 400);
    const badGroup = await req('/api/routing/rules', {
      method: 'POST', token: adminT, body: { name: 'bad', assignmentGroupId: 999999 },
    });
    eq('rules: unknown assignment group rejected', badGroup.status, 400);
    const badSkill = await req('/api/routing/rules', {
      method: 'POST', token: adminT,
      body: { name: 'bad', assignmentGroupId: hardware.id, minimumSkillLevel: 'WIZARD' },
    });
    eq('rules: unknown skill level rejected', badSkill.status, 400);

    const edited = await req(`/api/routing/rules/${ruleId}`, {
      method: 'PATCH', token: adminT, body: { priority: 12, keywords: ['projector', 'hdmi', 'display port'] },
    });
    eq('rules: admin can edit a rule', edited.status, 200);
    eq('rules: priority updated', edited.data.priority, 12);
    eq('rules: keywords updated', edited.data.keywords.length, 3);

    const deactivated = await req(`/api/routing/rules/${ruleId}`, {
      method: 'PATCH', token: adminT, body: { isActive: false },
    });
    eq('rules: admin can deactivate a rule', deactivated.data.isActive, false);
    const reactivated = await req(`/api/routing/rules/${ruleId}`, {
      method: 'PATCH', token: adminT, body: { isActive: true },
    });
    eq('rules: admin can reactivate a rule', reactivated.data.isActive, true);

    const preferred = await req(`/api/routing/rules/${ruleId}`, {
      method: 'PATCH', token: adminT, body: { preferredAgentId: hwAgent.id },
    });
    eq('rules: preferred agent can be set', preferred.data.preferredAgent.id, hwAgent.id);
    const cleared = await req(`/api/routing/rules/${ruleId}`, {
      method: 'PATCH', token: adminT, body: { preferredAgentId: null },
    });
    eq('rules: preferred agent can be cleared', cleared.data.preferredAgentId, null);

    /* ---- preview ---------------------------------------------------- */
    const preview = await req('/api/routing/preview', {
      method: 'POST', token: adminT, body: { text: 'The projector has no HDMI signal', category: 'Hardware' },
    });
    eq('preview: responds', preview.status, 200);
    eq('preview: shows the winning rule', preview.data.matchedRule.name, `${MARK}HTTP Rule`);
    eq('preview: shows the target group', preview.data.assignmentGroup.id, hardware.id);

    /* ---- audit ------------------------------------------------------ */
    const audit = await req('/api/routing/audit', { token: adminT });
    eq('audit: endpoint responds', audit.status, 200);
    const mine = audit.data.events.filter((e) => e.ruleName === `${MARK}HTTP Rule`);
    const actions = mine.map((e) => e.action);
    for (const expected of ['created', 'updated', 'activated', 'deactivated']) {
      check(`audit: ${expected} recorded`, actions.includes(expected), actions.join(','));
    }
    check('audit: actor recorded', mine.every((e) => e.actor && e.actor.includes('Routing Admin')));
    check('audit: timestamps recorded', mine.every((e) => Boolean(e.createdAt)));
    eq('audit: agents cannot read the routing audit', (await req('/api/routing/audit', { token: agentT })).status, 403);

    const del = await req(`/api/routing/rules/${ruleId}`, { method: 'DELETE', token: adminT });
    eq('rules: admin can delete a rule', del.status, 200);
    eq('rules: rule is gone', (await req(`/api/routing/rules/${ruleId}`, { method: 'PATCH', token: adminT, body: { priority: 1 } })).status, 404);
    const auditAfter = await req('/api/routing/audit', { token: adminT });
    check('audit: deletion recorded and survives the rule',
      auditAfter.data.events.some((e) => e.ruleName === `${MARK}HTTP Rule` && e.action === 'deleted'));

    /* ---- assignment groups ------------------------------------------ */
    const groups = await req('/api/routing/groups', { token: adminT });
    eq('groups: endpoint responds', groups.status, 200);
    const gen = groups.data.groups.find((g) => g.id === general.id);
    check('groups: General IT Support is the default', gen.isDefault === true, JSON.stringify(gen));
    check('groups: description exposed', 'description' in gen);
    check('groups: agent and rule counts exposed', typeof gen.agentCount === 'number' && typeof gen.ruleCount === 'number');
    eq('groups: the default group cannot be deactivated',
      (await req(`/api/routing/groups/${general.id}`, { method: 'PATCH', token: adminT, body: { isActive: false } })).status, 409);
    eq('groups: agent cannot edit groups',
      (await req(`/api/routing/groups/${hardware.id}`, { method: 'PATCH', token: agentT, body: { description: 'x' } })).status, 403);
    const originalDescription = hardware.description;
    const descUpdate = await req(`/api/routing/groups/${hardware.id}`, {
      method: 'PATCH', token: adminT, body: { description: `${MARK}updated description` },
    });
    eq('groups: admin can edit a description', descUpdate.status, 200);
    // Restore it: this suite must not leave edits behind in the real database.
    await req(`/api/routing/groups/${hardware.id}`, {
      method: 'PATCH', token: adminT, body: { description: originalDescription },
    });

    /* ---- originating assignment group ------------------------------- */
    {
      const deletion = require('../src/services/assignmentGroupService');
      const { nextTicketNumber } = require('../src/ticketNumbers');
      const empty = await prisma.team.create({ data: { key: 'delete_test_empty', name: 'Unused deletion fixture' } });
      const remove = (id, token = adminT) => req(`/api/routing/groups/${id}`, { method: 'DELETE', token });
      eq('group deletion: unauthenticated forbidden', (await remove(empty.id, null)).status, 401);
      eq('group deletion: agent forbidden', (await remove(empty.id, agentT)).status, 403);
      eq('group deletion: default protected', (await remove(general.id)).status, 409);
      eq('group deletion: invalid id rejected', (await remove('bad')).status, 400);
      eq('group deletion: missing group is 404', (await remove(99999999)).status, 404);
      const listed = (await req('/api/routing/groups', { token: adminT })).data.groups;
      eq('group deletion: empty group advertised as deletable', listed.find(g => g.id === empty.id).deletable, true);
      eq('group deletion: default reason returned', Boolean(listed.find(g => g.id === general.id).deleteBlockedReason), true);
      await prisma.teamMembership.create({ data: { agentId: admin.id, teamId: empty.id, isPrimary: false } });
      eq('group deletion: supporting membership blocks deletion', (await remove(empty.id)).status, 409);
      await prisma.teamMembership.deleteMany({ where: { teamId: empty.id } });
      const rule = await prisma.routingRule.create({ data: { name: `${MARK}Delete guard`, teamId: empty.id, isActive: false } });
      eq('group deletion: inactive rule blocks deletion', (await remove(empty.id)).status, 409);
      await prisma.routingRule.delete({ where: { id: rule.id } });
      const history = await prisma.ticket.create({ data: { ticketNumber: await nextTicketNumber(prisma), shortDescription: `${MARK}Group deletion history`, requesterEmail: `delete@${DOMAIN}`, teamId: empty.id, originatingTeamId: empty.id, state: 'CLOSED' } });
      eq('group deletion: closed ticket blocks deletion', (await remove(empty.id)).status, 409);
      await prisma.ticket.update({ where: { id: history.id }, data: { teamId: null } });
      eq('group deletion: originating group history blocks deletion', (await remove(empty.id)).status, 409);
      await prisma.ticket.update({ where: { id: history.id }, data: { originatingTeamId: null } });
      const cycle = await prisma.ticketSlaCycle.create({ data: { ticketId: history.id, cycleNumber: 1, startedAt: new Date(), teamId: empty.id } });
      eq('group deletion: historical SLA group blocks deletion', (await remove(empty.id)).status, 409);
      await prisma.ticketSlaCycle.delete({ where: { id: cycle.id } });
      await prisma.ticket.delete({ where: { id: history.id } });
      // Audit and deletion must roll back together.
      const brokenAuditClient = { $transaction: callback => prisma.$transaction(tx => callback(new Proxy(tx, { get(target, key) { return key === 'auditEvent' ? { create: async () => { throw Error('synthetic audit failure'); } } : Reflect.get(target, key); } }))) };
      let failed = false;
      try { await deletion.deleteGroup(empty.id, admin, brokenAuditClient); } catch { failed = true; }
      check('group deletion: audit failure rolls back deletion', failed && Boolean(await prisma.team.findUnique({ where: { id: empty.id } })));
      eq('group deletion: unused group deleted', (await remove(empty.id)).status, 200);
      eq('group deletion: repeated deletion is 404', (await remove(empty.id)).status, 404);
      const event = await prisma.auditEvent.findFirst({ where: { entityId: empty.id, action: 'group.deleted' } });
      check('group deletion: surviving audit identifies group and actor', event?.entityLabel === empty.name && event?.actorId === admin.id);
    }

    /* ---- originating assignment group ------------------------------- */
    {
      const made = await req('/api/tickets', {
        method: 'POST', token: adminT,
        body: {
          shortDescription: `${MARK}WiFi down in the annexe`,
          body: 'No wireless connection at all.',
          category: 'Hardware', priority: 'moderate',
          requesterEmail: `origin@${DOMAIN}`, requesterName: 'Origin Tester',
        },
      });
      eq('origin: ticket created', made.status, 201);
      const row = await prisma.ticket.findUnique({ where: { id: made.data.id } });
      check('origin: originating group recorded at creation', row.originatingTeamId !== null);
      eq('origin: it equals the group the ticket was routed to', row.originatingTeamId, row.teamId);
      const originalGroup = row.originatingTeamId;

      // Move the ticket to a different group.
      const moved = await req(`/api/tickets/${made.data.id}`, {
        method: 'PATCH', token: adminT, body: { assignmentGroup: 'software', autoAssign: false },
      });
      eq('origin: group change succeeded', moved.status, 200);
      const after = await prisma.ticket.findUnique({ where: { id: made.data.id } });
      check('origin: current group changed', after.teamId !== originalGroup);
      eq('origin: originating group is unchanged', after.originatingTeamId, originalGroup);

      // And again, to be sure it is never rewritten.
      await req(`/api/tickets/${made.data.id}`, {
        method: 'PATCH', token: adminT, body: { assignmentGroup: 'accounts', autoAssign: false },
      });
      const after2 = await prisma.ticket.findUnique({ where: { id: made.data.id } });
      eq('origin: still unchanged after a second move', after2.originatingTeamId, originalGroup);
    }

    /* ---- routing happens immediately on creation --------------------- */
    {
      const made = await req('/api/tickets', {
        method: 'POST', token: adminT,
        body: {
          shortDescription: `${MARK}VPN will not connect`,
          body: 'Remote access is broken.',
          category: 'Hardware', priority: 'moderate',
          requesterEmail: `immediate@${DOMAIN}`,
        },
      });
      eq('immediate: ticket created', made.status, 201);
      eq('immediate: routed to the Network Team on creation', made.data.team && made.data.team.key, 'network');
      check('immediate: an agent was assigned straight away', made.data.assignedAgentId !== null, JSON.stringify(made.data.assignment));
      const audits = await prisma.ticketAuditLog.findMany({ where: { ticketId: made.data.id } });
      check('immediate: the routing decision is in the audit trail',
        audits.some((a) => a.note && /rule "/.test(a.note)), JSON.stringify(audits.map((a) => a.note)));
    }

    /* ---- the skill requirement is per ticket, not per category ------- */
    {
      // Two Software rules: the category catch-all that first line can work,
      // and a specific rule that raises the bar only for advanced wording.
      await mkRule({ name: 'Software', priority: 6, category: 'Software', teamId: teams.software.id, minimumSkillLevel: 1 });
      await mkRule({
        name: 'Software Advanced', priority: 5, category: 'Software', teamId: teams.software.id,
        minimumSkillLevel: 2, keywords: ['error code', 'crashing'],
      });

      const plain = 'Please install the new design package on my laptop';
      const advanced = 'Excel keeps crashing with error code 0x80070005';

      const plainDecision = await engine.decide({ category: 'Software', priority: 'moderate', text: plain });
      eq('skill: a plain software request needs L1 only', plainDecision.minSkillLevel, 1);
      eq('skill: and still goes to the software group', plainDecision.groupKey, 'software');

      const advancedDecision = await engine.decide({ category: 'Software', priority: 'moderate', text: advanced });
      eq('skill: advanced wording really does need L2', advancedDecision.minSkillLevel, 2);
      eq('skill: the specific rule wins over its catch-all', advancedDecision.ruleName, `${MARK}Software Advanced`);

      const critical = await engine.decide({ category: 'Software', priority: 'critical', text: advanced });
      eq('skill: the priority boost still lifts the bar', critical.minSkillLevel, 3);

      const plainSkill = await engine.requiredSkill({
        category: 'Software', priority: 'moderate', text: plain, subject: plain, teamId: teams.software.id,
      });
      eq('skill: requiredSkill answers L1 for the plain ticket', plainSkill.level, 1);
      eq('skill: and names the rule behind it', plainSkill.ruleName, `${MARK}Software`);

      const advancedSkill = await engine.requiredSkill({
        category: 'Software', priority: 'moderate', text: advanced, subject: advanced, teamId: teams.software.id,
      });
      eq('skill: requiredSkill answers L2 for the advanced ticket', advancedSkill.level, 2);

      // The bar belongs to the group that owns the ticket: another group's
      // rules never answer for it.
      const elsewhere = await engine.requiredSkill({
        category: 'Software', priority: 'moderate', text: advanced, subject: advanced, teamId: general.id,
      });
      eq('skill: another group cannot decide this ticket\'s bar', elsewhere.level, 1);
      eq('skill: and no rule is named for it', elsewhere.ruleName, null);

      // The advertised group bar is the lowest bar among the group's own active
      // rules — the figure the engine applies, not a second copy of it.
      const bars = await req('/api/assignment-groups', { token: adminT });
      eq('groups: the software bar is the lowest of its rules',
        bars.data.find((g) => g.key === 'software').minSkillLevel, 1);

      // And the ticket itself carries the engine's answer for its own words.
      const mkSkillTicket = (text, seq) => prisma.ticket.create({
        data: {
          ticketNumber: `${MARK}skill-${seq}`,
          shortDescription: `${MARK}${text}`,
          body: text,
          category: 'Software',
          priority: 'moderate',
          state: 'NEW',
          source: 'portal',
          requesterEmail: `skill@${DOMAIN}`,
          teamId: teams.software.id,
        },
      });

      const plainTicket = await mkSkillTicket(plain, 1);
      const plainDetail = await req(`/api/tickets/${plainTicket.id}`, { token: adminT });
      eq('ticket: the detail carries the per-ticket requirement', plainDetail.data.requiredSkillLevel, 1);
      eq('ticket: and the rule that decided it', plainDetail.data.requiredSkillRule, `${MARK}Software`);

      const advancedTicket = await mkSkillTicket(advanced, 2);
      const advancedDetail = await req(`/api/tickets/${advancedTicket.id}`, { token: adminT });
      eq('ticket: the advanced ticket reads L2', advancedDetail.data.requiredSkillLevel, 2);
      eq('ticket: named by its own rule', advancedDetail.data.requiredSkillRule, `${MARK}Software Advanced`);
    }

  } finally {
    server.kill();
    await unparkExistingRules();
    await unparkEveryoneElse();
    await cleanup();
  }

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
}

main()
  .catch((err) => { console.error(err); failures += 1; })
  .finally(async () => {
    await unparkExistingRules().catch(() => {});
    await unparkEveryoneElse().catch(() => {});
    await prisma.$disconnect();
    process.exitCode = failures ? 1 : 0;
  });
