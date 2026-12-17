import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { INTAKE_STATES, intakeItemView } from '../intakeReviewView.js';
import { ErrorState, Field, Spinner, useToast } from './ui.jsx';
import { usePageRefresh } from '../usePageRefresh.js';

export default function IntakeReview() {
  const [state, setState] = useState('pending');
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState({});
  const [toast, toastNode] = useToast();
  const load = useCallback(async () => {
    setError('');
    try { setRows(await api.intakeReviews(state)); }
    catch (e) { setError(e.message); }
  }, [state]);
  useEffect(() => { setRows(null); load(); }, [load]);
  usePageRefresh(load, ['/email-triage/reviews']);
  async function resolve(row, choice) {
    setBusy(true);
    try {
      const result = await api.resolveIntakeReview(row.id, { choice, note: notes[row.id] || '' });
      toast(result.ticketNumber ? `Released as ${result.ticketNumber}` : 'Marked as non-support');
      await load();
    } catch (e) { toast(e.message, 'error'); }
    finally { setBusy(false); }
  }
  async function exportLabels() {
    setBusy(true);
    try {
      const examples = await api.intakeReviewLabels();
      const url = URL.createObjectURL(new Blob([JSON.stringify(examples, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a'); link.href = url; link.download = 'reviewed-intake-examples.json'; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast(`Exported ${examples.length} reviewed examples`);
    } catch (e) { toast(e.message, 'error'); }
    finally { setBusy(false); }
  }
  async function download(row, attachment) {
    try { await api.downloadReviewAttachment(row.id, attachment.index, attachment.filename); }
    catch (e) { toast(e.message, 'error'); }
  }
  return <section className="card">
    <div className="card-head"><div><h2>Intake review</h2><span className="muted small">Review uncertain mail and recover excluded messages</span></div></div>
    <div className="card-body review-list">
      <div className="review-tools">
      <Field label="Messages"><select value={state} disabled={busy} onChange={e => setState(e.target.value)}>
        {INTAKE_STATES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></Field>
      <button className="btn btn-ghost btn-sm" disabled={busy} onClick={load}>Refresh intake</button>
      <button className="btn btn-ghost btn-sm" disabled={busy} onClick={exportLabels}>Export reviewed examples</button>
      </div>
      <p className="muted small">Held messages have no ticket, assigned agent or SLA. Releasing a message runs normal ticket routing. Showing the oldest 100 messages in this list.</p>
      {error ? <ErrorState message={error} onRetry={load} /> : !rows ? <Spinner label="Loading intake messages…" /> : rows.length === 0 ? <p className="muted">No messages in this list.</p> : rows.map(row => {
        const view = intakeItemView(row);
        return <article className="card" key={row.id}>
          <div className="card-head"><div><h3>{view.title}</h3><span className="muted small">{row.sender} · {view.when}</span></div></div>
          <div className="card-body review-layout">
            <div>
            <p>{view.reason}</p>
            <details open><summary>Sender-written message</summary><p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{row.text || '(No fresh text)'}</p></details>
            {row.quotedText && <details><summary>Quoted history (context)</summary><p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{row.quotedText}</p></details>}
            {(row.attachments || []).length > 0 && <div><strong>Attachments</strong><ul>{row.attachments.map(file => <li key={file.index}>
              <button className="btn-link" onClick={() => download(row, file)}>{file.filename}</button>
            </li>)}</ul></div>}
            {row.attachmentNotice && !row.attachments?.length && <p className="muted small">The source email contains attachments. They must be recovered before releasing this message.</p>}
            {(row.rejectedAttachments || []).map(file => <p className="muted small" key={file.filename}>{file.filename}: {file.reason}. The original remains in the mailbox.</p>)}
            </div>
            <div className="review-decision">
            {view.ticketLink ? <a href={view.ticketLink}>Open ticket</a> : <>
              <Field label="Review note (required)"><textarea rows={2} maxLength={500} value={notes[row.id] || ''} disabled={busy}
                onChange={e => setNotes(current => ({ ...current, [row.id]: e.target.value }))} /></Field>
              <div className="btn-row">
                {view.canApprove && <button className="btn btn-primary btn-sm" disabled={busy || !notes[row.id]?.trim()} onClick={() => resolve(row, 'approve')}>Create ticket</button>}
                {view.canDismiss && <button className="btn btn-ghost btn-sm" disabled={busy || !notes[row.id]?.trim()} onClick={() => resolve(row, 'dismiss')}>Not a support request</button>}
              </div>
            </>}
            </div>
          </div>
        </article>;
      })}
      <p className="muted small">The examples export includes email text for evaluation. Corrections do not automatically change sender rules or train the model.</p>
    </div>{toastNode}
  </section>;
}
