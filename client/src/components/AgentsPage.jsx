import { useCallback, useEffect, useState } from 'react';
import { api, peekRead } from '../api.js';
import { usePageRefresh } from '../usePageRefresh.js';
import {
  Spinner, ErrorState, EmptyState, Avatar, Modal, ConfirmDialog,
  Field, Icon, usePopover, useToast, fmtDateTime, timeAgo,
} from './ui.jsx';
import { availabilityStateOf, stateMeta } from '../poolView.js';
import { AVAILABILITY_STATES, timelineRows, historySummary } from '../availabilityHistoryView.js';

const SKILL_LABELS = { 1: 'Junior', 2: 'Standard', 3: 'Senior' };
const SKILL_SHORT  = { 1: 'L1', 2: 'L2', 3: 'L3' };

/**
 * The per-agent availability state cell (admin).
 *
 * A presence change only: online / unavailable / offline through the
 * availability-state API. No ticket is reassigned by it — automatic
 * assignment simply stops (or resumes) picking the agent, and tickets keep
 * their owner. The disruptive hand-on flows stay with Deactivate, which says
 * so explicitly.
 */
function AvailabilityStateCell({ agent, isSelf, busy, onSet }) {
  const { open, toggle, close, anchorProps } = usePopover();
  const state = availabilityStateOf(agent);
  const meta = stateMeta(state);

  function pick(next) {
    close();
    if (next !== state) onSet(agent, next);
  }

  return (
    <div {...anchorProps} className="state-cell popover-anchor" style={{ position: 'relative' }}>
      <button
        type="button"
        className={`availability-btn ${state === 'online' ? 'is-on' : 'is-off'}`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        onClick={toggle}
        title={meta.hint}
      >
        <span className="availability-dot" aria-hidden="true" />
        <span className="availability-text"><strong>{meta.label}</strong></span>
        <Icon name="chevronDown" size={13} className="availability-caret" />
      </button>
      {open && (
        <div className="menu" role="menu" aria-label={`Availability for ${agent.name}`}>
          {['online', 'unavailable', 'offline'].map((s) => {
            const m = stateMeta(s);
            const disabled = s === 'offline' && isSelf;
            return (
              <button
                key={s}
                type="button"
                role="menuitemradio"
                aria-checked={state === s}
                className={`menu-item ${state === s ? 'is-selected' : ''}`}
                disabled={disabled}
                title={disabled ? 'You cannot take your own account offline.' : m.hint}
                onClick={() => pick(s)}
              >
                <span className={`availability-dot ${m.dot}`} aria-hidden="true" />
                <span>{m.label}</span>
                {state === s && <Icon name="check" size={14} className="menu-check" />}
              </button>
            );
          })}
          <div className="menu-foot">
            A presence change only — nobody's tickets move.
          </div>
        </div>
      )}
    </div>
  );
}

export default function AgentsPage({ me }) {
  const [agents, setAgents] = useState(() => peekRead('/agents')?.agents ?? null);
  const [teams, setTeams] = useState(() => peekRead('/agents')?.teams ?? []);
  const [workload, setWorkload] = useState({}); // agentId -> {new, inProgress}
  const [error, setError] = useState('');
  const [editorAgent, setEditorAgent] = useState(null);
  const [permissionAgent, setPermissionAgent] = useState(null);
  const [permissionCatalog, setPermissionCatalog] = useState(() => peekRead('/agents')?.permissionCatalog ?? []);
  const [confirmDeactivate, setConfirmDeactivate] = useState(null);
  const [busyAgentId, setBusyAgentId] = useState(null);
  const [dataVersion, setDataVersion] = useState(0);
  const [showToast, toastNode] = useToast();

  const load = useCallback(async () => {
    setError('');
    try {
      const a = await api.agents();
      setAgents(a.agents);
      setTeams(a.teams);
      setPermissionCatalog(a.permissionCatalog ?? []);
      setDataVersion((v) => v + 1);
      setWorkload(Object.fromEntries(a.agents.map(agent => [agent.id, {
        total: agent.openWorkload, new: agent.newTickets, inProgress: agent.inProgressTickets,
      }])));

    } catch (e) {
      setError(e.message);
    }
  }, []);

  usePageRefresh(load, ['/agents']);

  useEffect(() => { load(); }, [load]);

  async function setAgentState(agent, state) {
    setBusyAgentId(agent.id);
    try {
      await api.setAvailabilityState({ state, agentId: agent.id });
      showToast(`${agent.name} is now ${stateMeta(state).label.toLowerCase()}`);
      await load();
    } catch (e) {
      showToast(e.message, 'error');
    } finally {
      setBusyAgentId(null);
    }
  }

  async function setActive(agent, nextActive) {
    if (!nextActive) { setConfirmDeactivate(agent); return; }
    try {
      await api.updateAgent(agent.id, { isActive: true });
      showToast(`${agent.name} activated`);
      await load();
    } catch (e) { showToast(e.message, 'error'); }
  }

  async function changeRole(agent, nextRole) {
    try {
      await api.updateAgent(agent.id, { role: nextRole });
      showToast(`${agent.name} is now ${nextRole.toUpperCase()}`);
      await load();
    } catch (e) { showToast(e.message, 'error'); }
  }

  if (error) return <div className="page"><ErrorState message={error} onRetry={load} /></div>;
  if (!agents) return <div className="page"><Spinner label="Loading agents…" /></div>;

  const teamName = (id) => teams.find((t) => t.id === id)?.name || 'No group';

  // Aggregate stats
  const total = agents.length;
  const active = agents.filter((a) => a.isActive).length;
  const available = agents.filter((a) => a.isActive && a.isAvailable).length;
  const totalOpen = Object.values(workload).reduce((s, w) => s + (w.total || 0), 0);

  return (
    <div className="page">
      <div className="page-actions">
        <button className="btn btn-primary" onClick={() => setEditorAgent('new')}>New agent</button>
      </div>

      <div className="stat-strip" style={{ marginBottom: 18 }}>
        <div className="stat-strip-cell">
          <div className="stat-strip-label"><span className="stat-strip-dot is-primary" />Accounts</div>
          <div className="stat-strip-value tnum">{active}<span className="muted small" style={{ marginLeft: 6 }}>/ {total}</span></div>
          <div className="stat-strip-sub">Active</div>
        </div>
        <div className="stat-strip-cell">
          <div className="stat-strip-label"><span className="stat-strip-dot is-success" />Available</div>
          <div className="stat-strip-value tnum">{available}</div>
          <div className="stat-strip-sub">Accepting new work</div>
        </div>
        <div className="stat-strip-cell">
          <div className="stat-strip-label"><span className="stat-strip-dot is-warn" />Open workload</div>
          <div className="stat-strip-value tnum">{totalOpen}</div>
          <div className="stat-strip-sub">Across team</div>
        </div>
      </div>

      {agents.length === 0 ? (
        <EmptyState
          icon="◇"
          title="No agents yet"
          hint="Create the first agent to start routing tickets."
          action={<button className="btn btn-primary" onClick={() => setEditorAgent('new')}>New agent</button>}
        />
      ) : (
        <div className="table-wrap agents-table table-stack">
          <table className="table">
            <thead>
              <tr>
                <th>Agent</th>
                <th>Role</th>
                <th>Team</th>
                <th>Skill</th>
                <th>Availability</th>
                <th>Workload</th>
                <th style={{ width: 1 }}></th>
              </tr>
            </thead>
            <tbody>
              {agents.map((a) => {
                const w = workload[a.id] || { total: a.openWorkload || 0, new: 0, inProgress: 0 };
                const hasSplit = w.new || w.inProgress;
                return (
                  <tr key={a.id} className={a.isActive ? '' : 'row-inactive'}>
                    <td data-label="Agent">
                      <span className="cell-agent">
                        <Avatar name={a.name} size={26} />
                        <span style={{ minWidth: 0 }}>
                          <strong>{a.name}</strong>
                          <div className="muted small mono-sm" style={{ marginTop: 1, maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.email}</div>
                        </span>
                        {me && a.id === me.id && <span className="chip chip-you" style={{ marginLeft: 6 }}>you</span>}
                      </span>
                    </td>
                    <td data-label="Role"><span className={`chip chip-role-${a.role}`}>{String(a.role || '').toUpperCase()}</span></td>
                    <td data-label="Team">
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
                        {a.assignmentGroup
                          ? <span className="chip chip-primary">{a.assignmentGroup}</span>
                          : <span className="chip chip-off">Triage</span>}
                        {(a.memberships || [])
                          .filter((m) => m.teamName !== a.assignmentGroup)
                          .map((m) => (
                            <span key={m.teamId} className="chip chip-supporting" title="Supporting member">
                              {m.teamName}{m.isLead ? ' ★' : ''}
                            </span>
                          ))}
                      </div>
                    </td>
                    <td data-label="Skill"><span className={`chip chip-skill-${a.skillLevel}`}>{SKILL_SHORT[a.skillLevel]} · {SKILL_LABELS[a.skillLevel]}</span></td>
                    <td data-label="Availability">
                      <AvailabilityStateCell
                        agent={a}
                        isSelf={me && a.id === me.id}
                        busy={busyAgentId === a.id}
                        onSet={setAgentState}
                      />
                    </td>
                    <td className="cell-workload" data-label="Workload">
                      {a.isActive ? (
                        hasSplit ? (
                          <WorkloadSplit newCount={w.new} inProgressCount={w.inProgress} total={w.total} />
                        ) : (
                          <span className="cell-agent" style={{ gap: 8 }}>
                            <span className={`workload-pill ${w.total > 10 ? 'hot' : ''}`}>{w.total}</span>
                            <span className="muted small">open</span>
                          </span>
                        )
                      ) : (
                        <span className="chip chip-off">Inactive</span>
                      )}
                    </td>
                    <td className="nowrap table-actions" style={{ textAlign: 'right' }}>
                      <button className="btn btn-ghost btn-sm" onClick={() => setEditorAgent(a)}>Edit</button>
                      {a.role === 'agent' && permissionCatalog.length > 0 && (
                        <button className="btn btn-ghost btn-sm" onClick={() => setPermissionAgent(a)}>Permissions</button>
                      )}
                      {me && a.id !== me.id && (
                        <>
                          <button
                            className="btn btn-ghost btn-sm"
                            onClick={() => changeRole(a, a.role === 'admin' ? 'agent' : 'admin')}
                          >
                            {a.role === 'admin' ? 'Demote' : 'Promote'}
                          </button>
                          <button
                            className="btn btn-ghost btn-sm"
                            onClick={() => setActive(a, !a.isActive)}
                          >
                            {a.isActive ? 'Deactivate' : 'Activate'}
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {agents.length > 0 && (
        <AvailabilityTimeline agents={agents} dataVersion={dataVersion} />
      )}

      {(editorAgent === 'new' || editorAgent) && editorAgent !== null && (
        <AgentEditor
          agent={editorAgent === 'new' ? null : editorAgent}
          teams={teams}
          onClose={() => setEditorAgent(null)}
          onSaved={async (msg) => {
            setEditorAgent(null);
            showToast(msg);
            await load();
          }}
        />
      )}

      {permissionAgent && (
        <AgentPermissions
          agent={permissionAgent}
          catalog={permissionCatalog}
          onClose={() => setPermissionAgent(null)}
          onSaved={async () => {
            setPermissionAgent(null);
            showToast('Permissions saved.');
            await load();
          }}
        />
      )}

      {confirmDeactivate && (
        <ConfirmDialog
          title={`Deactivate ${confirmDeactivate.name}?`}
          message="Their open tickets will be reassigned. The account cannot sign in."
          confirmLabel="Deactivate"
          danger
          onCancel={() => setConfirmDeactivate(null)}
          onConfirm={async () => {
            try {
              await api.updateAgent(confirmDeactivate.id, { isActive: false });
              setConfirmDeactivate(null);
              showToast(`${confirmDeactivate.name} deactivated`);
              await load();
            } catch (e) {
              setConfirmDeactivate(null);
              showToast(e.message, 'error');
            }
          }}
        />
      )}

      {toastNode}
    </div>
  );
}

function AgentPermissions({ agent, catalog, onClose, onSaved }) {
  const expected = agent.permissions ?? [];
  const [selected, setSelected] = useState(() => new Set(expected));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const groups = [...new Set(catalog.map(permission => permission.group))];
  const changed = selected.size !== expected.length || expected.some(key => !selected.has(key));

  async function save(event) {
    event.preventDefault();
    if (busy || !changed) return;
    setBusy(true);
    setError('');
    try {
      await api.setAgentPermissions(agent.id, expected, [...selected]);
      await onSaved();
    } catch (failure) {
      setError(failure.message);
      setBusy(false);
    }
  }

  return (
    <Modal title={`Permissions for ${agent.name}`} onClose={busy ? undefined : onClose} width={520}>
      <form onSubmit={save} className="agent-permissions-form">
        {groups.map(group => (
          <fieldset key={group} disabled={busy}>
            <legend>{group}</legend>
            {catalog.filter(permission => permission.group === group).map(({ key, label, description }) => (
              <label key={key} className="agent-permission-option">
                <input type="checkbox" checked={selected.has(key)} onChange={(event) => {
                  const checked = event.target.checked;
                  setSelected(current => {
                    const next = new Set(current);
                    if (checked) next.add(key);
                    else next.delete(key);
                    return next;
                  });
                }} />
                <span><strong>{label}</strong><small className="muted">{description}</small></span>
              </label>
            ))}
          </fieldset>
        ))}
        {error && <p role="alert">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !changed}>{busy ? 'Saving…' : 'Save permissions'}</button>
        </div>
      </form>
    </Modal>
  );
}

function WorkloadSplit({ newCount, inProgressCount, total }) {
  const newPct = total > 0 ? (newCount / total) * 100 : 0;
  return (
    <div className="workload-split">
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--muted)' }}>
        <span><span style={{ color: 'var(--primary-2)' }}>●</span> NEW {newCount}</span>
        <span><span style={{ color: 'var(--warning)' }}>●</span> IN PROGRESS {inProgressCount}</span>
      </div>
      <div className="bar-track" style={{ height: 4 }}>
        <div className="bar-fill" style={{ width: `${newPct}%`, background: 'var(--primary)' }} />
      </div>
    </div>
  );
}

/**
 * Agent Unavailability Timeline (admin): the persistent history of
 * availability state changes — online / unavailable / offline — as recorded
 * by the backend on every real transition. A specific agent's timeline, or
 * the admin-wide feed with a state filter. The currently open period is
 * marked Ongoing and its duration runs live.
 */
function AvailabilityTimeline({ agents, dataVersion }) {
  const [agentId, setAgentId] = useState('all');
  const [stateFilter, setStateFilter] = useState('');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    const fetchPromise = agentId === 'all'
      ? api.availabilityHistory({ state: stateFilter, pageSize: 100 })
      : api.agentAvailabilityHistory(agentId);
    fetchPromise
      .then((d) => { if (!cancelled) { setData(d); setLoading(false); } })
      .catch((e) => { if (!cancelled) { setError(e.message); setLoading(false); } });
    return () => { cancelled = true; };
  }, [agentId, stateFilter, reloadTick, dataVersion]);

  const rows = timelineRows(data ? data.periods || [] : []);
  const wide = agentId === 'all';
  const selected = !wide && data ? data.agent : null;
  const now = Date.now();

  return (
    <section className="card avail-timeline" aria-label="Availability timeline">
      <div className="card-head">
        <h2>Availability timeline</h2>
        <span className="muted">Every availability change, recorded when it happened.</span>
        <div className="avail-timeline-controls">
          <select
            value={agentId}
            onChange={(e) => setAgentId(e.target.value)}
            aria-label="Agent"
          >
            <option value="all">All agents</option>
            {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          <select
            value={stateFilter}
            onChange={(e) => setStateFilter(e.target.value)}
            aria-label="State filter"
            disabled={!wide}
            title={wide ? undefined : 'Pick “All agents” to filter by state'}
          >
            <option value="">All states</option>
            {AVAILABILITY_STATES.map((s) => <option key={s} value={s}>{stateMeta(s).label}</option>)}
          </select>
          <button className="btn btn-ghost btn-sm" onClick={() => setReloadTick((t) => t + 1)}>Refresh</button>
        </div>
      </div>

      {loading && <Spinner label="Loading timeline…" />}

      {!loading && error && (
        <ErrorState message={error} onRetry={() => setReloadTick((t) => t + 1)} />
      )}

      {!loading && !error && selected && (
        <p className="avail-timeline-summary">
          <span className={`availability-dot ${stateMeta(selected.availabilityState).dot}`} aria-hidden="true" />
          Currently <strong>{stateMeta(selected.availabilityState).label.toLowerCase()}</strong>
          <span className="muted">· {historySummary(selected, data.periods, now).split('· ')[1]}</span>
        </p>
      )}

      {!loading && !error && rows.length === 0 && (
        <EmptyState
          icon="◷"
          title="No availability changes recorded yet"
          hint="Timeline entries appear the first time an availability state changes — online, unavailable, or offline."
        />
      )}

      {!loading && !error && rows.length > 0 && (
        <div className="table-wrap table-stack">
          <table className="table">
            <thead>
              <tr>
                {wide && <th>Agent</th>}
                <th>Transition</th>
                <th>Started</th>
                <th>Ended</th>
                <th>Duration</th>
                <th>By</th>
                <th>Source</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key} className={r.isOpen ? 'avail-row-open' : ''}>
                  {wide && <td data-label="Agent"><strong>{r.agent}</strong></td>}
                  <td data-label="Transition">
                    <span className="cell-agent" style={{ gap: 8 }}>
                      <span className={`availability-dot ${r.meta.dot}`} aria-hidden="true" />
                      <span>{r.transition}</span>
                    </span>
                    {r.isOpen && <span className="chip chip-open">Ongoing</span>}
                    {r.note && <div className="muted small" style={{ marginTop: 2, maxWidth: 320 }}>{r.note}</div>}
                  </td>
                  <td className="nowrap" data-label="Started">{r.started}</td>
                  <td className="nowrap" data-label="Ended">{r.isOpen ? <span className="muted">—</span> : r.ended}</td>
                  <td className="nowrap tnum" data-label="Duration">{r.isOpen ? `${r.duration} so far` : r.duration}</td>
                  <td data-label="By">{r.actor}</td>
                  <td data-label="Source"><span className={`chip chip-source-${r.source.toLowerCase()}`}>{r.source}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {!loading && !error && rows.length > 0 && wide && data.total > rows.length && (
        <p className="muted small" style={{ margin: '8px 4px 0' }}>
          Showing the {rows.length} most recent of {data.total} recorded periods.
        </p>
      )}
    </section>
  );
}

function AgentEditor({ agent, teams, onClose, onSaved }) {
  const editing = Boolean(agent);
  // Derive supporting teams directly from props every render, never stale.
  const supportingTeams = editing
    ? (agent.memberships || []).filter(
        (m) => m.teamKey !== (teams.find((t) => t.id === agent.teamId) || {}).key
      ).map((m) => m.teamKey)
    : [];
  const [form, setForm] = useState({
    name: agent?.name || '',
    email: agent?.email || '',
    password: '',
    teamKey: teams.find((t) => t.id === agent?.teamId)?.key || '',
    skillLevel: agent?.skillLevel || 2,
    role: agent?.role || 'agent',
  });
  const [addingTeamKey, setAddingTeamKey] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  // Teams not already selected as primary or supporting.
  const availableTeams = teams.filter(
    (t) => t.key !== form.teamKey && !supportingTeams.includes(t.key)
  );

  async function addSupportingTeam() {
    if (!addingTeamKey || !editing) return;
    setBusy(true);
    setError('');
    try {
      const team = teams.find((t) => t.key === addingTeamKey);
      await api.addAgentMembership(agent.id, team.id);
      setAddingTeamKey('');
      onSaved(`Added to ${team.name}`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function removeSupportingTeam(teamKey) {
    if (!editing) return;
    setBusy(true);
    setError('');
    try {
      const team = teams.find((t) => t.key === teamKey);
      await api.removeAgentMembership(agent.id, team.id);
      onSaved(`Removed from ${team.name}`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      if (editing) {
        const patchBody = {
          name: form.name,
          teamKey: form.teamKey || null,
          skillLevel: Number(form.skillLevel),
          role: form.role,
        };
        if (changingPassword && form.password) patchBody.password = form.password;
        await api.updateAgent(agent.id, patchBody);
        onSaved(`${form.name} updated`);
      } else {
        await api.createAgent({
          name: form.name,
          email: form.email,
          password: form.password,
          teamKey: form.teamKey || null,
          skillLevel: Number(form.skillLevel),
          role: form.role,
        });
        onSaved(`${form.name} added to the desk`);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={editing ? `Edit ${agent.name}` : 'New agent'} onClose={onClose} width={520}>
      <form onSubmit={handleSubmit} autoComplete="off">
        {error && <div className="callout callout-error">{error}</div>}
        <Field label="Full name" required>
          <input name="agent-name" autoComplete="off" value={form.name} onChange={set('name')} required autoFocus />
        </Field>
        {!editing && (
          <>
            <Field label="Email" required hint="Used to sign in to this portal">
              <input type="email" name="agent-email" autoComplete="off" value={form.email} onChange={set('email')} required placeholder="name@yourcompany.com" />
            </Field>
            <Field label="Initial password" required hint="Minimum 8 characters — they can change it later">
              <input type="password" name="agent-initial-password" autoComplete="new-password" value={form.password} onChange={set('password')} minLength={8} required />
            </Field>
          </>
        )}
        {editing && (
          changingPassword ? (
            <Field label="New password" required hint="Minimum 8 characters. They can change it again after signing in.">
              <input
                type="password"
                name="agent-new-password"
                autoComplete="new-password"
                value={form.password}
                onChange={set('password')}
                minLength={8}
                required
                autoFocus
              />
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ marginTop: 6 }}
                onClick={() => { setChangingPassword(false); setForm((f) => ({ ...f, password: '' })); }}
              >
                Keep the current password
              </button>
            </Field>
          ) : (
            <Field label="Password" hint="Unchanged unless you set a new one.">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setChangingPassword(true)}>
                Set a new password
              </button>
            </Field>
          )
        )}
        <div className="form-grid-2">
          <Field label="Primary group" hint="The agent's main assignment group">
            <select value={form.teamKey} onChange={set('teamKey')}>
              <option value="">Triage (no group)</option>
              {teams.map((t) => <option key={t.key} value={t.key}>{t.name}</option>)}
            </select>
          </Field>
          <Field label="Skill level" hint="Drives eligibility in the assignment engine">
            <select value={form.skillLevel} onChange={set('skillLevel')}>
              <option value="1">L1 · {SKILL_LABELS[1]}</option>
              <option value="2">L2 · {SKILL_LABELS[2]}</option>
              <option value="3">L3 · {SKILL_LABELS[3]}</option>
            </select>
          </Field>
        </div>

        {editing && (
          <Field label="Supporting groups" hint="Up to 3 groups total including the primary. Supporting members receive only low/moderate priority tickets in these groups.">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {/* Current supporting groups */}
              {supportingTeams.length === 0 && (
                <span className="muted small">None yet</span>
              )}
              {supportingTeams.map((key) => {
                const t = teams.find((x) => x.key === key);
                return (
                  <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span className="chip chip-supporting">{t ? t.name : key}</span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => removeSupportingTeam(key)}
                      disabled={busy}
                      title="Remove from this group"
                    >
                      ✕
                    </button>
                  </div>
                );
              })}
              {/* Add new supporting group */}
              {(supportingTeams.length + (form.teamKey ? 1 : 0)) < 3 ? (
                availableTeams.length > 0 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 }}>
                    <select
                      value={addingTeamKey}
                      onChange={(e) => setAddingTeamKey(e.target.value)}
                      style={{ flex: 1 }}
                    >
                      <option value="">Select a group…</option>
                      {availableTeams.map((t) => <option key={t.key} value={t.key}>{t.name}</option>)}
                    </select>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={addSupportingTeam}
                      disabled={busy || !addingTeamKey}
                    >
                      Add
                    </button>
                  </div>
                )
              ) : availableTeams.length > 0 ? (
                <span className="muted small">Max groups reached (3/3)</span>
              ) : (
                <span className="muted small">No other groups available</span>
              )}
            </div>
          </Field>
        )}

        <Field label="Role" hint="USER cannot be assigned tickets. ADMIN can manage users.">
          <select value={form.role} onChange={set('role')}>
            <option value="user">User</option>
            <option value="agent">Agent</option>
            <option value="admin">Administrator</option>
          </select>
        </Field>
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Saving…' : editing ? 'Save changes' : 'Create agent'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
