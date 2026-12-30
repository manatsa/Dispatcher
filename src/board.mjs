// The job board: every `run` task across every project, as cards for a screen (the desktop
// Dashboard or `dispatcher board`). Reads only. One unreadable task never sinks the rest.
import fs from 'node:fs';
import path from 'node:path';
import { home, load, alive, chunk } from './run.mjs';
import { taskOf, WORDS as LABEL } from './tasks.mjs';
import { clean, cleanLines } from './keys.mjs';
import { isManaged, manageOf, control, requests, ownerOf, latched } from './orchestrate.mjs';

// One word per state, and the colour family a card wears. Kept here, not in the engine's core,
// because how a thing looks is the screen's business.
const COLOR = { new: 'slate', running: 'green', failed: 'red', asks: 'amber', waits: 'amber', paused: 'blue', end: 'teal', done: 'teal' };
const h = (s) => clean(String(s ?? ''));

function card(t) {
  const o = taskOf(t);
  const now = o.steps.at(-1);
  let update = o.state === 'running' && now ? `${now.title}: ${now.worker} is on it`
    : o.state === 'failed' ? `Stopped: ${o.why}`
      : o.ask ? o.ask : o.stop ? o.stop : (LABEL[o.state] ?? o.state);
  let state = o.state;
  let label = LABEL[o.state] ?? o.state;
  let color = COLOR[o.state] ?? 'slate';
  let attention = ['asks', 'waits', 'failed'].includes(o.state);

  // The orchestration overlay: a managed job may be driving, paused, stopped, or waiting on a
  // request. It only adds to what the step records already say; it never contradicts a failure.
  const managed = isManaged(o.id);
  const drivable = managed || !!t.flow; // a workflow job can self-drive; a plain build/review cannot
  const m = managed ? manageOf(o.id) : null;
  const reqs = drivable ? requests(o.id).map((r) => ({ reqId: r.reqId, kind: r.kind, text: h(r.text).slice(0, 300), options: r.options, revision: r.revision })) : [];
  const c = drivable ? control(o.id) : {};
  const owner = drivable ? ownerOf(o.id) : null;
  const driving = !!owner && alive(owner.pid) && Date.now() < (owner.lease ?? 0);
  if (drivable && o.state !== 'failed') {
    if (latched()) { state = 'paused'; label = 'Held by the kill switch'; color = 'blue'; update = 'All jobs are stopped. Resume to go on.'; }
    else if (c.stop) { state = 'paused'; label = 'Stopped'; color = 'slate'; update = 'Stopped. Revive to go on.'; }
    else if (reqs.length) { state = 'waits'; label = reqs[0].kind === 'permission' ? 'Wants permission' : reqs[0].kind === 'signoff' ? 'Wants your sign-off' : 'Has a question for you'; color = 'amber'; attention = true; update = reqs[0].text; }
    else if (c.paused) { state = 'paused'; label = 'Paused'; color = 'blue'; update = 'Paused. Resume to go on.'; }
    else if (o.state === 'end') { state = 'end'; label = m?.goal ? 'Goal reached — your sign-off' : 'Done'; color = 'teal'; attention = !!m?.goal; }
    else if (driving) { label = 'Driving itself'; color = 'green'; }
    else if (['new', 'paused', 'done'].includes(o.state)) { label = 'Queued'; color = 'slate'; update = m?.goal ? `Goal: ${h(m.goal).slice(0, 160)}` : update; }
  }

  return {
    id: o.id,
    project: path.basename(t.project || '') || '(project)',
    projectPath: t.project || '',
    title: h(o.task).split('\n')[0].slice(0, 200),
    state,
    label,
    color,
    attention,
    update: h(String(update)).slice(0, 200),
    worker: o.worker ?? null,
    branch: o.branch ?? null,
    since: o.since ?? null,
    verdict: o.verdict ?? null,
    ask: o.ask ? h(o.ask).slice(0, 300) : null,
    steps: o.steps.map((s) => ({ title: s.title, role: s.role, worker: s.worker, ok: s.ok, running: !!s.running })),
    ahead: o.ahead.length,
    managed,
    drivable,
    driving,
    goal: m?.goal ? h(m.goal).slice(0, 300) : null,
    revision: m?.revision ?? 0,
    requests: reqs,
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
  if (!last) return { text: '', next: 0, done: true, running: false, step: 0, file: null };
  const starts = fs.readdirSync(t.at).filter((f) => /^\d+\.start$/.test(f)).map((f) => parseInt(f, 10)); // ended steps drop `n`; the newest .start is this step
  const n = starts.length ? Math.max(...starts) : 0;
  const md = path.join(t.at, `${n}.md`);
  const log = path.join(t.at, `${n}.log`);
  // `which` names the source so the caller can reset its offset when the step hands over from
  // the stderr `.log` to the handover `.md`: the two files share no byte offset.
  const which = fs.existsSync(md) && fs.statSync(md).size ? 'md' : (fs.existsSync(log) ? 'log' : 'md');
  const file = which === 'md' ? md : log;
  const base = { done: !last.running, running: !!last.running, step: n, file: which };
  if (!fs.existsSync(file)) return { text: '', next: offset, ...base };
  const CAP = 1 << 16;
  const { buf, start, size } = chunk(file, offset, CAP);
  const atEof = start + buf.length >= size; // read right up to the current end of file
  const nl = buf.lastIndexOf(0x0a); // last newline as a raw byte, so UTF-8 decoding can't shift the cut
  let emit, consumed;
  if ((last.running || !atEof) && nl < 0) {
    // No line boundary and more is still coming (or the file is longer than one read): hold the
    // partial line so a secret in it can't be cut mid-pattern. If a single line is itself longer
    // than the read window it would stall forever, so suppress it rather than leak or hang.
    if (buf.length >= CAP) { emit = '[hidden]\n'; consumed = buf.length; } else { emit = ''; consumed = 0; }
  } else if (last.running || !atEof) {
    emit = buf.subarray(0, nl + 1).toString('utf8'); consumed = nl + 1; // release whole lines, hold the rest
  } else {
    emit = buf.toString('utf8'); consumed = buf.length; // finished step, read to EOF: flush the lot
  }
  return { text: cleanLines(emit), next: start + consumed, ...base };
}
