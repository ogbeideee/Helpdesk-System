const prisma = require('../lib/prisma');
const { graphConfig } = require('../graph/config');
const { imapConfig } = require('../imap/config');
const { smtpConfig } = require('../smtp/config');
const { readConfig } = require('../powerAutomate/config');
const graphStatus = require('../graph/graphStatus');
const imapStatus = require('../imap/imapStatus');

let powerAutomateActivity = {};

function recordPowerAutomateIntake(success) {
  powerAutomateActivity = { ...powerAutomateActivity, [success ? 'lastSuccessAt' : 'lastErrorAt']: new Date().toISOString() };
}

function intakeCheck(id, label, configured, { lastSuccessAt, lastPollAt, lastErrorAt, pollingRunning }, pollIntervalMs) {
  if (!configured) return { id, label, state: 'disabled' };
  const checkedAt = [lastSuccessAt, lastPollAt].filter(Boolean).sort().at(-1);
  if (lastErrorAt && (!checkedAt || lastErrorAt >= checkedAt)) {
    return { id, label, state: 'degraded', detail: 'The last observed check failed.', observedAt: lastErrorAt };
  }
  if (pollingRunning && lastPollAt && pollIntervalMs > 0 &&
      Date.now() - Date.parse(lastPollAt) > Math.max(60000, pollIntervalMs * 3)) {
    return { id, label, state: 'degraded', detail: 'Polling has not completed on schedule.', observedAt: lastPollAt };
  }
  return checkedAt
    ? { id, label, state: 'operational', detail: 'Last successful activity', observedAt: checkedAt }
    : { id, label, state: 'waiting', detail: 'No activity observed since the service started.' };
}

async function snapshot(client = prisma) {
  const database = { id: 'database', label: 'Database', state: 'operational' };
  const config = readConfig();
  const graph = graphStatus.snapshot();
  const imap = imapStatus.snapshot();
  const outbound = { id: 'outbound', label: 'Outgoing email', state: 'waiting' };
  const transport = config.outbound ? 'Power Automate' : graphConfig.enabled ? 'Microsoft Graph' : smtpConfig.enabled ? 'SMTP' : '';
  try {
    await client.$queryRaw`SELECT 1`;
  } catch {
    database.state = 'unavailable';
  }
  if (!transport) {
    outbound.state = 'disabled';
  } else if (config.outbound && (!config.flowUrl || config.flowKey.length < 32)) {
    outbound.state = 'degraded';
    outbound.detail = 'Power Automate delivery is incompletely configured.';
  } else {
    try {
      const where = { type: 'email_delivery' };
      const [latest, failed] = await Promise.all([
        client.notification.findFirst({
          where: { ...where, emailStatus: 'delivered', emailDeliveredAt: { not: null } },
          orderBy: { emailDeliveredAt: 'desc' },
          select: { emailDeliveredAt: true },
        }),
        client.notification.count({
          where: { ...where, emailStatus: 'failed', createdAt: { gte: new Date(Date.now() - 86400000) } },
        }),
      ]);
      outbound.state = failed ? 'degraded' : latest ? 'operational' : 'waiting';
      outbound.detail = failed
        ? `${transport} · ${failed} failed in the last 24 hours`
        : latest ? `${transport} · Last successful delivery` : `${transport} · No successful delivery recorded`;
      outbound.observedAt = latest?.emailDeliveredAt;
    } catch {
      outbound.state = 'unavailable';
    }
  }
  return {
    checkedAt: new Date().toISOString(),
    checks: [
      { id: 'api', label: 'Helpdesk API', state: 'operational' },
      database,
      intakeCheck('power-automate', 'Power Automate intake', config.intakeKey.length >= 32, powerAutomateActivity),
      intakeCheck('graph', 'Microsoft Graph intake', graphConfig.enabled, { ...graph, lastErrorAt: graph.lastError?.at }, graphConfig.pollIntervalMs),
      intakeCheck('imap', 'IMAP intake', imapConfig.enabled, { ...imap, lastErrorAt: imap.lastError?.at }, imapConfig.pollIntervalMs),
      outbound,
    ],
  };
}

module.exports = { snapshot, recordPowerAutomateIntake };
