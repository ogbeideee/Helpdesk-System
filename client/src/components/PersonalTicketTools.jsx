import { useState } from 'react';
import { Icon } from './ui.jsx';

const metrics = [
  { field: 'new', label: 'New', icon: 'inbox', tone: 'new', status: 'NEW' },
  { field: 'inProgress', label: 'In Progress', icon: 'clock', tone: 'progress', status: 'IN_PROGRESS' },
  { field: 'needsResponse', label: 'Needs Response', icon: 'mail', tone: 'unassigned', view: 'needs-response' },
  { field: 'dueSoon', label: 'SLA Due Soon', icon: 'activity', tone: 'warn', view: 'sla-due-soon' },
];

export function PersonalTicketOverview({ counts, filters, onFilter }) {
  return (
    <section className="panel personal-ticket-overview">
      <header className="panel-head"><h2>My queue overview</h2></header>
      <div className="panel-body kpi-row">
        {metrics.map(({ field, label, icon, tone, status, view }) => {
          const active = view ? filters.view === view : filters.status === status;
          return (
            <button key={field} type="button" className={`kpi-card kpi-variant-tile kpi-${tone}`}
              aria-pressed={active} onClick={() => onFilter(active ? {} : view ? { view } : { status })}>
              <span className="kpi-head">{label}<Icon name={icon} size={15} /></span>
              <strong className="kpi-value tnum">{counts?.[field] ?? '—'}</strong>
            </button>
          );
        })}
      </div>
    </section>
  );
}

export function SavedTicketViews({ agentId, filters, sort, onApply }) {
  const storageKey = `td_personal_ticket_views:${agentId}`;
  const [views, setViews] = useState(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(storageKey));
      return Array.isArray(stored) ? stored.filter((view) => typeof view?.name === 'string' && view.filters && view.sort) : [];
    } catch { return []; }
  });
  const [selected, setSelected] = useState('');
  const [name, setName] = useState('');
  const [message, setMessage] = useState('');

  function persist(next) {
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
      setViews(next);
      return true;
    } catch {
      setMessage('This browser could not save your views.');
      return false;
    }
  }

  function save(event) {
    event.preventDefault();
    const label = name.trim();
    if (!label) return;
    if (views.some((view) => view.name.toLowerCase() === label.toLowerCase())) {
      setMessage('A view with that name already exists.');
      return;
    }
    if (persist([...views, { name: label, filters, sort }])) {
      setSelected(label);
      setName('');
      setMessage(`Saved ${label}.`);
    }
  }

  return (
    <section className="panel saved-ticket-views">
      <header className="panel-head"><h2>Saved views</h2></header>
      <div className="panel-body saved-ticket-controls">
        <label className="mini-field">
          <span>Open a view</span>
          <select value={selected} onChange={(event) => setSelected(event.target.value)}>
            <option value="">Select a saved view</option>
            {views.map((view) => <option key={view.name}>{view.name}</option>)}
          </select>
        </label>
        <button type="button" className="btn btn-secondary btn-sm" disabled={!selected} onClick={() => {
          const view = views.find((item) => item.name === selected);
          if (view) onApply(view.filters, view.sort);
        }}>Open view</button>
        <button type="button" className="btn btn-ghost btn-sm" disabled={!selected} onClick={() => {
          if (persist(views.filter((view) => view.name !== selected))) {
            setMessage(`Deleted ${selected}.`);
            setSelected('');
          }
        }}>Delete view</button>
        <form onSubmit={save}>
          <label className="mini-field">
            <span>View name</span>
            <input value={name} onChange={(event) => setName(event.target.value)} maxLength={50} required />
          </label>
          <button className="btn btn-secondary btn-sm" type="submit">Save current view</button>
        </form>
        {message && <p role="status" className="small muted">{message}</p>}
      </div>
    </section>
  );
}
