// The job board: every `run` task across every project, as cards for a screen (the desktop
// Dashboard or `dispatcher board`). Reads only. One unreadable task never sinks the rest.
import fs from 'node:fs';
import path from 'node:path';
import { home, load } from './run.mjs';
import { taskOf } from './tasks.mjs';
import { clean, cleanLines } from './keys.mjs';

// One word per state, and the colour family a card wears. Kept here, not in the engine's core,
// because how a thing looks is the screen's business.
const LABEL = { new: 'Starting', running: 'At work', failed: 'Stopped', asks: 'Has a question for you', waits: 'Waits for you', paused: 'Paused between steps', end: 'Done', done: 'Built, in its own branch' };
const COLOR = { new: 'slate', running: 'green', failed: 'red', asks: 'amber', waits: 'amber', paused: 'blue', end: 'teal', done: 'teal' };
const h = (s) => clean(String(s ?? ''));

function card(t) {
  const o = taskOf(t);
  const now = o.steps.at(-1);
  const update = o.state === 'running' && now ? `${now.title}: ${now.worker} is on it`
    : o.state === 'failed' ? `Stopped: ${o.why}`
      : o.ask ? o.ask : o.stop ? o.stop : (LABEL[o.state] ?? o.state);
  return {
    id: o.id,
    project: path.basename(t.project || '') || '(project)',
    projectPath: t.project || '',
    title: h(o.task).split('\n')[0].slice(0, 200),
    state: o.state,
    label: LABEL[o.state] ?? o.state,
    color: COLOR[o.state] ?? 'slate',
    attention: ['asks', 'waits', 'failed'].includes(o.state),
    update: h(update).slice(0, 200),
    worker: o.worker ?? null,
    branch: o.branch ?? null,
    since: o.since ?? null,
    verdict: o.verdict ?? null,
    ask: o.ask ? h(o.ask).slice(0, 300) : null,
    steps: o.steps.map((s) => ({ title: s.title, role: s.role, worker: s.worker, ok: s.ok, running: !!s.running })),
    ahead: o.ahead.length,
  };
}

// Every task on disk, newest id last, each isolated: a broken one becomes its own red card.
export function cards() {
  const runs = path.join(home(), 'runs');
  if (!fs.existsSync(runs)) return [];
  const out = [];
  for (const id of fs.readdirSync(runs).sort()) {
    const at = path.join(runs, id);
    try {
      if (!fs.existsSync(path.join(at, 'task.json'))) continue;
      out.push(card(load(id)));
    } catch (e) {
      out.push({ id, project: '', projectPath: '', title: id, state: 'broken', label: 'Could not read', color: 'red', attention: true, update: h(e.message).slice(0, 200), worker: null, branch: null, since: null, verdict: null, ask: null, steps: [], ahead: 0, broken: true });
    }
  }
  return out;
}

// A job's live log, read incrementally from `offset` and only up to the last complete line
// (so a secret inside the partial line can't be cut mid-pattern). `next` is where to resume.
export function jobLog(id, offset = 0) {
  const t = load(id); // validates the id; throws if gone, caller isolates
  const last = t.steps.at(-1);
  if (!last) return { text: '', next: 0, done: true, running: false };
  const starts = fs.readdirSync(t.at).filter((f) => /^\d+\.start$/.test(f)).map((f) => parseInt(f, 10)); // ended steps drop `n`; the newest .start is this step
  const n = starts.length ? Math.max(...starts) : 0;
  const md = path.join(t.at, `${n}.md`);
  const log = path.join(t.at, `${n}.log`);
  const file = fs.existsSync(md) && fs.statSync(md).size ? md : (fs.existsSync(log) ? log : md);
  if (!fs.existsSync(file)) return { text: '', next: offset, done: !last.running, running: !!last.running };
  const size = fs.statSync(file).size;
  let from = offset > size ? 0 : offset; // a new step rotates the file
  const len = Math.min(size - from, 1 << 16);
  let chunk = '';
  if (len > 0) {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, from);
    fs.closeSync(fd);
    chunk = buf.toString('utf8');
  }
  const nl = chunk.lastIndexOf('\n');
  // While the step still runs, hold any partial last line so a secret in it can't be cut; once
  // it is done nothing more comes, so flush the whole slice.
  const emit = last.running ? (nl >= 0 ? chunk.slice(0, nl + 1) : '') : chunk;
  const consumed = last.running ? (nl >= 0 ? Buffer.byteLength(emit, 'utf8') : 0) : len;
  return { text: cleanLines(emit), next: from + consumed, done: !last.running, running: !!last.running, step: n };
}
