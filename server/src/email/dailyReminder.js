const { notificationShell } = require('./notificationLayout');

function escape(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

const columns = ['Team member', 'Open', 'Closed', 'Awaiting closure', 'Resolution rate', 'Closure rate'];

function metrics(row) {
  const { open, closed, awaiting } = row;
  const total = open + closed + awaiting;
  const rate = count => total ? `${Math.round(100 * count / total)}%` : '—';
  return [row.name, open, closed, awaiting, rate(closed + awaiting), rate(closed)];
}

function dailyReminderMail({ recipient, rows, date, admin = false, unowned = [] }) {
  const title = admin ? 'Weekly team ticket summary' : 'Weekly ticket reminder';
  const intro = admin
    ? 'Here is today’s ticket workload by team member.'
    : 'Here is your current ticket workload. Please review your open tickets and update any that need attention.';
  const explanation = 'Rates use all tickets currently assigned to each person. Resolution includes closed tickets and tickets awaiting closure. Closure counts closed tickets only.';
  const greeting = `Hi ${recipient.name},`;
  const values = rows.map(metrics);
  const cell = 'padding:8px 5px;border-bottom:1px solid #e2e8f0;font-size:12px;line-height:1.4;';
  const table = `<table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border:1px solid #e2e8f0;margin:18px 0;"><thead><tr>${columns.map((label, i) => `<th scope="col" align="${i ? 'center' : 'left'}" style="${cell}color:#475569;background:#eef2f7;">${label}</th>`).join('')}</tr></thead><tbody>${values.map(row => `<tr>${row.map((value, i) => i ? `<td align="center" style="${cell}">${escape(value)}</td>` : `<th scope="row" align="left" style="${cell}">${escape(value)}</th>`).join('')}</tr>`).join('')}</tbody></table>`;
  const sections = admin ? [...rows, { name: 'Without an active team member', tickets: unowned }].filter(row => row.tickets?.length) : [];
  const ticketLine = ticket => `${ticket.ticketNumber} — ${ticket.shortDescription} · ${ticket.state === 'NEW' ? 'New' : 'In progress'}`;
  const list = sections.length ? `<h2 style="font-size:17px;margin:20px 0 8px;">Open tickets</h2>${sections.map(row => `<p style="margin:10px 0 2px;"><strong>${escape(row.name)}</strong></p><ul style="padding-left:20px;margin:0 0 10px;font-size:13px;">${row.tickets.map(ticket => `<li>${escape(ticketLine(ticket))}</li>`).join('')}</ul>`).join('')}` : '';
  let url = '';
  try {
    const base = new URL(process.env.PORTAL_BASE_URL || '');
    if (['http:', 'https:'].includes(base.protocol) && !base.username && !base.password) {
      base.hash = admin ? '/tickets' : '/my-tickets';
      url = base.href;
    }
  } catch { /* The digest needs no portal link to be readable. */ }
  const linkText = admin ? 'View team tickets' : 'View my tickets';
  const link = url ? `<p><a href="${escape(url)}" style="display:inline-block;background:#2563eb;color:white;padding:8px 14px;border-radius:5px;text-decoration:none;font-size:13px;">${linkText}</a></p>` : '';
  const body = [date, greeting, intro, ...values.map(row => columns.map((label, i) => `${label}: ${row[i]}`).join(' | ')), explanation,
    ...sections.map(row => [row.name, ...row.tickets.map(ticketLine)].join('\n')), url && `${linkText}: ${url}`].filter(Boolean).join('\n\n');
  const inner = `<p style="color:#64748b;font-size:12px;margin:0 0 12px;">${escape(date)}</p><p>${escape(greeting)}</p><p>${intro}</p>${table}<p style="font-size:12px;color:#64748b;">${explanation}</p>${list}${link}`;
  return {
    toRecipients: [{ emailAddress: { address: recipient.email } }],
    subject: title,
    body,
    html: notificationShell(inner, { title, tone: 'warning', replyFooter: false }),
  };
}

module.exports = { dailyReminderMail };
