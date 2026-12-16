import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { api, peekRead } from '../api.js';
import { usePageRefresh } from '../usePageRefresh.js';
import { PRIORITIES, CATEGORIES } from '../constants.js';
import { usePageHeader } from '../pageHeader.js';
import { slaKpiCards } from '../slaKpis.js';
import {
  ErrorState, EmptyState, StateBadge, PriorityBadge,
  Avatar, Icon, timeAgo, fmtDateTime,
} from './ui.jsx';

const CATEGORY_ICONS = {
  'Password Reset': 'key',
  'Inquiry / Help': 'helpCircle',
  Software: 'laptop',
  Hardware: 'monitor',
};

/* ------------------------------------------------------------------ */
/* KPI cards                                                           */
/* ------------------------------------------------------------------ */

function KpiMeter({ segments }) {
  const total = segments.reduce((sum, s) => sum + s.value, 0);
  return (
    <div className="kpi-meter" role="presentation">
      {total > 0 ? (
        segments.map((s) => (
          <span
            key={s.key}
            className={`kpi-seg kpi-seg-${s.key}`}
            style={{ width: `${s.pct}%` }}
            title={s.title}
          />
        ))
      ) : (
        <span className="kpi-seg is-empty" style={{ width: '100%' }} />
      )}
    </div>
  );
}

// Exported so the SSR checks can render the same KPI presentation.
export function KpiCard({ tone, label, value, sub, segments, note, variant = 'card' }) {
  const tileIcon = { primary: 'inbox', new: 'inbox', progress: 'clock', unassigned: 'agents', critical: 'shieldCheck' }[tone];
  const ringTone = segments.some((segment) => segment.key === 'missed' && segment.value > 0) ? 'danger' : 'success';
  const breach = variant === 'line' && tone === 'critical';
  return (
    <article className={`kpi-card kpi-${tone} kpi-variant-${variant}`}>
      {variant === 'ring' && (
        <div className={`sla-ring is-${ringTone}`} style={{ '--sla-met': `${segments[0]?.pct ?? 0}%` }}>
          <div className="kpi-value tnum">{value ?? '—'}</div>
        </div>
      )}
      <div className="kpi-head">
        {label}
        {variant === 'tile' && <Icon name={tileIcon} size={15} />}
      </div>
      {variant !== 'ring' && (
        <div className={`kpi-value tnum${variant === 'tile' && value === 0 ? ' is-zero' : ''}`}>
          {value ?? '—'}{breach && value != null && ` (${segments[0]?.pct ?? 0}%)`}
        </div>
      )}
      {variant === 'card' && <div className="kpi-sub">{sub}</div>}
      {variant === 'card' && <KpiMeter segments={segments} />}
      {variant !== 'compact' && !breach && <div className="kpi-note">{note}</div>}
    </article>
  );
}

function share(part, whole) {
  if (!whole) return 0;
  return Math.min(100, Math.round((part / whole) * 100));
}

function KpiSkeleton() {
  return (
    <article className="kpi-card is-loading" aria-hidden="true">
      <span className="sk" style={{ width: 72 }} />
      <span className="sk" style={{ width: 44, height: 24, marginTop: 10 }} />
      <span className="sk sk-sm" style={{ width: 62 }} />
      <span className="sk" style={{ width: '100%', height: 4, marginTop: 14 }} />
    </article>
  );
}

/* ------------------------------------------------------------------ */
/* Breakdown rows                                                      */
/* ------------------------------------------------------------------ */

function MeterRow({ label, value, max, tone, icon }) {
  const pct = max > 0 ? Math.round((value / max) * 100) : 0;
  return (
    <div className={`meter-row ${tone ? `is-${tone}` : ''}`}>
      <span className="meter-label">
        {icon
          ? <Icon name={icon} size={14} className="meter-icon" />
          : <span className="meter-dot" aria-hidden="true" />}
        <span className="meter-name">{label}</span>
      </span>
      <span className="meter-track">
        <span className="meter-fill" style={{ width: `${pct}%` }} />
      </span>
      <span className="meter-value tnum">{value}</span>
    </div>
  );
}

function Panel({ title, icon, action, children, className = '' }) {
  return (
    <section className={`panel ${className}`.trim()}>
      <header className="panel-head">
        <h2>
          {icon && <Icon name={icon} size={15} className="panel-icon" />}
          {title}
        </h2>
        {action}
      </header>
      {children}
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Dashboard                                                           */
/* ------------------------------------------------------------------ */

export function PersonalDashboardPanels() {
  const [data, setData] = useState(() => peekRead('/dashboard/personal'));
  const [error, setError] = useState('');
  const loadVersion = useRef(0);
  const load = useCallback(() => {
    const version = ++loadVersion.current;
    setError('');
    api.personalDashboard().then((result) => {
      if (version === loadVersion.current) setData(result);
    }).catch((err) => {
      if (version === loadVersion.current) setError(err.message);
    });
  }, []);
  useEffect(() => {
    load();
    return () => { loadVersion.current += 1; };
  }, [load]);
  usePageRefresh(load, ['/dashboard/personal']);

  const queue = data?.queue;
  const [compliance, response, resolution, , avgResponse, avgResolution] = slaKpiCards(data?.sla, queue?.open ?? 0);
  if (error) return <ErrorState message={error} onRetry={load} />;
  const cards = [
    ['Open', 'primary', queue?.open], ['New', 'new', queue?.new],
    ['In Progress', 'progress', queue?.inProgress], ['Critical (P1)', 'critical', queue?.critical],
  ];
  const segments = queue ? [
    { key: 'new', value: queue.new, pct: share(queue.new, queue.open), title: `${queue.new} new` },
    { key: 'progress', value: queue.inProgress, pct: share(queue.inProgress, queue.open), title: `${queue.inProgress} in progress` },
  ] : [];

  return (
    <div className="dash-overview">
      <Panel title="My Active Queue" icon="inbox" className="dash-queue-overview">
        <div className="panel-body">
          <div className="kpi-row">
            {cards.map(([label, tone, value]) => queue
              ? <KpiCard key={label} label={label} tone={tone} value={value} segments={[]} variant="tile" />
              : <KpiSkeleton key={label} />)}
          </div>
          {queue && (
            <div className="dash-queue-meter kpi-new">
              <div className="dash-queue-caption"><span>Queue Ratio</span><span>{queue.new} New · {queue.inProgress} In Progress</span></div>
              <KpiMeter segments={segments} />
            </div>
          )}
        </div>
      </Panel>
      <Panel title="My SLA & Response Speed" icon="activity" className="dash-sla-overview"
        action={<span className="muted small">Last 30 days</span>}>
        <div className="panel-body">
          <div className="dash-sla-grid">
            {data ? (
              <>
                <KpiCard {...compliance} variant="ring" />
                <div className="dash-sla-details">
                  <KpiCard {...response} variant="line" />
                  <KpiCard {...resolution} variant="line" />
                  <div className="dash-sla-times">
                    <KpiCard {...avgResponse} variant="compact" />
                    <KpiCard {...avgResolution} variant="compact" />
                  </div>
                </div>
              </>
            ) : <><KpiSkeleton /><KpiSkeleton /></>}
          </div>
        </div>
      </Panel>
    </div>
  );
}

export default function Dashboard({ onOpen, me, handoverCount = 0 }) {
  const [data, setData] = useState(() => peekRead('/dashboard') ?? null);
  const [recent, setRecent] = useState(() => peekRead('/dashboard')?.recentlyCreated ?? null);
  const [mine, setMine] = useState(() => peekRead('/dashboard')?.myWorkload ?? null);
  const [error, setError] = useState('');
  const [recentState, setRecentState] = useState('');

  const load = useCallback(() => {
    setError('');
    api.dashboard().then((next) => { setData(next); setRecent(next.recentlyCreated); setMine(next.myWorkload); }).catch((e) => setError(e.message));

  }, []);

  usePageRefresh(load, ['/dashboard', '/workload/me']);

  useEffect(() => {
    load();
  }, [load]);

  usePageHeader(
    null,
    data
      ? `Live operations view of the IT helpdesk · updated ${timeAgo(data.generatedAt)}`
      : 'Live operations view of the IT helpdesk'
  );

  const counts = data?.counts || {};
  const totalOpen = data?.totalOpen ?? 0;

  const ticketsPerGroup = data?.ticketsPerGroup && typeof data.ticketsPerGroup === 'object'
    ? data.ticketsPerGroup
    : {};
  const ticketsPerAgent = Array.isArray(data?.ticketsPerAgent) ? data.ticketsPerAgent : [];

  const priorityMax = Math.max(1, ...Object.values(data?.byPriority || {}).map(Number));
  const categoryRows = CATEGORIES.map((c) => ({ name: c, count: data?.byCategory?.[c] || 0 }));
  const categoryMax = Math.max(1, ...categoryRows.map((r) => r.count));
  const groupEntries = Object.entries(ticketsPerGroup);
  const groupMax = Math.max(1, ...groupEntries.map(([, v]) => Number(v)));
  const agentMax = Math.max(1, ...ticketsPerAgent.map((a) => a.openTickets || 0));

  const kpis = useMemo(() => [
    {
      tone: 'primary',
      label: 'Total Open',
      value: totalOpen,
      sub: 'Active queue',
      segments: [
        { key: 'new', value: counts.new || 0, pct: share(counts.new || 0, totalOpen), title: `${counts.new || 0} new` },
        { key: 'progress', value: counts.inProgress || 0, pct: share(counts.inProgress || 0, totalOpen), title: `${counts.inProgress || 0} in progress` },
      ],
      note: totalOpen
        ? `${counts.new || 0} New (${share(counts.new, totalOpen)}%) · ${counts.inProgress || 0} In Progress (${share(counts.inProgress, totalOpen)}%)`
        : 'Nothing open',
    },
    {
      tone: 'new',
      label: 'New Triage',
      value: counts.new,
      sub: 'Awaiting triage',
      segments: [{ key: 'new', value: counts.new || 0, pct: share(counts.new || 0, totalOpen), title: 'Share of open' }],
      note: `${share(counts.new || 0, totalOpen)}% of open queue`,
    },
    {
      tone: 'progress',
      label: 'In Progress',
      value: counts.inProgress,
      sub: 'Being worked',
      segments: [{ key: 'progress', value: counts.inProgress || 0, pct: share(counts.inProgress || 0, totalOpen), title: 'Share of open' }],
      note: `${share(counts.inProgress || 0, totalOpen)}% of open queue`,
    },
    {
      tone: 'unassigned',
      label: 'Unassigned',
      value: data?.unassigned,
      sub: 'No owner yet',
      segments: [{ key: 'unassigned', value: data?.unassigned || 0, pct: share(data?.unassigned || 0, totalOpen), title: 'Share of open' }],
      note: totalOpen ? `${share(totalOpen - (data?.unassigned || 0), totalOpen)}% assigned` : 'No open tickets',
    },
    {
      tone: 'critical',
      label: 'Critical (P1)',
      value: data?.critical,
      sub: 'Highest priority',
      segments: [{ key: 'critical', value: data?.critical || 0, pct: share(data?.critical || 0, totalOpen), title: 'Share of open' }],
      note: data?.critical ? `${share(data.critical, totalOpen)}% of open queue` : 'No critical P1s',
    },
  ], [counts.new, counts.inProgress, data?.unassigned, data?.critical, totalOpen]);

  // The SLA figures ride on the same dashboard payload; no second fetch.
  const slaCards = useMemo(() => slaKpiCards(data?.sla, totalOpen), [data?.sla, totalOpen]);

  if (error) return <div className="page"><ErrorState message={error} onRetry={load} /></div>;

  const loading = !data;
  const rows = (recent || []).filter((ticket) => !recentState || ticket.state === recentState);
  const [queue, ...queueCards] = kpis;
  const [compliance, responseBreaches, resolutionBreaches, approaching, avgResponse, avgResolution] = slaCards;
  const hasBreaches = responseBreaches?.value > 0 || resolutionBreaches?.value > 0;

  return (
    <div className="page dashboard">
      <div className="dash-layout">
        <div className="dash-overview">
          <Panel
            title="Active Queue Distribution"
            icon="inbox"
            className="dash-queue-overview"
            action={!loading && <span className="dash-total tnum">Total <strong>{totalOpen}</strong> Open</span>}
          >
            <div className="panel-body">
              <div className="kpi-row">
                {loading
                  ? queueCards.map((card) => <KpiSkeleton key={card.label} />)
                  : queueCards.map((card) => <KpiCard key={card.label} {...card} variant="tile" />)}
              </div>
              {!loading && (
                <div className="dash-queue-meter kpi-new">
                  <div className="dash-queue-caption"><span>Queue Ratio</span><span>{queue.note}</span></div>
                  <KpiMeter segments={queue.segments} />
                </div>
              )}
            </div>
          </Panel>
          <Panel
            title="SLA & Response Speed"
            icon="activity"
            className="dash-sla-overview"
            action={hasBreaches && <span className="dash-health-badge is-danger">Breaches Recorded</span>}
          >
            <div className="panel-body">
              {loading ? (
                <div className="dash-sla-grid">
                  <KpiSkeleton />
                  <KpiSkeleton />
                </div>
              ) : compliance ? (
                <>
                  <div className="dash-sla-grid">
                    <KpiCard {...compliance} variant="ring" />
                    <div className="dash-sla-details">
                      <KpiCard {...responseBreaches} variant="line" />
                      <KpiCard {...resolutionBreaches} variant="line" />
                      <div className="dash-sla-times">
                        <KpiCard {...avgResponse} variant="compact" />
                        <KpiCard {...avgResolution} variant="compact" />
                      </div>
                    </div>
                  </div>
                </>
              ) : <p className="muted small">SLA metrics unavailable.</p>}
            </div>
          </Panel>
        </div>

        <div className="dash-workspace">
          <Panel
            title="Recent Tickets"
            className="panel-queue"
            action={
              <div className="dash-ticket-filters" role="group" aria-label="Filter recent tickets by status">
                {[['', 'All'], ['NEW', 'New'], ['IN_PROGRESS', 'In Progress']].map(([value, label]) => (
                  <button key={value} type="button" aria-pressed={recentState === value} onClick={() => setRecentState(value)}>
                    {label}{value && recent && ` (${recent.filter((ticket) => ticket.state === value).length})`}
                  </button>
                ))}
              </div>
            }
          >
            <div className="panel-body is-flush">
              {recent === null ? (
                <table className="queue-table">
                  <tbody aria-hidden="true">
                    {Array.from({ length: 4 }).map((_, i) => (
                      <tr key={i} className="skeleton-row">
                        <td><span className="sk" style={{ width: '80%' }} /></td>
                        <td><span className="sk" style={{ width: '75%' }} /></td>
                        <td><span className="sk" style={{ width: '60%' }} /></td>
                        <td><span className="sk" style={{ width: '65%' }} /></td>
                        <td><span className="sk" style={{ width: '70%' }} /></td>
                        <td><span className="sk" style={{ width: '50%' }} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : rows.length === 0 ? (
                <EmptyState
                  icon="◌"
                  title={recentState ? 'No recent tickets with this status' : 'No tickets yet'}
                />
              ) : (
                <table className="queue-table">
                  <thead>
                    <tr>
                      <th className="dash-ticket-number">Ticket</th>
                      <th>Subject &amp; requester</th>
                      <th className="dash-ticket-status">Status</th>
                      <th className="dash-ticket-priority">Priority</th>
                      <th className="dash-ticket-assignee">Assigned to</th>
                      <th className="dash-ticket-age">Created</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((t) => (
                      <tr
                        key={t.id}
                        tabIndex={0}
                        role="link"
                        aria-label={`${t.ticketNumber} — ${t.shortDescription}`}
                        onClick={() => onOpen(t.id)}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(t.id); } }}
                      >
                        <td data-label="Ticket">
                          <span className="cell-id">{t.ticketNumber}</span>
                        </td>
                        <td data-label="Subject" className="cell-main">
                          <span className="cell-subject" title={t.shortDescription}>{t.shortDescription}</span>
                          <span className="cell-requester" title={t.requesterEmail}>
                            {t.requesterName || t.requesterEmail}
                            {t.requesterName && t.requesterEmail && <span className="muted"> · {t.requesterEmail}</span>}
                          </span>
                        </td>
                        <td data-label="Status"><StateBadge state={t.state} /></td>
                        <td data-label="Priority"><PriorityBadge priority={t.priority} /></td>
                        <td data-label="Assigned to">
                          {t.assignedAgent ? (
                            <span className="cell-agent">
                              <Avatar name={t.assignedAgent.name} size={22} />
                              <span className="cell-agent-name" title={t.assignedAgent.name}>{t.assignedAgent.name}</span>
                            </span>
                          ) : (
                            <span className="unassigned-tag">Unassigned</span>
                          )}
                        </td>
                        <td data-label="Created" className="cell-age" title={fmtDateTime(t.createdAt)}>
                          {timeAgo(t.createdAt)}
                          {t.overdue && <span className="overdue-dot" title="Past its SLA target" />}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <div className="dash-ticket-footer">
              <a className="panel-link" href="#/tickets">View all tickets <Icon name="arrowRight" size={13} /></a>
            </div>
          </Panel>

          <aside className="dash-rail">
            <Panel title="Quick Operations" className="dash-operations">
              <div className="panel-body is-tight">
                <button className="rail-action" onClick={() => { window.location.hash = '/tickets/new'; }}>
                  <Icon name="plus" size={15} />
                  <span>Create New Ticket</span><Icon name="chevronRight" size={15} />
                </button>
                <button className="rail-action" onClick={() => { window.location.hash = '/tickets?agentId=unassigned'; }}>
                  <Icon name="userPlus" size={15} />
                  <span>Unassigned Queue</span><Icon name="chevronRight" size={15} />
                </button>
                <button className="rail-action" onClick={() => { window.location.hash = '/handovers'; }}>
                  <Icon name="handovers" size={15} />
                  <span>View Handovers</span><Icon name="chevronRight" size={15} />
                </button>
              </div>
            </Panel>

            <Panel title="My Workstation" className="dash-station">
              <div className="panel-body">
                <div className="rail-stat">
                  <Icon name="tickets" size={15} className="rail-stat-icon" />
                  <span>Open tickets</span>
                  <strong className="tnum">{mine ? mine.openTickets : '—'}</strong>
                </div>
                <div className="rail-stat">
                  <Icon name="inbox" size={15} className="rail-stat-icon is-new" />
                  <span>Awaiting my triage</span>
                  <strong className="tnum">{mine ? mine.newTickets : '—'}</strong>
                </div>
                <div className="rail-stat">
                  <Icon name="clock" size={15} className="rail-stat-icon is-progress" />
                  <span>In progress</span>
                  <strong className="tnum">{mine ? mine.inProgressTickets : '—'}</strong>
                </div>
                <div className="rail-stat">
                  <Icon name="handovers" size={15} className="rail-stat-icon is-handover" />
                  <span>Handovers pending</span>
                  <strong className="tnum">{handoverCount}</strong>
                </div>
                <button
                  className="btn btn-secondary btn-block rail-cta"
                  onClick={() => { window.location.hash = '/my-tickets'; }}
                  disabled={!me?.id}
                >
                  View my tickets <Icon name="arrowRight" size={13} />
                </button>
              </div>
            </Panel>
          </aside>
        </div>

        <div className="dash-breakdowns">
          {approaching && (
            <Panel title="Approaching Breach" icon="clock">
              <div className="panel-body">
                <strong className="tnum">{approaching.value}</strong>
                <div className="kpi-note">{approaching.note}</div>
              </div>
            </Panel>
          )}
          <Panel title="Open by Priority" icon="activity">
            <div className="panel-body">
              {PRIORITIES.map((p) => (
                <MeterRow
                  key={p.value}
                  label={p.label}
                  tone={`prio-${p.value}`}
                  value={data?.byPriority?.[p.value] || 0}
                  max={priorityMax}
                />
              ))}
            </div>
          </Panel>

          <Panel title="Open by Category" icon="folder">
            <div className="panel-body">
              {categoryRows.map((r) => (
                <MeterRow
                  key={r.name}
                  label={r.name}
                  icon={CATEGORY_ICONS[r.name]}
                  value={r.count}
                  max={categoryMax}
                />
              ))}
            </div>
          </Panel>
          <Panel title="Open by Group" icon="groups">
            <div className="panel-body">
              {groupEntries.length === 0 ? (
                <p className="muted small">No active groups.</p>
              ) : (
                <div className="meter-scroll">
                  {groupEntries.map(([name, count]) => (
                    <MeterRow key={name} label={name} value={Number(count)} max={groupMax} />
                  ))}
                </div>
              )}
            </div>
          </Panel>

          <Panel
            title="Agent Workload"
            icon="agents"
            action={<span className="panel-note">Open · new + in progress</span>}
          >
            <div className="panel-body is-flush">
              {ticketsPerAgent.length === 0 ? (
                <EmptyState icon="◇" title="No active agents" hint="Add agents under Administration." />
              ) : (
                <div className="agent-list">
                  {ticketsPerAgent.map((a) => (
                    <div key={a.agentId} className="agent-row">
                      <Avatar name={a.name} size={28} />
                      <div className="agent-name">
                        <strong>{a.name}</strong>
                        <small className="muted">
                          {a.assignmentGroup || 'No group'} · L{a.skillLevel}
                          {a.isAvailable === false ? ' · Unavailable' : ''}
                        </small>
                      </div>
                      <div className="agent-load">
                        <span className="meter-track" style={{ width: 64 }} title={`${a.openTickets} open`}>
                          <span className="meter-fill" style={{ width: `${(a.openTickets / agentMax) * 100}%` }} />
                        </span>
                        <span className={`workload-pill ${a.openTickets > 10 ? 'hot' : ''}`}>{a.openTickets}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}
