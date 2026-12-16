const prisma = require('../lib/prisma');
const auditService = require('./auditService');

const catalog = [
  { key: 'tickets.reassign', group: 'Ticket operations', label: 'Reassign across teams', description: 'Assign tickets to available agents across teams, including tickets owned by another agent.' },
  { key: 'tickets.route', group: 'Ticket operations', label: 'Change assignment group', description: 'Move tickets between assignment groups.' },
  { key: 'reports.view', group: 'Reporting', label: 'View operational reports', description: 'Read organisation-wide ticket and SLA reports.' },
];
const labels = new Map(catalog.map(({ key, label }) => [key, label]));

function hasPermission(actor, key) {
  if (!labels.has(key) || !actor || actor.isActive === false) return false;
  return actor.role === 'admin' || (actor.role === 'agent' && actor.permissions?.includes(key) === true);
}

function grantedPermissions(actor) {
  return actor.role === 'agent' ? catalog.filter(({ key }) => actor.permissions?.includes(key)).map(({ key }) => key) : [];
}

function validList(keys) {
  return Array.isArray(keys) && keys.length <= catalog.length &&
    new Set(keys).size === keys.length && keys.every((key) => labels.has(key));
}

async function replacePermissions({ actor, agentId, expected, permissions }, client = prisma) {
  if (actor?.role !== 'admin' || actor.isActive === false || actor.id === agentId) {
    return { status: 403, error: 'Only another administrator can manage agent permissions.' };
  }
  if (!validList(expected) || !validList(permissions)) {
    return { status: 400, error: 'Select valid permissions from the catalog.' };
  }
  const next = catalog.map(({ key }) => key).filter(key => permissions.includes(key));
  return client.$transaction(async (tx) => {
    const agent = await tx.agent.findUnique({ where: { id: agentId } });
    if (!agent) return { status: 404, error: 'Agent not found.' };
    if (agent.role !== 'agent') return { status: 409, error: 'Permissions can only be assigned to regular agents.' };
    const previous = grantedPermissions(agent);
    if (previous.length !== expected.length || previous.some(key => !expected.includes(key))) {
      return { status: 409, error: 'Permissions changed. Reopen the panel and try again.' };
    }
    const changed = catalog.filter(({ key }) => previous.includes(key) !== next.includes(key));
    if (!changed.length) return { status: 200, permissions: next };
    const result = await tx.agent.updateMany({
      where: { id: agentId, role: 'agent', permissions: { equals: agent.permissions } },
      data: { permissions: { set: next } },
    });
    if (result.count !== 1) return { status: 409, error: 'Permissions changed. Reopen the panel and try again.' };

    const events = changed.map(({ key, label }) => {
      const granted = next.includes(key);
      return {
        action: granted ? 'permission_granted' : 'permission_revoked',
        field: key, fromValue: String(!granted), toValue: String(granted),
        note: `${granted ? 'Granted' : 'Revoked'} ${label}`,
      };
    });
    await tx.userAuditLog.createMany({
      data: events.map(event => ({ ...event, agentId, actor: `${actor.name} <${actor.email}>` })),
    });
    await auditService.recordMany(tx, events.map(event => ({
      action: `agent.${event.action}`, entityType: 'Agent', entityId: agentId,
      entityLabel: agent.name, actor, description: `${agent.name}: ${event.note}`,
      from: { [event.field]: event.fromValue }, to: { [event.field]: event.toValue },
    })));
    return { status: 200, permissions: next };
  });
}

module.exports = { catalog, grantedPermissions, hasPermission, replacePermissions };
