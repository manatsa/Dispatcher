import React, { useState } from 'react';

const api = window.dispatcher;

// Core states kept as-is: no collapse to a single pass/fail glyph.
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
            <li key={i}>
              {e.what}
              {e.file && <code> {e.file}{e.line ? `:${e.line}` : ''}</code>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function App() {
  const [folder, setFolder] = useState(null);
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function run(f) {
    setBusy(true);
    setError(null);
    try {
      setResult(await api.audit(f));
    } catch (e) {
      setError(String(e.message ?? e));
      setResult(null);
    } finally {
      setBusy(false);
    }
  }

  async function pick() {
    const f = await api.pickFolder();
    if (!f) return;
    setFolder(f);
    run(f);
  }

  const rows = result?.rows ?? [];
  const met = result?.met ?? 0;

  return (
    <div className="app">
      <header>
        <span className="brand">■ Dispatcher</span>
        <button className="pick" onClick={pick} disabled={busy}>
          {folder ? 'Open another folder' : 'Open a project folder'}
        </button>
        {folder && <code className="folder">{folder}</code>}
        {folder && !busy && (
          <button className="refresh" onClick={() => run(folder)}>Re-check</button>
        )}
      </header>

      {busy && <p className="muted">Checking…</p>}
      {error && <p className="error">{error}</p>}

      {result && (
        <>
          <div className="score">
            <strong>{met}</strong> of <strong>{rows.length}</strong> rows hold
            {result.meets && <span className="all-good"> · meets the standard</span>}
          </div>
          <div className="rows">
            {rows.map((r) => <Row key={r.id} row={r} />)}
          </div>
        </>
      )}

      {!result && !busy && !error && (
        <p className="muted empty">Open a project folder to see what works, what is broken, and what is missing. Nothing is written.</p>
      )}
    </div>
  );
}
