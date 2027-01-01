import React, { useState, useEffect, useRef, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';

const api = window.dispatcher;

// A render error in one job card must never blank the whole board (there is no other error boundary,
// so an uncaught throw unmounts the entire app). This catches it, shows the error in that card's place
// so it can be read and reported, and clears itself when the job next changes (resetKey = job.revision),
// so a transient bad frame of live data recovers on the next poll instead of staying broken.
class CardBoundary extends React.Component {
  constructor(p) { super(p); this.state = { err: null, key: p.resetKey }; }
  static getDerivedStateFromError(err) { return { err }; }
  static getDerivedStateFromProps(props, state) { return props.resetKey !== state.key ? { err: null, key: props.resetKey } : null; }
  componentDidCatch(err, info) { try { console.error('job card render failed', this.props.jobId, err, info?.componentStack); } catch {} }
  render() {
    if (!this.state.err) return this.props.children;
    return <div className="card broken-card"><p className="error">This card hit a display error and was skipped — it should recover on the next update. {String(this.state.err.message ?? this.state.err)}</p></div>;
  }
}

// Five round progress dots for a card: filled up to the step the job is at, the current one flicking,
// the rest empty. Colours run deep-red, red, amber, bright-yellow, green. A job with no plan (no
// workflow, so no progress) runs them as a chase-blink loader instead.
function JobDots({ progress }) {
  const loading = progress == null;
  const pct = Math.max(0, Math.min(100, progress || 0));
  const active = pct >= 100 ? 6 : Math.max(1, Math.ceil(pct / 20)); // 1..5 (6 at 100%: all filled, none flicking)
  return (
    <span className={`dots ${loading ? 'loading' : ''}`} aria-label={loading ? 'no plan yet' : `progress ${pct}%`} title={loading ? 'No plan yet' : `${pct}% of the plan`}>
      {[1, 2, 3, 4, 5].map((n) => (
        <span key={n} className={`pdot p${n} ${loading ? 'dot-load' : n < active ? 'fill' : n === active ? 'fill flick' : ''}`} style={loading ? { animationDelay: `${(n - 1) * 0.15}s` } : undefined} />
      ))}
    </span>
  );
}

// The actions valid for a job in its current state. One list, shared by the card's button row and its
// right-click menu, so the two can never drift. Each fn goes through the engine's owner layer.
function actionsFor(job) {
  if (!job.managed) return [];
  const a = [];
  const running = job.state === 'running' || job.driving;
  const stopped = job.state === 'paused' && /stopped/i.test(job.label);
  const paused = job.state === 'paused' && !stopped;
  if (job.state === 'failed') a.push({ id: 'retry', label: 'Retry', cls: 'pick', fn: () => api.jobRetry(job.id) });
  if (job.state === 'failed' && job.standins?.length > 0 && job.handTarget) a.push({ id: 'handover', label: 'Give to another agent', fn: () => api.jobHandover(job.id, job.handTarget) });
  if (job.overBudget) a.push({ id: 'budget', label: 'Raise budget', cls: 'pick', fn: () => api.jobRebudget(job.id, { steps: (job.budget?.steps ?? 0) + 20, minutes: (job.budget?.minutes ?? 0) + 60 }) });
  if (job.state !== 'failed' && !job.overBudget) {
    if (stopped) a.push({ id: 'revive', label: 'Revive', fn: () => api.jobRevive(job.id) });
    else if (paused) a.push({ id: 'resume', label: 'Resume', fn: () => api.jobResume(job.id) });
    else a.push({ id: 'pause', label: 'Pause', fn: () => api.jobPause(job.id) });
  }
  if (running) a.push({ id: 'stop', label: 'Stop this job', cls: 'warn', fn: () => api.jobKill(job.id) });
  else a.push({ id: 'close', label: 'Close this job', fn: () => api.jobClose(job.id) });
  return a;
}

// A default worker per role of a workflow, so Advanced can start on defaults: the first seat to each
// editing role, then the rest to the reviewing roles in turn. (Simple fills builder/reviewers itself.)
const fillDoes = (w, seats) => {
  if (!w) return {};
  const d = {}; const ed = w.roles.filter((r) => !r.reads); const rv = w.roles.filter((r) => r.reads);
  ed.forEach((r, i) => { if (seats[i]) d[r.id] = seats[i].name; });
  rv.forEach((r, i) => { if (seats[ed.length + i]) d[r.id] = seats[ed.length + i].name; });
  return d;
};

// Attention first (failed/asks/waits), then by how live the work is, then newest id first.
const PRI = { broken: 0, failed: 0, asks: 1, waits: 1, paused: 2, running: 3, new: 4, end: 5, done: 6 };
const ordered = (list) => [...list].sort((a, b) =>
  (a.attention === b.attention ? ((PRI[a.state] ?? 9) - (PRI[b.state] ?? 9)) || (a.id < b.id ? 1 : -1) : (a.attention ? -1 : 1)));

const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// FLIP: remember where each card was, and after a reorder slide it from there to its new spot.
function useFlip() {
  const was = useRef(new Map());
  const host = useRef(null);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    const off = reduced();
    for (const c of el.querySelectorAll('[data-flip]')) {
      const id = c.getAttribute('data-flip');
      const now = c.getBoundingClientRect();
      const prev = was.current.get(id);
      if (prev && !off) {
        const dx = prev.left - now.left, dy = prev.top - now.top;
        if (dx || dy) c.animate([{ transform: `translate(${dx}px,${dy}px)` }, { transform: 'none' }], { duration: 340, easing: 'cubic-bezier(.2,.9,.2,1)' });
      }
      was.current.set(id, now);
    }
  });
  return host;
}

function Sparkline({ steps }) {
  return (
    <span className="spark" aria-hidden>
      {steps.map((s, i) => <i key={i} className={`tick ${s.running ? 'run' : s.ok ? 'ok' : 'bad'}`} />)}
    </span>
  );
}

// One collapsible log section: the activity of a single agent run — a step, or one reviewer `k` of a
// joined step. It polls its own stream (fast while the agent works, to read near real-time), replaces
// on a live `.out` snapshot and appends on a byte stream, and stops once a finished section hits EOF.
// One activity entry: a tool step or a file change the agent shows in its own feed, foldable like there.
// A file change opens to its hunk; a message is shown as text; a tool step is a single row.
function FeedItem({ it }) {
  if (it.t === 'tool') return <div className={`act tool ${it.state || ''}`}>⚙ {it.what}</div>;
  if (it.t === 'error') return <div className="act err">⚠ {it.text}</div>;
  if (it.t === 'diff') return <details className="act diff"><summary>✏ {it.file}</summary><pre className="hunk">{it.body}</pre></details>;
  return <div className={`act text ${it.live ? 'live' : ''}`}>{it.text}</div>;
}
function ActivityFeed({ items }) {
  if (!items.length) return <span className="muted">Waiting for activity…</span>;
  return <>{items.map((it, i) => <FeedItem key={it.id ?? `x${i}`} it={it} />)}</>;
}

function LogSection({ jobId, n, k, running }) {
  const [log, setLog] = useState('');
  const [items, setItems] = useState(null); // non-null: a headless worker's foldable event feed; null: a byte log
  const [err, setErr] = useState(null);
  const cur = useRef({ file: null, next: 0 });
  const settled = useRef(false);
  const body = useRef(null);
  const atBottom = useRef(true);

  useEffect(() => {
    cur.current = { file: null, next: 0 }; settled.current = false; setLog(''); setItems(null); setErr(null);
    let alive = true, busy = false, timer = null;
    const tick = async () => {
      if (busy || !alive || settled.current) return; busy = true;
      try {
        const r = await api.jobLog(jobId, cur.current.next, n, k ?? undefined);
        if (!alive) return;
        if (r.error) { setErr(r.error); settled.current = true; return; }
        if (r.file === 'out') { setItems(r.items || []); cur.current = { file: 'out', next: 0 }; if (!r.running) settled.current = true; return; } // headless feed snapshot: replace; a finished/cut-off .out won't change, so stop
        setItems(null); // a byte source (.log/.md): plain text, not a feed
        if (cur.current.file !== null && r.file !== cur.current.file) { setLog(''); cur.current = { file: r.file ?? null, next: 0 }; return; } // source switched (.log → handover .md): re-read it from the start next poll, don't read .md at the .log offset
        if (r.file !== cur.current.file) setLog(r.text || ''); else if (r.text) setLog((l) => l + r.text); // first read of a source vs. appending more of it
        cur.current = { file: r.file ?? cur.current.file, next: r.next };
        if (!r.running && !r.text) settled.current = true; // finished step, read to the end: stop polling
      } catch (e) { if (alive) setErr(String(e.message ?? e)); }
      finally { busy = false; }
    };
    tick();
    timer = setInterval(tick, running ? 700 : 1500);
    return () => { alive = false; clearInterval(timer); };
  }, [jobId, n, k, running]);

  useLayoutEffect(() => { const el = body.current; if (el && atBottom.current) el.scrollTop = el.scrollHeight; }, [log, items]);
  const onScroll = () => { const el = body.current; atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; };

  return (
    <div className="log" ref={body} onScroll={onScroll}>
      {err ? <span className="error">{err}</span> : items ? <ActivityFeed items={items} /> : (log || <span className="muted">Waiting for activity…</span>)}
    </div>
  );
}

// The drawer's activity view: one collapsible <details> per agent run (builder, each reviewer),
// headed by the agent's name, its role, the step, and its live status. Running sections open by
// default; finished ones start collapsed. The open set is kept here so a poll never undoes a toggle.
function ActivityView({ job }) {
  // Open state kept here, keyed by n.k, and only for sections the person has toggled — so a running
  // section that finishes (or a section the person opened) is never re-collapsed under them on a poll.
  // `everOpened` records sections the system auto-opened (because the agent was running or failed);
  // once open they stay open until the person explicitly closes them, so a live log never snaps shut
  // mid-read when its agent finishes its turn.
  const [over, setOver] = useState({});
  const everOpened = useRef(new Set());
  const beatFor = (k) => (job.beats ?? []).find((b) => !b.self && (b.k ?? null) === (k ?? null));
  const sections = [];
  for (const s of job.steps) {
    if (s.role === 'person' || s.n == null) continue; // a person's turn writes no agent log
    if (s.crew?.length) s.crew.forEach((c, k) => sections.push({ n: s.n, k, name: c.worker, role: c.role, title: s.title, running: s.running, stopped: s.stopped, ok: c.ok, why: c.why }));
    else sections.push({ n: s.n, k: null, name: s.worker, role: s.role, title: s.title, running: s.running, stopped: s.stopped, ok: s.ok, why: s.why });
  }
  const statusOf = (x) => {
    if (x.running) { const b = beatFor(x.k); const p = b?.plan ? ` · ${b.plan.done}/${b.plan.total} done` : ''; if (b?.status === 'failed') return { cls: 'bad', text: `failed — ${b.reason || x.why || 'see the log'}` }; if (b?.status === 'error') return { cls: 'warn', text: `reported an error — ${b.reason}` }; if (b?.status === 'done') return { cls: 'ok', text: 'finished its turn' }; if (b?.status === 'quiet') return { cls: 'warn', text: `quiet ${b.quietMin || '<1'} min${p}` }; return { cls: 'run', text: `working${p}` }; }
    if (x.stopped) return { cls: '', text: 'stopped' }; // a person or the kill switch stopped it — not a failure
    return x.ok ? { cls: 'ok', text: 'done' } : { cls: 'bad', text: x.why ? `failed — ${x.why}` : 'failed' };
  };
  if (sections.length === 0) return <div className="log"><span className="muted">Waiting for activity…</span></div>;
  // One window per agent (role + worker): retries of the same step collapse into one section, the newest
  // attempt shown, earlier attempts kept reachable as folded entries so a failed try is never hidden.
  const groups = [];
  const byAgent = new Map();
  for (const s of sections) {
    const gk = `${s.role}|${s.name}|${s.title ?? ''}|${s.k ?? '_'}`; // same agent + same step title = retries; different steps stay apart

    let g = byAgent.get(gk);
    if (!g) { g = { gk, attempts: [] }; byAgent.set(gk, g); groups.push(g); }
    g.attempts.push(s);
  }
  return (
    <div className="sections">
      {groups.map(({ gk, attempts }) => {
        const x = attempts[attempts.length - 1]; // the newest attempt is the live one
        const earlier = attempts.slice(0, -1);
        const st = statusOf(x);
        const dflt = x.running || st.cls === 'bad'; // running and failed sections start open; the rest collapsed
        if (dflt) everOpened.current.add(gk);
        const op = gk in over ? over[gk] : everOpened.current.has(gk);
        return (
          <details key={gk} className="log-sec" open={op} onToggle={(e) => { const isOpen = e.currentTarget.open; if (isOpen !== op) setOver((o) => ({ ...o, [gk]: isOpen })); }}>
            <summary>
              <span className="sec-name">{x.name}</span>
              <span className="sec-role muted">{x.role}{x.title ? ` · ${x.title}` : ''}{earlier.length ? ` · try ${attempts.length}` : ''}</span>
              <span className={`sec-stat ${st.cls}`}>{st.text}</span>
            </summary>
            <LogSection key={`${x.n}.${x.k ?? '_'}`} jobId={job.id} n={x.n} k={x.k} running={x.running} />
            {earlier.length > 0 && (
              <div className="earlier">
                {earlier.map((e) => {
                  const es = statusOf({ ...e, running: false });
                  return (
                    <details key={`${e.n}.${e.k ?? '_'}`} className="log-sec attempt">
                      <summary><span className="sec-role muted">earlier try</span><span className={`sec-stat ${es.cls}`}>{es.text}</span></summary>
                      <LogSection key={`${e.n}.${e.k ?? '_'}`} jobId={job.id} n={e.n} k={e.k} running={false} />
                    </details>
                  );
                })}
              </div>
            )}
          </details>
        );
      })}
    </div>
  );
}

function JobDrawer({ job }) {
  const [pane, setPane] = useState('activity');
  return (
    <div className="drawer">
      <JobControls job={job} />
      {job.goal && <div className="muted">Goal: {job.goal}</div>}
      {job.handover?.length > 0 && <div className="handover-note">⇄ {job.handover.map((m) => `${m.to} took over ${m.role} from ${m.from}`).join('; ')}</div>}
      {job.verdict && <div className="muted">Last verdict: {job.verdict}</div>}
      {job.managed && (
        <div className="drawer-tabs" role="tablist">
          <button role="tab" className={pane === 'activity' ? 'tab on' : 'tab'} aria-selected={pane === 'activity'} onClick={() => setPane('activity')}>Activity</button>
          <button role="tab" className={pane === 'prompt' ? 'tab on' : 'tab'} aria-selected={pane === 'prompt'} onClick={() => setPane('prompt')}>Prompt</button>
        </div>
      )}
      {pane === 'prompt' && job.managed ? <PromptPane job={job} /> : <ActivityView job={job} />}
    </div>
  );
}

// The Prompt tab: the task the job's workers follow, editable. An edit is queued; "Send Now" delivers
// it to the current worker (the engine stops it and re-runs the step with the new prompt). Send Now is
// live only while the text differs from what was last sent.
function PromptPane({ job }) {
  const [text, setText] = useState('');
  const [sent, setSent] = useState('');     // the last prompt the workers are running
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [msg, setMsg] = useState(null);
  useEffect(() => {
    let live = true;
    api.jobPrompt(job.id).then((r) => { if (!live) return; const cur = r.queued ?? r.task ?? ''; setText(cur); setSent(r.task ?? ''); }).catch((e) => live && setErr(String(e.message ?? e)));
    return () => { live = false; };
  }, [job.id]);
  const changed = text.trim() !== (sent ?? '').trim() && text.trim() !== '';
  const queue = (v) => { setText(v); setMsg(null); api.jobPromptQueue(job.id, v).catch(() => {}); };
  const send = async () => {
    setBusy(true); setErr(null); setMsg(null);
    try { const r = await api.jobPromptSend(job.id, text); if (r.queued) setMsg('The worker would not stop in time. The job went on with its current task — your prompt is kept; click Send Now again to retry.'); else { setSent(text); setMsg('Sent to the current worker. It re-runs the step with this prompt.'); } }
    catch (e) { setErr(String(e.message ?? e)); } finally { setBusy(false); }
  };
  return (
    <div className="prompt-pane">
      {err && <p className="error">{err}</p>}
      {msg && <p className="setup-note">{msg}</p>}
      <textarea className="wf-text" value={text} spellCheck={false} rows={10} onChange={(e) => queue(e.target.value)} placeholder="What should it work on?" />
      <div className="actions">
        <button className="pick" disabled={busy || !changed} onClick={send}>{busy ? 'Sending…' : 'Send Now'}</button>
        <span className="muted">{changed ? 'Changed — not sent yet.' : 'Matches what the worker is running.'}</span>
      </div>
    </div>
  );
}

// What a person can do with a job from its card: answer what it asks, grant or deny a request,
// sign off a reached goal, and pause/stop it. Every write goes through the engine's owner layer.
function JobControls({ job }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const run = async (fn) => { setErr(null); setBusy(true); try { await fn(); } catch (e) { setErr(String(e.message ?? e)); } finally { setBusy(false); } };

  return (
    <div className="controls">
      {err && <p className="error">{err}</p>}
      {(job.requests ?? []).map((r) => (
        <div key={r.reqId} className="req">
          <div className="req-text"><strong>{r.kind === 'permission' ? 'Permission:' : r.kind === 'signoff' ? 'Sign-off:' : 'Asks:'}</strong> {r.text}</div>
          <div className="req-acts">
            {(r.options?.length ? r.options : r.kind === 'signoff' ? ['accept', 'reject'] : ['grant', 'deny']).map((opt) => (
              <button key={opt} disabled={busy} className={/grant|accept|allow|yes/i.test(opt) ? 'pick' : ''} onClick={() => run(() => api.jobAnswer(job.id, r.reqId, opt, r.revision))}>{opt}</button>
            ))}
          </div>
        </div>
      ))}
      {job.ask && !job.requests?.length && (
        <form className="ask-box" onSubmit={(e) => { e.preventDefault(); if (text.trim()) run(async () => { await api.jobSay(job.id, text.trim()); setText(''); }); }}>
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Answer this question…" />
          <button className="pick" disabled={busy || !text.trim()}>Send</button>
        </form>
      )}
      {!job.managed && job.drivable && (
        <form className="ask-box" onSubmit={(e) => { e.preventDefault(); run(() => api.jobAdopt(job.id, text.trim())); }}>
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Let it drive itself toward a goal…" />
          <button className="pick" disabled={busy}>Self-drive</button>
        </form>
      )}
      {job.managed && !job.requests?.length && !job.ask && (job.state === 'waits' || (job.state === 'end' && job.goal)) && <GateActions job={job} />}
      <div className="row-acts">
        {actionsFor(job).map((a) => (
          <button key={a.id} className={a.cls ?? ''} disabled={busy} onClick={() => run(a.fn)}>{a.label}</button>
        ))}
      </div>
    </div>
  );
}

// A self-driving job parked at a person step shows no worker question and no request: it is waiting for
// the person to decide where it goes next. Offer the step's routes as buttons (and a finish), so the job
// advances from the dashboard instead of needing the CLI. jobSay(id, undefined, next) records the choice.
function GateActions({ job }) {
  const [gate, setGate] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  useEffect(() => { let on = true; api.jobGate(job.id).then((g) => { if (on) setGate(g); }).catch(() => {}); return () => { on = false; }; }, [job.id, job.state, job.revision, job.steps?.length]);
  if (!gate) return null;
  const go = (next) => { setErr(null); setBusy(true); api.jobSay(job.id, undefined, next).catch((e) => setErr(String(e.message ?? e))).finally(() => setBusy(false)); };
  return (
    <div className="gate">
      <div className="gate-why"><strong>{gate.title}</strong> — {gate.why}</div>
      {err && <p className="error">{err}</p>}
      <div className="gate-acts">{gate.options.map((o) => <button key={o.to} className="pick" disabled={busy} onClick={() => go(o.to)}>{o.label}</button>)}</div>
    </div>
  );
}

// Quick-picks for a worker's free-text "Ask:": a yes/no question offers Yes/No, which fill the box so you
// can edit before sending. Requests carry their own precise options, so they need none of this.
function suggest(q) {
  const s = (q || '').trim().replace(/\?+\s*$/, '');
  return /^(is|are|should|shall|do|does|did|can|could|will|would|has|have|was|were)\b/i.test(s) ? ['Yes', 'No'] : [];
}

// A job's question, shown in a dialog when you click the job that raised it: the question in full, selectable
// answers, and a box to type your own. A request uses its own options; a free-text Ask gets the quick-picks.
function QuestionDialog({ job, onClose }) {
  const dlg = useRef(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  useEffect(() => { const d = dlg.current; if (d && !d.open) d.showModal(); }, []);
  const req = job.requests?.[0] ?? null;
  const q = req ? req.text : job.ask;
  const run = async (fn) => { setErr(null); setBusy(true); try { await fn(); onClose(); } catch (e) { setErr(String(e.message ?? e)); setBusy(false); } };
  const picks = req ? (req.options?.length ? req.options : req.kind === 'signoff' ? ['accept', 'reject'] : ['grant', 'deny']) : suggest(q);
  const head = req ? (req.kind === 'permission' ? 'Wants your permission' : req.kind === 'signoff' ? 'Wants your sign-off' : 'Has a question for you') : 'Has a question for you';
  return (
    <dialog className="modal qdlg" ref={dlg} onClose={onClose} onCancel={(e) => { e.preventDefault(); onClose(); }}>
      <div className="newjob-head"><strong>{job.project} — {head}</strong><button onClick={onClose}>✕</button></div>
      <p className="qdlg-q">{q}</p>
      {err && <p className="error">{err}</p>}
      {req ? (
        <div className="req-acts">
          {picks.map((opt) => (
            <button key={opt} disabled={busy} className={/grant|accept|allow|yes|ready/i.test(opt) ? 'pick' : ''} onClick={() => run(() => api.jobAnswer(job.id, req.reqId, opt, req.revision))}>{opt}</button>
          ))}
          <button className="linkish" disabled={busy} onClick={onClose}>Later</button>
        </div>
      ) : (
        <form className="qdlg-form" onSubmit={(e) => { e.preventDefault(); if (text.trim()) run(() => api.jobSay(job.id, text.trim())); }}>
          {picks.length > 0 && <div className="qdlg-picks">{picks.map((p) => <button type="button" key={p} className="chip-btn" onClick={() => setText(p)}>{p}</button>)}</div>}
          <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="Type your answer…" autoFocus rows={3} />
          <div className="qdlg-acts"><button type="button" onClick={onClose} disabled={busy}>Cancel</button><button className="pick" disabled={busy || !text.trim()}>Send answer</button></div>
        </form>
      )}
    </dialog>
  );
}

function JobCard({ job, open, onToggle, balloon }) {
  const last = useRef(job.update);
  const [fade, setFade] = useState(false);
  const [asking, setAsking] = useState(false);
  const hasQuestion = !!(job.ask || job.requests?.length);
  useEffect(() => {
    if (last.current !== job.update) { setFade(true); last.current = job.update; const t = setTimeout(() => setFade(false), 320); return () => clearTimeout(t); }
  }, [job.update]);

  // Right-click: a native menu of the same actions the drawer's button row offers, plus Open.
  const onContext = async (e) => {
    e.preventDefault();
    const acts = actionsFor(job);
    const items = [{ id: 'open', label: open ? 'Collapse' : 'Open' }, ...(acts.length ? [{ id: '-' }] : []), ...acts.map((a) => ({ id: a.id, label: a.label }))];
    const pick = await api.contextMenu(items).catch(() => null);
    if (pick === 'open') onToggle();
    else if (pick) { const a = acts.find((x) => x.id === pick); if (a) await a.fn().catch(() => {}); }
  };

  return (
    <div data-flip={job.id} onContextMenu={onContext} className={`job ${job.color} ${job.attention ? 'attn' : ''} ${job.state === 'running' && job.beats?.some((b) => b.status === 'live') ? 'live' : ''} ${open ? 'open' : ''}`}>
      {balloon && <span className="balloon" title="needs you">!</span>}
      {asking && hasQuestion && <QuestionDialog job={job} onClose={() => setAsking(false)} />}
      <button className="job-head" onClick={() => (hasQuestion ? setAsking(true) : onToggle())} aria-expanded={open}>
        <span className="dot" />
        <span className="job-main">
          <span className="job-top"><span className="project">{job.project}</span>{job.group ? <span className="chip group" title={`a group of ${job.agents.length}: ${job.agents.join(' + ')}`}>⛓ {job.agents.join(' + ')}</span> : job.worker && <span className="chip">{job.worker}</span>}</span>
          <span className="job-title">{job.title}</span>
          <span className={`job-update ${fade ? 'fade' : ''}`}>{job.update}</span>
        </span>
        <span className="job-side">
          {job.beats?.length > 0 && (
            <span className="beats" aria-label="agent activity">
              {job.beats.map((b, i) => (
                <span key={i} className={`beat beat-${b.status}`} title={`${b.name}${b.status === 'done' ? ' — finished its turn' : b.status === 'failed' ? ` — failed: ${b.reason || 'see the log'}` : b.status === 'error' ? ` — reported an error: ${b.reason || ''}` : b.status === 'quiet' ? ` — alive, quiet for ${b.quietMin || '<1'} min` : ' — working now'}`} />
              ))}
            </span>
          )}
          <span className="label">{job.label}</span>
          {job.steps.length > 0 && <Sparkline steps={job.steps} />}
        </span>
      </button>
      {!job.broken && <div className="job-foot"><JobDots progress={job.progress} /></div>}
      {open && <JobDrawer job={job} />}
    </div>
  );
}

export default function Dashboard({ onSelect } = {}) {
  const [jobs, setJobs] = useState(null);
  const [stopped, setStopped] = useState(false);
  const [survivors, setSurvivors] = useState(0);
  const [err, setErr] = useState(null);
  const [openId, setOpenId] = useState(null);
  const [showNew, setShowNew] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [view, setView] = useState('grid');
  const [rail, setRail] = useState(true);
  const [slot, setSlot] = useState(null); // the header slot the top actions portal into
  useEffect(() => { setSlot(document.getElementById('top-actions')); }, []);
  useEffect(() => { api.prefsGet().then((p) => { setView(p.view); setRail(p.rail !== false); }).catch(() => {}); }, []);
  const chooseView = (v) => { setView(v); api.prefsSet('view', v).catch(() => {}); };
  const toggleRail = () => setRail((r) => { const next = !r; api.prefsSet('rail', next).catch(() => {}); return next; });
  const inFlight = useRef(false);
  const prevAttn = useRef(new Set());
  const [popped, setPopped] = useState(() => new Set());
  const orderRef = useRef([]);
  const host = useFlip();

  useEffect(() => {
    let live = true;
    const tick = async () => {
      if (inFlight.current || !live || document.visibilityState !== 'visible') return;
      inFlight.current = true;
      try {
        const data = await api.board();
        if (!live) return;
        const list = data.jobs ?? [];
        setJobs(list); setStopped(!!data.stopped); setSurvivors(data.survivors ?? 0); setErr(null);
        const now = new Set(list.filter((j) => j.attention).map((j) => j.id));
        const newly = [...now].filter((id) => !prevAttn.current.has(id));
        if (newly.length) {
          setPopped((p) => new Set([...p, ...newly]));
          for (const id of newly) setTimeout(() => setPopped((p) => { const n = new Set(p); n.delete(id); return n; }), 6000);
        }
        prevAttn.current = now;
      } catch (e) { if (live) setErr(String(e.message ?? e)); }
      finally { inFlight.current = false; }
    };
    tick();
    const h = setInterval(tick, 1500);
    const vis = () => { if (document.visibilityState === 'visible') tick(); };
    document.addEventListener('visibilitychange', vis);
    return () => { live = false; clearInterval(h); document.removeEventListener('visibilitychange', vis); };
  }, []);

  // Open a job's drawer (and tell the host which folder to follow), from a card or the sidebar.
  const selectJob = (job) => {
    const opening = openId !== job.id;
    setOpenId((o) => (o === job.id ? null : job.id));
    if (opening) { onSelect?.(job); requestAnimationFrame(() => host.current?.querySelector(`[data-flip="${job.id}"]`)?.scrollIntoView({ block: 'nearest' })); }
  };

  // Freeze the order while a card's drawer is open, so a poll can't move what you're reading.
  let order = [];
  if (jobs && jobs.length) {
    if (openId && orderRef.current.length) {
      const byId = new Map(jobs.map((j) => [j.id, j]));
      order = orderRef.current.filter((id) => byId.has(id)).map((id) => byId.get(id));
      for (const j of jobs) if (!orderRef.current.includes(j.id)) order.push(j);
    } else {
      order = ordered(jobs);
      orderRef.current = order.map((j) => j.id);
    }
  }

  const topActions = (
    <span className="top-actions-inner">
      <button className="pick" onClick={() => setShowNew(true)}>+ New job</button>
      <span className="view-toggle" role="group" aria-label="card layout">
        <button className={view === 'list' ? 'on' : ''} aria-pressed={view === 'list'} title="List" onClick={() => chooseView('list')}>☰</button>
        <button className={view === 'grid' ? 'on' : ''} aria-pressed={view === 'grid'} title="Grid" onClick={() => chooseView('grid')}>▦</button>
      </span>
      {stopped
        ? <button className="danger" onClick={() => api.resumeAll()}>▶ Resume all jobs</button>
        : confirmStop
          ? <button className="warn" onClick={() => { setConfirmStop(false); api.stopAll(); }} onBlur={() => setConfirmStop(false)}>Really stop every job?</button>
          : <button className="warn" onClick={() => setConfirmStop(true)}>■ Stop all jobs</button>}
    </span>
  );

  return (
    <div className="dash">
      <div className="board-bar">
        <button className="rail-toggle" aria-pressed={rail} title={rail ? 'Hide job list' : 'Show job list'} onClick={toggleRail}>☰</button>
        {!slot && topActions}
      </div>
      {slot && createPortal(topActions, slot)}
      {stopped && <p className="kill-banner">The kill switch is on. No job takes a step until you resume.{survivors > 0 ? ` ${survivors} worker${survivors === 1 ? '' : 's'} did not stop yet — still ending.` : ''}</p>}
      {showNew && <NewJob onClose={() => setShowNew(false)} />}
      {err && <p className="error">{err}</p>}
      {!jobs && <p className="muted">…</p>}
      {jobs && jobs.length === 0 && (
        <p className="muted empty">No tracked jobs yet. Start one with <b>+ New job</b>, or with <code>dispatcher run --workflow &lt;name&gt;</code> in a project. Open a job to inspect it, or start an agent in its working copy from its Run tab.</p>
      )}
      <div className={`dash-body ${rail && jobs && jobs.length > 0 ? '' : 'no-rail'}`}>
        {jobs && jobs.length > 0 && (
          <aside className={`rail ${rail ? '' : 'collapsed'}`} aria-label="jobs">
            {rail && <ul className="rail-list">
              {order.map((job) => (
                <li key={job.id}>
                  <button
                    className={`rail-item ${job.color} ${openId === job.id ? 'on' : ''} ${job.attention ? 'attn' : ''}`}
                    aria-current={openId === job.id}
                    title={`${job.project} — ${job.title}`}
                    onClick={() => selectJob(job)}
                  >
                    <span className="dot" />
                    <span className="rail-text"><span className="rail-project">{job.project}</span><span className="rail-title">{job.title}</span></span>
                  </button>
                </li>
              ))}
            </ul>}
          </aside>
        )}
        <div className={`board ${view}`} ref={host}>
          {order.map((job) => (
            <CardBoundary key={job.id} jobId={job.id} resetKey={job.revision}>
              <JobCard
                job={job}
                open={openId === job.id}
                balloon={popped.has(job.id)}
                onToggle={() => selectJob(job)}
              />
            </CardBoundary>
          ))}
        </div>
      </div>
    </div>
  );
}

// Start a fresh self-driving job: pick a project folder, a workflow, a worker per role, a goal
// and optional budget. Everything the loop needs is set before the first step.
function NewJob({ onClose }) {
  const dlg = useRef(null);
  useEffect(() => { const d = dlg.current; if (d && !d.open) d.showModal(); }, []);
  const [folder, setFolder] = useState(null);
  const [rdy, setRdy] = useState(null);        // readiness state from the main process
  const [preview, setPreview] = useState(null); // setup-plan files, for the "none"/no-commit case
  const [note, setNote] = useState(null);       // after a commit: what was added, what was held back
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [hideDirty, setHideDirty] = useState(false); // the uncommitted-changes warning is dismissible
  const [editing, setEditing] = useState(false);      // the Workflows editor dialog is open
  // the job form (shown once the project is ready)
  const [wf, setWf] = useState('');
  const [name, setName] = useState('');
  const [task, setTask] = useState('');
  const [goal, setGoal] = useState('');
  const [does, setDoes] = useState({});
  const [steps, setSteps] = useState('');
  const [mins, setMins] = useState('');
  const [deny, setDeny] = useState('');
  const [ask, setAsk] = useState('');
  const [optIn, setOptIn] = useState(false);
  const [standins, setStandins] = useState([]);
  const [seats, setSeats] = useState([]);
  const [mode, setMode] = useState('simple');   // Simple (builder + reviewers) vs Advanced (raw workflow + roles)
  const [builder, setBuilder] = useState('');
  const [reviewers, setReviewers] = useState([]);

  const loadId = useRef(0); // ignores a readiness result for a folder that is no longer selected
  const onReady = async (f, r, my) => {
    if (my !== undefined && my !== loadId.current) return;
    setRdy(r);
    if (r.factory === 'ready') {
      const sw = await api.seatable(f).catch(() => []);
      if (my !== undefined && my !== loadId.current) return;
      setSeats(sw);
      setWf(r.workflows[0]?.id ?? '');
      // Pre-fill the workers so a job can start on defaults: the first seat builds, the second reviews,
      // and Advanced's per-role map is seeded too, so its Start is not greyed out on defaults.
      setBuilder((b) => b || sw[0]?.name || '');
      setReviewers((rv) => (rv.length ? rv : sw[1] ? [sw[1].name] : []));
      setDoes((d) => (Object.keys(d).length ? d : fillDoes(r.workflows[0], sw)));
    }
  };
  const needsSetup = (r) => r && r.git && !r.subdir && r.factory === 'none';

  const load = async (f) => {
    const my = ++loadId.current;
    setErr(null); setPreview(null); setNote(null);
    try {
      const r = await api.readiness(f);
      if (my !== loadId.current) return;
      await onReady(f, r, my);
      if (needsSetup(r)) { const p = await api.setupPlan(f).catch(() => null); if (my === loadId.current) setPreview(p); }
    } catch (e) { if (my === loadId.current) setErr(String(e.message ?? e)); }
  };
  const pick = async () => { const f = await api.pickFolder(); if (!f) return; setFolder(f); setRdy(null); setDoes({}); setStandins([]); setWf(''); setName(''); setSeats([]); setBuilder(''); setReviewers([]); setSteps(''); setMins(''); setHideDirty(false); load(f); };

  const makeRepo = async () => {
    setBusy(true); setErr(null);
    try { const r = await api.setupInit(folder); await onReady(folder, r); if (needsSetup(r)) setPreview(await api.setupPlan(folder).catch(() => null)); }
    catch (e) { setErr(String(e.message ?? e)); } finally { setBusy(false); }
  };
  // Write the missing setup files. Never commits — a workflow job snapshots the setup off HEAD at
  // start, so committing is left to the person or the agent (AGENTS.md: setup commits nothing).
  const setUp = async () => {
    setBusy(true); setErr(null);
    try { await api.setupApply(folder); const r = await api.readiness(folder); await onReady(folder, r); }
    catch (e) { setErr(String(e.message ?? e)); } finally { setBusy(false); }
  };
  // The one case a commit is still needed: an unborn repo. A job runs from a commit and there is none.
  const commitSetup = async () => {
    setBusy(true); setErr(null);
    try { const r = await api.setupCommit(folder); setNote(r); await onReady(folder, r.state); }
    catch (e) { setErr(String(e.message ?? e)); } finally { setBusy(false); }
  };
  const recheck = () => load(folder);

  const roles = rdy?.workflows?.find((f) => f.id === wf)?.roles ?? [];
  const said = () => task.trim() || name.trim(); // a job needs a name or a task — either stands in for the other
  const ready = rdy?.factory === 'ready' && wf && said() && roles.every((r) => does[r.id]);

  // Simple mode maps a builder + N reviewers onto a workflow with exactly one editing role and N
  // reviewing roles: a single-reviewer build workflow for N=1, a crew workflow for N≥2. Only counts
  // the project's factory actually offers are available, and Windows is capped at one reviewer
  // (the engine refuses a concurrent crew there).
  const workflows = rdy?.workflows ?? [];
  const editors = (w) => w.roles.filter((r) => !r.reads);
  const revsOf = (w) => w.roles.filter((r) => r.reads);
  const fits = (w, n) => editors(w).length === 1 && revsOf(w).length === n;
  // Prefer the named build/crew workflow, so one reviewer runs "Build a feature", not whichever
  // one-reviewer workflow sorts first ("Fix a bug"). Fall back to shape for a custom factory.
  const wfForReviewers = (n) => { const want = n === 1 ? 'feature' : `crew${n}`; return workflows.find((w) => w.id === want && fits(w, n)) ?? workflows.find((w) => fits(w, n)); };
  const maxReviewers = (rdy?.windows ? [1] : [1, 2, 3]).filter((n) => wfForReviewers(n)).pop() ?? 0;
  const simpleWf = wfForReviewers(reviewers.length);
  const simpleReady = rdy?.factory === 'ready' && builder && reviewers.length >= 1 && !!simpleWf && said();

  const common = () => {
    const budget = { ...(Number(steps) > 0 ? { steps: Number(steps) } : {}), ...(Number(mins) > 0 ? { minutes: Number(mins) } : {}) };
    const classes = (s) => s.split(',').map((c) => c.trim().toLowerCase()).filter(Boolean);
    const guard = deny.trim() || ask.trim() ? { deny: classes(deny), ask: classes(ask) } : null;
    return { task: task.trim() || name.trim(), name: name.trim() || undefined, goal: goal.trim(), budget, guard, capacityOptIn: optIn };
  };
  const launch = async (opts) => { setErr(null); setBusy(true); try { await api.startManaged(folder, opts); onClose(); } catch (e) { setErr(String(e.message ?? e)); } finally { setBusy(false); } };
  const start = () => launch({ ...common(), workflow: wf, does, standins });
  const startSimple = () => {
    const w = simpleWf;
    const ed = editors(w)[0].id;
    const rv = revsOf(w).map((r) => r.id);
    const d = { [ed]: builder, ...Object.fromEntries(rv.map((id, i) => [id, reviewers[i]])) };
    // No stand-ins: a reviewer standing in for the builder would review its own work.
    launch({ ...common(), workflow: w.id, does: d, standins: [] });
  };

  const commonFields = (
    <>
      <label>Name <span className="muted">(optional — shown on the job card)</span><input value={name} onChange={(e) => setName(e.target.value)} placeholder="Defaults to the task" /></label>
      <label>Task<input value={task} onChange={(e) => setTask(e.target.value)} placeholder="What should it build?" /></label>
      <label>Goal <span className="muted">(when is it done)</span><input value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="Optional — defaults to the task" /></label>
      <label>Step budget <span className="muted">(blank = 40)</span><input value={steps} onChange={(e) => setSteps(e.target.value.replace(/\D/g, ''))} placeholder="40" /></label>
      <label>Minute budget <span className="muted">(blank = 120)</span><input value={mins} onChange={(e) => setMins(e.target.value.replace(/\D/g, ''))} placeholder="120" /></label>
      <label>Never allow <span className="muted">(comma-separated, e.g. push, delete)</span><input value={deny} onChange={(e) => setDeny(e.target.value)} placeholder="optional" /></label>
      <label>Ask me first <span className="muted">(e.g. spend, network)</span><input value={ask} onChange={(e) => setAsk(e.target.value)} placeholder="optional" /></label>
      <label className="check"><input type="checkbox" checked={optIn} onChange={(e) => setOptIn(e.target.checked)} /> Run even when an agent's usage can't be measured</label>
    </>
  );

  return (
    <dialog className="modal newjob" ref={dlg} onClose={onClose} onCancel={(e) => { e.preventDefault(); if (editing) setEditing(false); else onClose(); }}>
      <div className="newjob-head"><strong>New self-driving job</strong><button onClick={onClose}>✕</button></div>
      {err && <p className="error">{err}</p>}
      {!folder ? (
        <button className="pick" onClick={pick}>Pick a project folder…</button>
      ) : (
        <>
          <div className="newjob-folder"><code className="folder">{folder}</code><button className="linkish" onClick={pick}>Change</button></div>
          {rdy?.subdir ? <p className="muted">The job runs from the repository root <code>{rdy.root}</code>.</p> : null}
          {editing ? (
            <WorkflowEditor folder={folder} onClose={() => setEditing(false)} onChanged={(state) => { if (state) onReady(folder, state); }} />
          ) : (
          <>
          {!rdy ? <p className="muted">Checking the project…</p> : (
            <SetupGate
              rdy={rdy} preview={preview} note={note} busy={busy}
              onInit={makeRepo} onSetup={setUp} onCommit={commitSetup} onRecheck={recheck} onEdit={rdy.git && !rdy.subdir ? () => setEditing(true) : null}
            />
          )}
          {rdy?.factory === 'ready' && rdy.head && (
            <>
              <p className="muted wf-link">Need a different workflow? <button className="linkish" onClick={() => setEditing(true)}>Add or edit workflows</button></p>
              {rdy.dirty && !hideDirty && <p className="warn-note">Uncommitted changes other than the setup are left out of the job. If the factory isn't committed yet, the job runs from a snapshot of it — commit the setup on your branch before you merge the job back.<button className="note-x" title="Dismiss" onClick={() => setHideDirty(true)}>✕</button></p>}
              <div className="mode-tabs" role="tablist">
                <button role="tab" className={mode === 'simple' ? 'tab on' : 'tab'} aria-selected={mode === 'simple'} onClick={() => setMode('simple')}>Simple</button>
                <button role="tab" className={mode === 'advanced' ? 'tab on' : 'tab'} aria-selected={mode === 'advanced'} onClick={() => setMode('advanced')}>Advanced</button>
              </div>
              {mode === 'simple' ? (
                <>
                  <label>Builder <span className="muted">(writes the change)</span>
                    <select value={builder} onChange={(e) => { const b = e.target.value; setBuilder(b); setReviewers((s) => { const kept = s.filter((n) => n !== b); if (kept.length || !b) return kept; const alt = seats.find((a) => a.name !== b); return alt ? [alt.name] : []; }); }}>
                      <option value="">choose…</option>
                      {seats.map((a) => <option key={a.name} value={a.name}>{a.label}</option>)}
                    </select>
                  </label>
                  <fieldset className="standins">
                    <legend>Reviewers <span className="muted">{maxReviewers > 1 ? `(read the change at once, up to ${maxReviewers})` : '(read the change)'}</span></legend>
                    {maxReviewers === 0 ? <p className="muted">This project's factory has no build-and-review workflow. Use Advanced.</p>
                      : seats.filter((a) => a.name !== builder).length === 0 ? <p className="muted">Only one worker is set up, so no one is left to review. Add another worker, or use Advanced for a single-worker run.</p>
                        : seats.filter((a) => a.name !== builder).map((a) => {
                          const on = reviewers.includes(a.name);
                          return <label key={a.name} className="check"><input type="checkbox" checked={on} disabled={!on && reviewers.length >= maxReviewers} onChange={(e) => setReviewers((s) => (e.target.checked ? [...s, a.name] : s.filter((n) => n !== a.name)))} /> {a.label}</label>;
                        })}
                    {rdy.windows && maxReviewers > 0 && <p className="muted">On Windows a crew can't run reviewers at once, so Simple takes one reviewer here.</p>}
                  </fieldset>
                  {commonFields}
                  {simpleWf && <p className="muted">Runs the “{simpleWf.name}” workflow. Each reviewer uses a step of the budget.</p>}
                  {!simpleReady && <p className="muted">{
                    !builder ? 'Pick a builder.'
                      : seats.filter((a) => a.name !== builder).length === 0 ? 'Add a second worker so one can review, or use Advanced for a single-worker run.'
                        : reviewers.length < 1 ? 'Pick at least one reviewer.'
                          : !simpleWf ? `This factory has no build-and-review workflow for ${reviewers.length} reviewer${reviewers.length === 1 ? '' : 's'}. Pick a different number, or use Advanced.`
                            : !said() ? 'Add a name or a task.' : ''
                  }</p>}
                  <button className="pick" disabled={!simpleReady || busy} onClick={startSimple}>{busy ? 'Starting…' : 'Start'}</button>
                </>
              ) : (
                <>
                  <label>Workflow<select value={wf} onChange={(e) => { const id = e.target.value; setWf(id); const w = rdy.workflows.find((f) => f.id === id); const pre = fillDoes(w, seats); const keep = new Set((w?.roles ?? []).map((r) => r.id)); setDoes((d) => { const next = { ...pre }; for (const [k, v] of Object.entries(d)) if (keep.has(k) && v) next[k] = v; return next; }); }}>{rdy.workflows.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</select></label>
                  {roles.map((r) => (
                    <label key={r.id}>Worker for <b>{r.id}</b>{r.reads ? ' (reviews)' : ''}
                      <select value={does[r.id] ?? ''} onChange={(e) => setDoes((d) => ({ ...d, [r.id]: e.target.value }))}>
                        <option value="">choose…</option>
                        {seats.map((a) => <option key={a.name} value={a.name}>{a.label}</option>)}
                      </select>
                    </label>
                  ))}
                  {commonFields}
                  {seats.length > 1 && (
                    <fieldset className="standins">
                      <legend>Stand-ins <span className="muted">(take over a role when its agent runs out of capacity)</span></legend>
                      {seats.map((a) => (
                        <label key={a.name} className="check"><input type="checkbox" checked={standins.includes(a.name)} onChange={(e) => setStandins((s) => (e.target.checked ? [...new Set([...s, a.name])] : s.filter((n) => n !== a.name)))} /> {a.label}</label>
                      ))}
                    </fieldset>
                  )}
                  {!ready && <p className="muted">{!wf ? 'Pick a workflow.' : !said() ? 'Add a name or a task.' : 'Choose a worker for each role.'}</p>}
                  <button className="pick" disabled={!ready || busy} onClick={start}>{busy ? 'Starting…' : 'Start'}</button>
                </>
              )}
            </>
          )}
          </>
          )}
        </>
      )}
    </dialog>
  );
}

// The readiness guide: whatever stands between a picked folder and a runnable job — not a repo, no
// factory, a faulty factory, or no commit yet — with the one action that moves it forward. Setup
// writes files and never commits; the only commit offered is an unborn repo's first one.
// Add a standard workflow to a project's factory, or edit one in place. Its own dialog (the UI keeps
// forms in dialogs). Adding is create-only through the engine; editing writes over one workflow page
// after the main process validates it. onChanged carries the fresh readiness back so the gate updates.
function WorkflowEditor({ folder, onClose, onChanged }) {
  const [templates, setTemplates] = useState([]);
  const [list, setList] = useState([]);
  const [addId, setAddId] = useState('');
  const [editFile, setEditFile] = useState('');
  const [text, setText] = useState('');
  const [prev, setPrev] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [msg, setMsg] = useState(null);

  const refresh = async () => {
    const t = await api.workflowTemplates().catch(() => []);
    const l = await api.workflowList(folder).catch((e) => { setErr(String(e.message ?? e)); return { workflows: [] }; });
    setTemplates(t); setList(l.workflows);
    setAddId((cur) => cur || t.find((x) => x.id === 'feature')?.id || t[0]?.id || '');
  };
  useEffect(() => { refresh(); }, [folder]); // eslint-disable-line react-hooks/exhaustive-deps

  const pickEdit = (file) => { setEditFile(file); const w = list.find((x) => x.file === file); setText(w?.text ?? ''); setPrev(w?.text ?? null); setErr(null); setMsg(null); };
  const doAdd = async () => {
    setBusy(true); setErr(null); setMsg(null);
    try { const r = await api.workflowAdd(folder, addId); const refused = r.refused?.length ? ` Could not write ${r.refused.map((x) => x.file).join(', ')}.` : ''; setMsg(`${r.done.length ? `Added ${r.done.join(', ')}.` : 'Those pages were already here.'}${refused}${r.runs ? ' A job can run it now.' : ''}`); await refresh(); onChanged?.(r.state); }
    catch (e) { setErr(String(e.message ?? e)); } finally { setBusy(false); }
  };
  const doSave = async () => {
    setBusy(true); setErr(null); setMsg(null);
    try { const r = await api.workflowSave(folder, editFile, text, prev); setPrev(r.text ?? text); if (r.text != null) setText(r.text); setMsg(r.runs ? 'Saved. A job can run it now.' : 'Saved, but no step is done by a role that edits or reviews, so a job still can’t run it.'); await refresh(); onChanged?.(r.state); }
    catch (e) { setErr(String(e.message ?? e)); } finally { setBusy(false); }
  };

  return (
    <div className="wf-editor">
      <div className="newjob-head"><strong>Workflows</strong><button onClick={onClose}>✕</button></div>
      {err && <p className="error">{err}</p>}
      {msg && <p className="setup-note">{msg}</p>}
      <fieldset className="wf-add">
        <legend>Add a standard workflow</legend>
        <div className="actions">
          <select value={addId} onChange={(e) => setAddId(e.target.value)}>
            {templates.map((t) => <option key={t.id} value={t.id}>{t.name}{t.does ? ` — ${t.does}` : ''}</option>)}
          </select>
          <button className="pick" disabled={!addId || busy} onClick={doAdd}>{busy ? 'Adding…' : 'Add'}</button>
        </div>
        <p className="muted">Adds <code>{`factory/workflows/${addId || '…'}.md`}</code> (and any role it needs), without replacing a file.</p>
      </fieldset>
      <fieldset className="wf-edit">
        <legend>Edit a workflow</legend>
        {list.length === 0 ? <p className="muted">No workflow pages here yet. Add one above.</p> : (
          <>
            <label>Workflow
              <select value={editFile} onChange={(e) => pickEdit(e.target.value)}>
                <option value="">choose…</option>
                {list.map((w) => <option key={w.file} value={w.file}>{w.file}</option>)}
              </select>
            </label>
            {editFile && (
              <>
                <textarea className="wf-text" value={text} spellCheck={false} onChange={(e) => setText(e.target.value)} rows={18} />
                <button className="pick" disabled={busy || text === prev} onClick={doSave}>{busy ? 'Saving…' : 'Save'}</button>
              </>
            )}
          </>
        )}
      </fieldset>
    </div>
  );
}

function SetupGate({ rdy, preview, note, busy, onInit, onSetup, onCommit, onRecheck, onEdit }) {
  const banner = note ? (
    <div className="setup-note">
      <p><strong>{note.committed.length}</strong> file{note.committed.length === 1 ? '' : 's'} committed.{note.excluded.length ? ` ${note.excluded.length} secret-looking file${note.excluded.length === 1 ? '' : 's'} left out: ${note.excluded.join(', ')}.` : ''}</p>
    </div>
  ) : null;
  const gate = pickGate();
  return <>{banner}{gate}</>;

  function pickGate() {
  if (rdy.git && rdy.subdir && rdy.factory !== 'ready') return <p className="warn-note">This folder is inside a larger Git repository (<code>{rdy.root}</code>). Open the repository root instead, so setup doesn't touch the rest of it.</p>;
  if (!rdy.git) return (
    <div className="setup-gate">
      <p>This folder isn't a Git repository yet. A job works from a commit, so Dispatcher needs one here.</p>
      <button className="pick" disabled={busy} onClick={onInit}>{busy ? 'Starting Git…' : 'Make it a Git repository'}</button>
    </div>
  );
  if (rdy.factory === 'faulty') return (
    <div className="setup-gate">
      <p className="error">This project's factory has a fault, so no job can run yet: {rdy.detail}</p>
      {onEdit && <button className="pick" disabled={busy} onClick={onEdit}>Edit a workflow…</button>}
    </div>
  );
  if (rdy.factory === 'no-workflow') return (
    <div className="setup-gate">
      <p>This project's factory has no workflow a job can run. Add one — Dispatcher writes <code>factory/workflows/…</code> and nothing else — then start the job.</p>
      {onEdit && <button className="pick" disabled={busy} onClick={onEdit}>Add a workflow…</button>}
    </div>
  );
  if (rdy.factory === 'none') return (
    <div className="setup-gate">
      <p>This project has no Dispatcher setup yet. Dispatcher adds the missing files — it changes, deletes and commits nothing. Committing is left to you or the agent.</p>
      {preview && preview.files?.length > 0 && (
        <details className="setup-files"><summary>{preview.files.length} file{preview.files.length === 1 ? '' : 's'} will be added</summary>
          <ul className="files">{preview.files.map((x) => <li key={x.file}><code>{x.file}</code> <span className="muted">— {x.why}</span></li>)}</ul>
        </details>
      )}
      <button className="pick" disabled={busy} onClick={onSetup}>{busy ? 'Setting up…' : 'Set up'}</button>
    </div>
  );
  // Factory is ready but the repo has no commit at all. A job runs from a commit, so this one case
  // still needs one — offered explicitly, or make it yourself and re-check. Setup is already written.
  if (!rdy.head) return (
    <div className="setup-gate">
      <p>The setup files are here. A job runs from a commit and this project has none yet. Make the first commit, or commit it yourself and check again.</p>
      <div className="actions">
        <button className="pick" disabled={busy} onClick={onCommit}>{busy ? 'Committing…' : 'Make the first commit'}</button>
        <button disabled={busy} onClick={onRecheck}>Check again</button>
      </div>
    </div>
  );
  return null;
  }
}
