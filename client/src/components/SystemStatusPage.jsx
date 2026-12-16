import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { ErrorState, Icon, fmtDateTime } from './ui.jsx';

const states = {
  operational: 'Operational',
  degraded: 'Degraded',
  unavailable: 'Unavailable',
  waiting: 'Awaiting activity',
  disabled: 'Disabled',
};

export default function SystemStatusPage() {
  const [snapshot, setSnapshot] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const refresh = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setSnapshot(await api.systemStatus());
    } catch {
      setError('System status could not be checked.');
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { refresh(); }, [refresh]);

  return (
    <div className="page">
      <section className="panel">
        <header className="panel-head">
          <h2><Icon name="activity" size={16} /> Dependency health</h2>
          <button type="button" className="btn btn-secondary btn-sm" disabled={loading} onClick={refresh}>
            {loading ? 'Checking…' : 'Refresh'}
          </button>
        </header>
        <div className="panel-body" aria-live="polite">
          {error ? <ErrorState message={error} onRetry={refresh} /> : snapshot && (
            <>
              <p className="muted small">Checked {fmtDateTime(snapshot.checkedAt)}</p>
              <ul className="system-checks">
                {snapshot.checks.map((check) => (
                  <li key={check.id}>
                    <div>
                      <strong>{check.label}</strong>
                      {(check.detail || check.observedAt) && (
                        <p className="muted small">
                          {check.detail}{check.observedAt && ` · ${fmtDateTime(check.observedAt)}`}
                        </p>
                      )}
                    </div>
                    <span className={`system-check-state is-${check.state}`}>{states[check.state]}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
