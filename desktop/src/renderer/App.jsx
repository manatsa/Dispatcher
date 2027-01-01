import React, { useState, useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import Dashboard from './Dashboard.jsx';

const api = window.dispatcher;

const STATE = {
  pass: { mark: '✓', label: 'holds', cls: 'pass' },
  fail: { mark: '✗', label: 'broken', cls: 'fail' },
  ask: { mark: '?', label: 'needs a look', cls: 'ask' },
  skip: { mark: '–', label: 'skipped', cls: 'skip' },
};

function Row({ row }) {
  const [open, setOpen] = useState(false);
  const s = STATE[row.state] ?? STATE.ask;
  const ev = row.evidence ?? [];
  return (
    <div className={`row ${s.cls}`}>
      <button className="row-head" onClick={() => setOpen((o) => !o)}>
        <span className="mark">{s.mark}</span>
        <span className="title">{row.title ?? row.id}</span>
        <span className="state">{s.label}</span>
      </button>
      {open && ev.length > 0 && (
        <ul className="evidence">
          {ev.map((e, i) => (
            <li key={i}>{e.what}{e.file && <code> {e.file}{e.line ? `:${e.line}` : ''}</code>}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Setup({ folder, onDone }) {
  const [plan, setPlan] = useState(null);
  const [busy, setBusy] = useState(false);
  const [applied, setApplied] = useState(null);
  const [error, setError] = useState(null);

  async function preview() {
    setBusy(true); setError(null);
    try { setPlan(await api.setupPlan(folder)); } catch (e) { setError(String(e.message ?? e)); } finally { setBusy(false); }
  }
  async function apply() {
    setBusy(true); setError(null);
    try { const r = await api.setupApply(folder); setApplied(r); setPlan(null); onDone?.(); } catch (e) { setError(String(e.message ?? e)); } finally { setBusy(false); }
  }

  if (applied) {
    return (
      <div className="setup done">
        <p><strong>{applied.done.length}</strong> new file{applied.done.length === 1 ? '' : 's'} added. Nothing changed or committed.</p>
        {applied.done.length > 0 && <ul className="files">{applied.done.map((f) => <li key={f.file}><code>{f.file}</code></li>)}</ul>}
        <p className="muted">Rows that pass: {applied.before} before, {applied.after} of {applied.total} now.</p>
      </div>
    );
  }
  return (
    <div className="setup">
      {error && <p className="error">{error}</p>}
      {!plan && <button className="pick" onClick={preview} disabled={busy}>{busy ? 'Reading…' : 'Set it up'}</button>}
      {plan && (
        <>
          <p>These new files would be added (nothing existing is changed or deleted):</p>
          <ul className="files">{plan.files.map((x) => <li key={x.file}><code>{x.file}</code> <span className="muted">— {x.why}</span></li>)}</ul>
          <div className="actions">
            <button className="pick" onClick={apply} disabled={busy}>{busy ? 'Adding…' : `Add ${plan.files.length} file${plan.files.length === 1 ? '' : 's'}`}</button>
            <button onClick={() => setPlan(null)} disabled={busy}>Cancel</button>
          </div>
        </>
      )}
    </div>
  );
}

function LookView({ folder }) {
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function run() {
    setBusy(true); setError(null);
    try { setResult(await api.audit(folder)); } catch (e) { setError(String(e.message ?? e)); setResult(null); } finally { setBusy(false); }
  }
  useEffect(() => { run(); }, [folder]);

  const rows = result?.rows ?? [];
  return (
    <div>
      {busy && <p className="muted">Checking…</p>}
      {error && <p className="error">{error}</p>}
      {result && (
        <>
          <div className="score"><strong>{result.met}</strong> of <strong>{rows.length}</strong> rows hold{result.meets && <span className="all-good"> · meets the standard</span>}</div>
          <div className="rows">{rows.map((r) => <Row key={r.id} row={r} />)}</div>
          {!result.meets && (
            <section className="setup-wrap"><h2>Missing building blocks</h2><Setup folder={folder} onDone={run} /></section>
          )}
        </>
      )}
    </div>
  );
}

function RunView({ folder, jobId }) {
  const [agents, setAgents] = useState(null);
  const [run, setRun] = useState(null);
  const [error, setError] = useState(null);
  const host = useRef(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => { setAgents(null); api.agents(folder).then(setAgents).catch((e) => setError(String(e.message ?? e))); }, [folder]);

  async function start(agentId) {
    setError(null);
    try {
      const r = await api.runJob(jobId, agentId);
      // If the view was torn down while the spawn was in flight, the cleanup effect never registered —
      // kill the session now so it doesn't linger holding the job's lock with no terminal.
      if (mounted.current) setRun(r); else api.runKill(r.id);
    } catch (e) { if (mounted.current) setError(String(e.message ?? e)); }
  }

  useEffect(() => {
    if (!run || !host.current) return;
    const css = getComputedStyle(document.documentElement);
    const term = new Terminal({ convertEol: false, fontSize: 12, fontFamily: 'Menlo, monospace', theme: { background: css.getPropertyValue('--bg').trim() || '#0f1511', foreground: css.getPropertyValue('--text').trim() || '#e9f3ec' } });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host.current);
    fit.fit();
    const offData = api.onRunData(({ id, text }) => { if (id === run.id) term.write(text); });
    const offExit = api.onRunExit(({ id, code }) => { if (id === run.id) term.write(`\r\n\x1b[2m[session ended, code ${code}]\x1b[0m\r\n`); });
    const onIn = term.onData((d) => api.runInput(run.id, d));
    const onResize = () => { try { fit.fit(); api.runResize(run.id, term.cols, term.rows); } catch {} };
    window.addEventListener('resize', onResize);
    onResize();
    term.focus();
    return () => { offData(); offExit(); onIn.dispose(); window.removeEventListener('resize', onResize); api.runKill(run.id); term.dispose(); };
  }, [run]);

  if (run) {
    return (
      <div className="run-tab">
        <div className="run-bar"><code>{run.command}</code><button onClick={() => setRun(null)}>Stop session</button></div>
        <div className="term" ref={host} />
      </div>
    );
  }
  return (
    <div className="run-pick">
      {error && <p className="error">{error}</p>}
      <p className="muted">Start an agent inside this job's own working copy. The job is held for the whole session — it takes no step, and can't be revived or re-budgeted, until the session ends. Only the agent you pick starts, and only now.</p>
      {!agents ? <p className="muted">…</p> : (
        <ul className="agent-list">
          {agents.map((a) => (
            <li key={a.id}>
              <button className={a.installed ? 'pick' : ''} disabled={!a.installed} onClick={() => start(a.id)}>{a.name}</button>
              {!a.installed && <span className="muted"> not installed ({a.command})</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function PaceView({ folder }) {
  const [p, setP] = useState(undefined);
  const [error, setError] = useState(null);
  useEffect(() => { setP(undefined); api.pace(folder).then(setP).catch((e) => setError(String(e.message ?? e))); }, [folder]);
  if (error) return <p className="error">{error}</p>;
  if (p === undefined) return <p className="muted">…</p>;
  if (p === null) return <p className="muted">No Git history to measure here.</p>;
  const skip = new Set(['branch', 'last', 'partial']);
  return (
    <div className="kv">
      <div><span>branch</span><code>{p.branch}</code></div>
      {Object.entries(p).filter(([k, v]) => !skip.has(k) && (typeof v === 'number' || typeof v === 'string')).map(([k, v]) => (
        <div key={k}><span>{k}</span><code>{typeof v === 'number' ? Math.round(v * 100) / 100 : v}</code></div>
      ))}
      {p.last && <div><span>last change</span><code>{new Date(p.last).toLocaleString()}</code></div>}
      {p.partial && <div><span>note</span><code>partial history</code></div>}
    </div>
  );
}

function GoalsView({ folder }) {
  const [g, setG] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { setG(null); api.goals(folder).then(setG).catch((e) => setError(String(e.message ?? e))); }, [folder]);
  if (error) return <p className="error">{error}</p>;
  if (!g) return <p className="muted">…</p>;
  if (g.length === 0) return <p className="muted">No goals yet. Name their folder as "goals" in .dispatcher.json.</p>;
  return (
    <div className="cards">
      {g.map((x, i) => x.title ? (
        <div key={i} className="card-item">
          <strong>{x.title}</strong>{x.done && <span className="all-good"> · done</span>}
          <div className="muted">{[x.owner && `owner ${x.owner}`, x.branch && `branch ${x.branch}`, `${x.tries} ${x.tries === 1 ? 'try' : 'tries'}`].filter(Boolean).join(' · ')}</div>
        </div>
      ) : (
        <div key={i} className="card-item"><span className="mark" style={{ color: 'var(--fail)' }}>✗</span> {x.what ?? 'a goal could not be read'}{x.file && <code> {x.file}</code>}</div>
      ))}
    </div>
  );
}

// Register any coding CLI on the PATH as a worker. Writes ~/.dispatcher/workers.json via the engine, which
// validates every field; the CLIs already auto-detected are kept (seeded on first save so they don't vanish).
function AddCliDialog({ onClose, onAdded }) {
  const dlg = useRef(null);
  const [name, setName] = useState('');
  const [command, setCommand] = useState('');
  const [builder, setBuilder] = useState('run --auto {task}');
  const [reviewer, setReviewer] = useState('run --agent plan {task}');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  useEffect(() => { const d = dlg.current; if (d && !d.open) d.showModal(); }, []);
  const ok = name.trim() && command.trim() && builder.includes('{task}') && reviewer.includes('{task}');
  const save = async () => {
    setBusy(true); setErr(null);
    try { const r = await api.cliAdd({ name: name.trim(), command: command.trim(), builder, reviewer }); onAdded(r); onClose(); }
    catch (e) { setErr(String(e.message ?? e)); } finally { setBusy(false); }
  };
  return (
    <dialog className="modal newjob" ref={dlg} onClose={onClose} onCancel={(e) => { e.preventDefault(); onClose(); }}>
      <div className="newjob-head"><strong>Add a CLI</strong><button onClick={onClose}>✕</button></div>
      <p className="muted">Register a coding CLI on your PATH as a worker. Put <code>{'{task}'}</code> where the prompt goes. The reviewer should be a read-only mode. Saved to your <code>workers.json</code>; the CLIs Dispatcher already found are kept.</p>
      {err && <p className="error">{err}</p>}
      <label>Name <span className="muted">(small letters, digits, dashes)</span><input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-cli" /></label>
      <label>Command <span className="muted">(the program on your PATH)</span><input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="my-cli" /></label>
      <label>Builder command<input value={builder} onChange={(e) => setBuilder(e.target.value)} /></label>
      <label>Reviewer command <span className="muted">(read-only)</span><input value={reviewer} onChange={(e) => setReviewer(e.target.value)} /></label>
      <button className="pick" disabled={!ok || busy} onClick={save}>{busy ? 'Adding…' : 'Add'}</button>
      {!ok && <p className="muted">Fill name and command; builder and reviewer each need <code>{'{task}'}</code>.</p>}
    </dialog>
  );
}

function CliStatus({ c }) {
  const [copied, setCopied] = useState(false);
  const copy = () => { navigator.clipboard?.writeText(c.install).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }, () => {}); };
  const badge = c.seated ? <span className="chip ok">Ready — builder &amp; reviewer</span>
    : c.installed && !c.runnable ? <span className="chip warn">Installed — can’t run on its own</span>
      : c.installed ? <span className="chip warn">Installed — not in your workers.json</span>
        : <span className="chip">Not installed</span>;
  return (
    <div className="card-item">
      <div><strong>{c.name}</strong> {badge}</div>
      {!c.installed && c.install && <div className="muted">Install: <code>{c.install}</code> <button className="linkish" onClick={copy}>{copied ? 'copied' : 'copy'}</button></div>}
      {!c.installed && c.docs && <div className="muted"><code>{c.docs}</code></div>}
    </div>
  );
}

function AccountsView() {
  const [a, setA] = useState(null);
  const [clis, setClis] = useState(null);
  const [error, setError] = useState(null);
  const [adding, setAdding] = useState(false);
  const loadClis = () => api.cliList().then(setClis).catch((e) => setError(String(e.message ?? e)));
  useEffect(() => { api.accounts().then(setA).catch((e) => setError(String(e.message ?? e))); loadClis(); }, []);
  return (
    <div>
      <div className="cli-head"><h3>Coding CLIs</h3><span>{clis && <button className="linkish" onClick={loadClis}>Check again</button>} <button className="pick" onClick={() => setAdding(true)}>Add a CLI…</button></span></div>
      <p className="muted">Dispatcher installs nothing — it finds these on your PATH. Sign each one in with its own tool. The reviewer must be a read-only mode, so it can’t edit the branch it is reviewing.</p>
      {error && <p className="error">{error}</p>}
      {!clis ? <p className="muted">…</p> : (
        <div className="cards">
          {clis.known.map((c) => <CliStatus key={c.id} c={c} />)}
          {clis.custom.map((c) => <div key={c.name} className="card-item"><div><strong>{c.name}</strong> <span className="chip ok">Custom — builder &amp; reviewer</span></div><div className="muted">{c.command}</div></div>)}
        </div>
      )}
      <h3 className="accounts-h">Accounts</h3>
      {!a ? <p className="muted">…</p> : a.length === 0 ? <p className="muted">No accounts added yet. Agents sign in through their own tools.</p> : (
        <div className="cards">
          {a.map((x) => (
            <div key={x.name} className="card-item">
              <strong>{x.name}</strong> <span className="muted">{x.agent}{x.plan ? ` · ${x.plan}` : ''} · {x.state}</span>
              {x.limits?.length > 0 && <div className="muted">{x.limits.map((l) => `${l.title}: ${Math.round(l.used)}%`).join(' · ')}</div>}
            </div>
          ))}
        </div>
      )}
      {adding && <AddCliDialog onClose={() => setAdding(false)} onAdded={loadClis} />}
    </div>
  );
}

const TABS = [
  ['dashboard', 'Dashboard'],
  ['look', 'Look', (f) => <LookView folder={f} />],
  ['run', 'Run', (f, jobId) => <RunView folder={f} jobId={jobId} />],
  ['pace', 'Pace', (f) => <PaceView folder={f} />],
  ['goals', 'Goals', (f) => <GoalsView folder={f} />],
  ['accounts', 'Accounts', () => <AccountsView />],
];

const THEMES = ['green', 'pink', 'dark', 'ocean', 'sunset', 'violet', 'forest', 'mono'];

export default function App() {
  const [sel, setSel] = useState(null);        // the job being inspected: { id, folder, title }
  const [selErr, setSelErr] = useState(null);
  const [tab, setTab] = useState('dashboard');
  const [theme, setTheme] = useState('green');
  const selId = useRef(0);                      // ignores a stale job-folder reply
  useEffect(() => { api.prefsGet().then((p) => setTheme(p.theme)).catch(() => {}); }, []);
  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  const chooseTheme = (t) => { setTheme(t); api.prefsSet('theme', t).catch(() => {}); };

  // Opening a job card selects it: main authorizes its folder by job id and returns the real path.
  // The tabs follow this selection, so folder state comes only from here, never a renderer-held path.
  const onSelect = async (job) => {
    const my = ++selId.current;
    setSelErr(null);
    if (!job.projectPath) { if (my === selId.current) { setSel(null); setSelErr('This job has no inspectable project folder yet.'); } return; }
    try { const folder = await api.jobFolder(job.id); if (my === selId.current) setSel({ id: job.id, folder, title: job.title }); }
    catch (e) { if (my === selId.current) { setSel(null); setSelErr(String(e.message ?? e)); } }
  };

  const needsJob = tab !== 'accounts' && tab !== 'dashboard';
  const folder = sel?.folder ?? null;

  let body;
  if (tab === 'dashboard') body = <Dashboard onSelect={onSelect} />;
  else if (needsJob && !folder) body = <p className="muted empty">Open a job on the Dashboard to inspect its project.</p>;
  // key={sel.id} resets each view's error and session state when the selected job changes — by job,
  // not by folder, since two jobs can share one project folder.
  else body = <React.Fragment key={sel?.id ?? 'none'}>{TABS.find(([id]) => id === tab)[2](folder, sel?.id)}</React.Fragment>;

  return (
    <div className="app">
      <header>
        <span className="brand">
          <svg className="brand-mark" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <circle cx="12" cy="12" r="11" fill="#06130c" />
            <g stroke="#2bd47e" strokeOpacity="0.5" strokeWidth="1"><line x1="12" y1="12" x2="12" y2="5" /><line x1="12" y1="12" x2="18" y2="15.5" /></g>
            <g stroke="#7ce0a6" strokeOpacity="0.5" strokeWidth="1"><line x1="12" y1="12" x2="6" y2="15.5" /></g>
            <circle cx="12" cy="5" r="2.2" fill="#2bd47e" />
            <circle cx="18" cy="15.5" r="1.9" fill="#19a85f" />
            <circle cx="6" cy="15.5" r="1.9" fill="#5cf0a0" />
            <circle cx="12" cy="12" r="3.4" fill="#49e08f" />
          </svg>
          Dispatcher
        </span>
        {sel && <span className="sel-job" title={sel.folder}><b>{sel.title || 'job'}</b> <code className="folder">{sel.folder}</code></span>}
        <span className="bar-spacer" />
        <span id="top-actions" className="top-actions" />
        <label className="theme-pick" title="Theme">◑
          <select value={theme} onChange={(e) => chooseTheme(e.target.value)} aria-label="Theme">
            {THEMES.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </label>
      </header>

      <nav className="tabs">
        {TABS.map(([id, label]) => (
          <button key={id} className={tab === id ? 'tab on' : 'tab'} onClick={() => setTab(id)}>{label}</button>
        ))}
      </nav>

      <main>
        {selErr && <p className="error">{selErr}</p>}
        {body}
      </main>
    </div>
  );
}
