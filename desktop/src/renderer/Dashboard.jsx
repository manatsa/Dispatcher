import React, { useState, useEffect, useRef, useLayoutEffect } from 'react';

const api = window.dispatcher;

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

function JobDrawer({ job }) {
  const [log, setLog] = useState('');
  const [err, setErr] = useState(null);
  const cur = useRef({ step: null, next: 0 });
  const body = useRef(null);
  const atBottom = useRef(true);
  const [unread, setUnread] = useState(false);

  useEffect(() => {
    cur.current = { step: null, next: 0 };
    setLog(''); setUnread(false);
    let live = true, busy = false;
    const tick = async () => {
      if (busy || !live) return; busy = true;
      try {
        const r = await api.jobLog(job.id, cur.current.next);
        if (!live) return;
        if (r.error) setErr(r.error);
        else if (cur.current.step !== null && r.step !== cur.current.step) { setLog(''); cur.current = { step: r.step ?? null, next: 0 }; return; } // a new step: start its log over
        else {
          if (r.text) { setLog((l) => l + r.text); if (!atBottom.current) setUnread(true); }
          cur.current = { step: r.step ?? cur.current.step, next: r.next };
        }
      } catch (e) { if (live) setErr(String(e.message ?? e)); }
      finally { busy = false; }
    };
    tick();
    const h = setInterval(tick, 1200);
    return () => { live = false; clearInterval(h); };
  }, [job.id]);

  useLayoutEffect(() => {
    const el = body.current;
    if (el && atBottom.current) { el.scrollTop = el.scrollHeight; setUnread(false); }
  }, [log]);

  const onScroll = () => {
    const el = body.current;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (atBottom.current) setUnread(false);
  };

  return (
    <div className="drawer">
      {job.ask && <div className="drawer-ask"><strong>Asks:</strong> {job.ask}</div>}
      {job.verdict && <div className="muted">Last verdict: {job.verdict}</div>}
      <div className="steps-line">
        {job.steps.map((s, i) => (
          <span key={i} className={`step-chip ${s.running ? 'run' : s.ok ? 'ok' : 'bad'}`}>{s.title}{s.worker ? ` · ${s.worker}` : ''}</span>
        ))}
      </div>
      <div className="log" ref={body} onScroll={onScroll}>
        {err ? <span className="error">{err}</span> : (log || <span className="muted">Waiting for activity…</span>)}
      </div>
      {unread && <button className="unread" onClick={() => { const el = body.current; el.scrollTop = el.scrollHeight; setUnread(false); }}>↓ new activity</button>}
    </div>
  );
}

function JobCard({ job, open, onToggle, balloon }) {
  const last = useRef(job.update);
  const [fade, setFade] = useState(false);
  useEffect(() => {
    if (last.current !== job.update) { setFade(true); last.current = job.update; const t = setTimeout(() => setFade(false), 320); return () => clearTimeout(t); }
  }, [job.update]);

  return (
    <div data-flip={job.id} className={`job ${job.color} ${job.attention ? 'attn' : ''} ${job.state === 'running' ? 'live' : ''}`}>
      {balloon && <span className="balloon" title="needs you">!</span>}
      <button className="job-head" onClick={onToggle} aria-expanded={open}>
        <span className="dot" />
        <span className="job-main">
          <span className="job-top"><span className="project">{job.project}</span>{job.worker && <span className="chip">{job.worker}</span>}</span>
          <span className="job-title">{job.title}</span>
          <span className={`job-update ${fade ? 'fade' : ''}`}>{job.update}</span>
        </span>
        <span className="job-side">
          <span className="label">{job.label}</span>
          {job.steps.length > 0 && <Sparkline steps={job.steps} />}
        </span>
      </button>
      {open && <JobDrawer job={job} />}
    </div>
  );
}

export default function Dashboard() {
  const [jobs, setJobs] = useState(null);
  const [err, setErr] = useState(null);
  const [openId, setOpenId] = useState(null);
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
        const list = await api.board();
        if (!live) return;
        setJobs(list); setErr(null);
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

  if (err) return <p className="error">{err}</p>;
  if (!jobs) return <p className="muted">…</p>;
  if (jobs.length === 0) return (
    <p className="muted empty">No tracked jobs yet. A job appears here once you start one with <code>dispatcher run</code> in a project. The Run tab's sessions are ad-hoc and are not tracked jobs.</p>
  );

  // Freeze the order while a card's drawer is open, so a poll can't move what you're reading.
  let order;
  if (openId && orderRef.current.length) {
    const byId = new Map(jobs.map((j) => [j.id, j]));
    order = orderRef.current.filter((id) => byId.has(id)).map((id) => byId.get(id));
    for (const j of jobs) if (!orderRef.current.includes(j.id)) order.push(j);
  } else {
    order = ordered(jobs);
    orderRef.current = order.map((j) => j.id);
  }

  return (
    <div className="board" ref={host}>
      {order.map((job) => (
        <JobCard
          key={job.id}
          job={job}
          open={openId === job.id}
          balloon={popped.has(job.id)}
          onToggle={() => setOpenId((o) => (o === job.id ? null : job.id))}
        />
      ))}
    </div>
  );
}
