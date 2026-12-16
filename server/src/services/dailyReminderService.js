const prisma = require('../lib/prisma');
const mailer = require('../mailer');
const { OPEN_STATES } = require('../states');
const { dailyReminderMail } = require('../email/dailyReminder');

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit',
  weekday: 'short', hour: '2-digit', hourCycle: 'h23',
});
const calendar = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', dateStyle: 'long' });

async function queueDailyReminders({ now = new Date(), client = prisma, delivery = mailer } = {}) {
  const parts = Object.fromEntries(clock.formatToParts(now).map(({ type, value }) => [type, value]));
  if (parts.weekday !== 'Fri' || +parts.hour < 12 || !delivery.hasDurableDelivery) return 0;
  const key = `dailyTicketReminder:${parts.year}-${parts.month}-${parts.day}`;
  if (await client.setting.findUnique({ where: { key } })) return 0;
  return client.$transaction(async tx => {
    // Claim and queue together so restarts and overlapping runs cannot
    // duplicate a digest or leave a partially queued Friday.
    const claim = await tx.setting.createMany({ data: [{ key, value: 'queued' }], skipDuplicates: true });
    if (!claim.count) return 0;
    const staff = await tx.agent.findMany({
      where: { isActive: true, role: { in: ['agent', 'admin'] } },
      select: { id: true, name: true, email: true, role: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    const rows = staff.map(person => ({ ...person, open: 0, closed: 0, awaiting: 0, tickets: [] }));
    const byId = new Map(rows.map(row => [row.id, row]));
    const [counts, openTickets] = await Promise.all([
      tx.ticket.groupBy({
        by: ['assignedAgentId', 'state'], where: { assignedAgentId: { in: staff.map(person => person.id) } },
        _count: { _all: true },
      }),
      tx.ticket.findMany({
        where: { state: { in: OPEN_STATES } }, orderBy: { id: 'asc' },
        select: { assignedAgentId: true, ticketNumber: true, shortDescription: true, state: true },
      }),
    ]);
    for (const count of counts) {
      const row = byId.get(count.assignedAgentId);
      if (count.state === 'CLOSED') row.closed = count._count._all;
      if (count.state === 'RESOLVED') row.awaiting = count._count._all;
    }
    const unowned = [];
    for (const ticket of openTickets) {
      const row = byId.get(ticket.assignedAgentId);
      if (row) row.tickets.push(ticket);
      else unowned.push(ticket);
    }
    for (const row of rows) row.open = row.tickets.length;
    let queued = 0;
    const date = calendar.format(now);
    for (const recipient of rows) {
      await delivery.queueDailyReminder(dailyReminderMail({ recipient, rows: [recipient], date }), tx);
      queued++;
      if (recipient.role === 'admin') {
        await delivery.queueDailyReminder(dailyReminderMail({ recipient, rows, date, admin: true, unowned }), tx);
        queued++;
      }
    }
    return queued;
  }, { isolationLevel: 'RepeatableRead', timeout: 30000 });
}

let timer;
let busy = false;
function startDailyReminders({ logger = console } = {}) {
  if (timer || process.env.DAILY_TICKET_REMINDERS === '0' || !mailer.hasDurableDelivery) return;
  async function tick() {
    if (busy) return;
    busy = true;
    try { await queueDailyReminders(); }
    catch { logger.error('[weekly ticket reminders] could not queue digest; will retry'); }
    finally { busy = false; }
  }
  timer = setInterval(tick, 60000);
  timer.unref();
  void tick();
}

function stopDailyReminders() {
  clearInterval(timer);
  timer = undefined;
}

module.exports = { queueDailyReminders, startDailyReminders, stopDailyReminders };
