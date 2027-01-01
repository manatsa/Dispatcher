// The job board: every `run` task across every project, as cards for a screen (the desktop
// Dashboard or `dispatcher board`). Reads only. One unreadable task never sinks the rest.
import fs from 'node:fs';
import path from 'node:path';
import { home, load, alive, chunk } from './run.mjs';
import { taskOf, WORDS as LABEL } from './tasks.mjs';
import { clean, cleanLines } from './keys.mjs';
import { signOf, newestOf } from './pulse.mjs';
import { whereTo, NO_NEXT } from './flow.mjs';
import { isManaged, manageOf, control, requests, ownerOf, latched, blockReason, budgetBlock, retryable, doesFor, lastHandover, failedSeat } from './orchestrate.mjs';

// One word per state, and the colour family a card wears. Kept here, not in the engine's core,
// because how a thing looks is the screen's business.
const COLOR = { new: 'slate', running: 'green', failed: 'red', asks: 'amber', waits: 'amber', paused: 'blue', end: 'teal', done: 'teal' };
const h = (s) => clean(String(s ?? ''));
const line = (s) => (h(s).split('\n').find((l) => l.trim()) ?? '').trim().slice(0, 120);

// The activity of a structured-output (headless) worker: its events (the `.out` file) as the same
// feed the agent shows — each message and tool step in order — so the drawer can fold them like the
// agent does. Every field is key-safe (run through the redactors), and the raw `.out` is never sent;
// only these derived items. A file change keeps its hunk as a foldable body.
function liveItems(file, agent, folder) {
  const { items, live, error } = newestOf(file, agent, folder);
  const feed = items.map((i) => {
    const id = typeof i.id === 'string' ? i.id : null; // a stable key, so a diff's open/collapsed state stays put as the window slides
    if (i.kind === 'diff') return { t: 'diff', id, file: h(i.file), body: cleanLines([...(i.minus ?? []).map((l) => `- ${l}`), ...(i.plus ?? []).map((l) => `+ ${l}`)].join('\n')), state: i.state ?? null };
    if (i.kind === 'did') return { t: 'tool', id, what: h(i.what), state: i.state ?? null };
    return { t: 'text', id, text: cleanLines(String(i.text ?? '')) };
  }).filter((i) => (i.t === 'text' ? i.text.trim() : i.t === 'tool' ? i.what.trim() : true));
  if (live && live.trim()) feed.push({ t: 'text', text: cleanLines(live), live: true });
  if (error) feed.push({ t: 'error', text: line(error) });
  return feed;
}

// A live pulse per working agent, from real signs: whether it has finished (its done line is in), and
// how long since it last wrote anything. green = writing just now, amber = alive but quiet (not stuck:
// some agents print only at the end), teal = finished its turn. Between steps, one pulse for Dispatcher
// itself while it holds the driving lease. The screen animates these; here we only say what is true.
const GREEN_MS = 15_000;
function heartbeats(t, now, driving) {
  if (now?.running) {
    // The per-reviewer end records of a crew step. Each carries code/signal/error/timeout, so a reviewer
    // that crashed or timed out is seen AT ONCE — while its siblings still run — not mistaken for "done".
    const recs = new Map();
    try { for (const ln of fs.readFileSync(path.join(t.at, `${now.n}.done`), 'utf8').split('\n').filter(Boolean)) { try { const r = JSON.parse(ln); recs.set(r.k, r); } catch { /* torn line */ } } } catch { /* a single-worker step, or none ended yet */ }
    const members = now.crew?.length ? now.crew.map((c, k) => ({ name: c.worker, k, speaks: c.speaks })) : [{ name: now.worker, k: null, speaks: now.speaks }];
    return members.map(({ name, k, speaks }) => {
      const rec = k !== null ? recs.get(k) : null;
      // A structured-output worker's own error event (e.g. its tokens ran out) — never a text scan. Read
      // only when a member has a `.out`, so a clean exit 0 that also REPORTED an error still reads failed.
      const out = () => { if (!speaks) return null; try { return newestOf(path.join(t.at, k === null ? `${now.n}.out` : `${now.n}.${k}.out`), speaks, t.work); } catch { return null; } };
      if (rec) { // this member has already ended, while the joined step runs on
        const err = out()?.error;
        const bad = rec.timeout ? 'ran out of time' : rec.error ? line(rec.error) : (rec.code ?? rec.signal) !== 0 ? `ended with code ${rec.code ?? rec.signal}${err ? `: ${line(err)}` : ''}` : err ? `ended with an error: ${line(err)}` : '';
        return { name, k, status: bad ? 'failed' : 'done', quietMin: 0, ...(bad ? { reason: bad } : {}) };
      }
      // Still running. A structured-output worker may REPORT an error and keep going (agents retry), so
      // this is read from its own events (never a text scan) and shown as "error", not "failed", until it ends.
      const o = out();
      const err = o?.error;
      const reason = err ? line(err) : null;
      const sign = signOf(t.at, k === null ? now.n : `${now.n}.${k}`, now.began);
      const age = Date.now() - sign;
      const status = reason ? 'error' : age < GREEN_MS ? 'live' : 'quiet';
      return { name, k, status, quietMin: status === 'quiet' ? Math.floor(age / 60_000) : 0, ...(o?.plan ? { plan: o.plan } : {}), ...(reason ? { reason } : {}) };
    });
  }
  return driving ? [{ name: 'Dispatcher', status: 'live', self: true }] : []; // between steps: Dispatcher's own pulse while it drives
}

function card(t) {
  const o = taskOf(t);
  const now = o.steps.at(-1);
  let update = o.state === 'running' && now ? (now.crew?.length > 1 ? `${now.title}: ${now.crew.map((c) => c.worker).join(' and ')} are reviewing it` : `${now.title}: ${now.worker} is on it`)
    : o.state === 'failed' ? `Stopped: ${o.why}`
      : o.ask ? o.ask : o.stop ? o.stop : (LABEL[o.state] ?? o.state);
  const managed = isManaged(o.id);
  const members = t.does ? [...new Set(Object.values(doesFor(t)).filter(Boolean))] : []; // the agents the job works with now, with any handover stand-in in place of the one it replaced
  const drivable = managed || !!t.flow; // a workflow job can self-drive; a plain build/review cannot
  // A managed job whose state-deciding step was stopped by a person or the kill switch (not a genuine
  // failure) is retryable, so for the card it reads as paused, not failed. Only managed jobs: an
  // unmanaged CLI job keeps the real 'failed'. o.stopped is from the same step taskOf derived state from.
  const base = managed && o.state === 'failed' && (o.stopped || retryable(o.id, o.since)) ? 'paused' : o.state;
  let state = base;
  let label = LABEL[base] ?? base;
  let color = COLOR[base] ?? 'slate';
  let attention = ['asks', 'waits', 'failed'].includes(base);

  // The orchestration overlay: a managed job may be driving, paused, stopped, or waiting on a
  // request. It only adds to what the step records already say; it never contradicts a failure.
  const m = managed ? manageOf(o.id) : null;
  const reqs = drivable ? requests(o.id).map((r) => ({ reqId: r.reqId, kind: r.kind, text: h(r.text).slice(0, 2000), options: r.options, revision: r.revision })) : [];
  const c = drivable ? control(o.id) : {};
  const owner = drivable ? ownerOf(o.id) : null;
  const driving = !!owner && alive(owner.pid) && Date.now() < (owner.lease ?? 0);
  if (managed && m === null) { state = 'failed'; label = 'Overlay unreadable'; color = 'red'; update = 'The job overlay cannot be read, so the job is held.'; attention = true; }
  // A self-driving job whose last step ended early (no handover line) while its owner is still live is
  // mid auto-retry (orchestrate's drive re-runs a NO_NEXT step up to RETRIES), so it reads as driving, not
  // failed — a transient early exit must not flash the card red. Once drive() gives up it releases the
  // owner, so this never masks a job that is genuinely stuck failing.
  else if (drivable && base === 'failed' && driving && o.why === NO_NEXT && !latched() && !c.stop) { state = 'running'; label = 'Driving itself'; color = 'green'; attention = false; }
  else if (drivable && base !== 'failed') {
    if (latched()) { state = 'paused'; label = 'Held by the kill switch'; color = 'blue'; update = 'All jobs are stopped. Resume to go on.'; }
    else if (c.stop) { state = 'paused'; label = 'Stopped'; color = 'slate'; update = 'Stopped. Revive to go on.'; }
    else if (reqs.length) { state = 'waits'; label = reqs[0].kind === 'permission' ? 'Wants permission' : reqs[0].kind === 'signoff' ? 'Wants your sign-off' : 'Has a question for you'; color = 'amber'; attention = true; update = reqs[0].text; }
    else if (c.paused) { state = 'paused'; label = 'Paused'; color = 'blue'; update = 'Paused. Resume to go on.'; }
    else if (base === 'end') { state = 'end'; label = m?.goal ? 'Goal reached — your sign-off' : 'Done'; color = 'teal'; attention = !!m?.goal; }
    else if (driving) { label = 'Driving itself'; color = 'green'; }
    else if (blockReason(o.id, o)) { const r = blockReason(o.id, o); const bud = budgetBlock(o, m); state = 'paused'; label = bud ? 'Budget reached' : 'Held'; color = 'blue'; update = h(r); attention = !!bud; } // a budget cap needs a person to raise it (attention); a capacity hold clears itself (none). Say which, not a bare "Queued"
    else if (['new', 'paused', 'done'].includes(base)) { label = 'Queued'; color = 'slate'; update = m?.goal ? `Goal: ${h(m.goal).slice(0, 160)}` : update; }
  }

  // How far along the plan (0–100) for the card's five dots: by the position of the step the job is at
  // in the workflow (a count would inflate on a loop), 100 at the end. No workflow = no plan = null.
  let progress = null;
  // How far the worker is through its own to-do list this step (done/total), so the dots advance mid-step.
  const stepFrac = () => {
    if (!now?.running || now.crew?.length || !now.speaks || !t.at) return 0;
    try { const pl = newestOf(path.join(t.at, `${now.n}.out`), now.speaks, t.work).plan; return pl && pl.total ? Math.min(1, pl.done / pl.total) : 0; } catch { return 0; }
  };
  if (t.flow) {
    try { const w = whereTo(t); const tot = t.flow.steps.length || 1; const i = w.end ? tot : t.flow.steps.findIndex((s) => s.id === w.at?.id); progress = w.end ? 100 : Math.min(100, Math.max(0, Math.round(((i < 0 ? 0 : i) + stepFrac()) / tot * 100))); }
    catch { const b = m?.budget?.steps; const used = t.steps.filter((s) => s.role !== 'person').length; progress = b ? Math.min(100, Math.round((used / b) * 100)) : null; }
  }

  return {
    id: o.id,
    project: path.basename(t.project || '') || '(project)',
    projectPath: t.project || '',
    title: h(t.name || o.task).split('\n')[0].slice(0, 200),
    state,
    label,
    color,
    attention,
    update: h(String(update)).slice(0, 200),
    worker: o.worker ?? null,
    branch: o.branch ?? null,
    since: o.since ?? null,
    verdict: o.verdict ?? null,
    ask: o.ask ? h(o.ask).slice(0, 2000) : null, // the question dialog shows it in full; the card ellipsizes its own line
    // Each step the drawer turns into a collapsible log section. `n` addresses its files; `crew` gives
    // one section per reviewer of a joined step; `why` is the reason a finished step failed.
    steps: o.steps.map((s) => ({
      n: s.n, title: s.title, role: s.role, worker: s.worker, ok: s.ok, running: !!s.running, stopped: !!s.stopped,
      ...(s.why ? { why: h(s.why).slice(0, 200) } : {}),
      ...(s.crew ? { crew: s.crew.map((c) => ({ worker: c.worker, role: c.role, ok: c.ok, ...(c.speaks ? { speaks: c.speaks } : {}), ...(c.why ? { why: h(c.why).slice(0, 200) } : {}), ...(c.timeout ? { timeout: true } : {}) })) } : {}),
    })),
    ahead: o.ahead.length,
    progress,
    managed,
    drivable,
    driving,
    agents: members, // the distinct workers on this job
    group: members.length >= 2, // 2+ agents collaborating on one task: a group card
    // Whether the background driver should leave this job alone. A stopped/killed step is state
    // 'paused' (retryable), so once the stop is lifted this goes false and the driver drives it again.
    blocked: drivable ? (!!blockReason(o.id, o) || ['failed', 'end', 'waits', 'asks'].includes(state)) : true,
    goal: m?.goal ? h(m.goal).slice(0, 300) : null,
    revision: m?.revision ?? 0,
    budget: m?.budget ?? null,
    overBudget: !!(m && budgetBlock(o, m)), // the card offers "Raise budget" instead of a no-op Resume
    standins: m?.standins ?? [], // stand-ins the person pre-approved; the card offers "Give to another agent" when any exist
    handover: managed ? lastHandover(o.id) : null, // the latest role handover, for the card and drawer to show
    handTarget: managed && o.state === 'failed' ? failedSeat(o.steps.at(-1)) : null, // the one agent "Give to another agent" hands off — the failing seat (a held job hands over by itself at the gate)
    beats: heartbeats(t, now, driving), // one live pulse per working agent, for the card's heartbeat dots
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
      if (control(id).archived) continue; // a closed job is kept on disk but hidden from the board
      out.push(card(load(id)));
    } catch (e) {
      out.push({ id, project: '', projectPath: '', title: id, state: 'broken', label: 'Could not read', color: 'red', attention: true, update: h(e.message).slice(0, 200), worker: null, branch: null, since: null, verdict: null, ask: null, steps: [], ahead: 0, requests: [], broken: true });
    }
  }
  return out;
}

// A job's live log, read incrementally from `offset` and only up to the last complete line
// (so a secret inside the partial line can't be cut mid-pattern). `next` is where to resume.
// `step` and `member` (both optional, non-negative integers) pick one section's stream: a given
// step number, and within it one reviewer `k` of a joined step. Without them it reads the newest step.
export function jobLog(id, offset = 0, step, member) {
  const t = load(id); // validates the id; throws if gone, caller isolates
  const last = t.steps.at(-1);
  if (!last) return { text: '', next: 0, done: true, running: false, step: 0, file: null };
  const sel = Number.isInteger(step) && step >= 0;
  const mem = Number.isInteger(member) && member >= 0;
  let n, here;
  if (sel) { n = step; here = t.steps.find((s) => s.n === n) ?? last; }
  else { const starts = fs.readdirSync(t.at).filter((f) => /^\d+\.start$/.test(f)).map((f) => parseInt(f, 10)); n = starts.length ? Math.max(...starts) : 0; here = t.steps.find((s) => s.n === n) ?? last; } // ended steps drop `n`; the newest .start is this step
  const running = !!here.running;
  const base = { done: !running, running, step: n };
  const pre = mem ? `${n}.${member}` : `${n}`;
  // A structured-output worker streams its events to `.out`, never to `.md`/`.log`, so until its
  // handover `.md` lands the drawer would see nothing. Render those events to plain, key-safe lines
  // (a full snapshot each poll, file 'out' — the caller replaces rather than appends).
  // `speaks` is read from the `.start` record, not the step: a finished step's `.json` drops it (and
  // on error its handover `.md` is empty), so only the start file can still say the worker streams events.
  const started = (() => { try { return JSON.parse(fs.readFileSync(path.join(t.at, `${n}.start`), 'utf8')); } catch { return {}; } })();
  const speaks = mem ? started.crew?.[member]?.speaks : started.speaks;
  const out = path.join(t.at, `${pre}.out`);
  let md = path.join(t.at, `${pre}.md`);
  let log = path.join(t.at, `${pre}.log`);
  // A headless worker's whole feed lives in `.out` (its handover `.md` is only the final message, and
  // is empty on error), so read `.out` throughout — running and finished — to show all of its activity.
  if (speaks && fs.existsSync(out)) {
    return { items: liveItems(out, speaks, t.work), next: 0, file: 'out', ...base };
  }
  if (!sel && !mem && !fs.existsSync(md) && !fs.existsSync(log) && (fs.existsSync(path.join(t.at, `${n}.0.md`)) || fs.existsSync(path.join(t.at, `${n}.0.log`)))) { md = path.join(t.at, `${n}.0.md`); log = path.join(t.at, `${n}.0.log`); }
  // `which` names the source so the caller can reset its offset when the step hands over from
  // the stderr `.log` to the handover `.md`: the two files share no byte offset.
  const which = fs.existsSync(md) && fs.statSync(md).size ? 'md' : (fs.existsSync(log) ? 'log' : 'md');
  const src = which === 'md' ? md : log;
  const tag = { ...base, file: which };
  if (!fs.existsSync(src)) return { text: '', next: offset, ...tag };
  const CAP = 1 << 16;
  // Read one byte before `offset` too, so we can tell whether we are resuming mid-line (the byte
  // before us is not a newline). That happens only after suppressing a line longer than the window:
  // we must then drop the rest of that line, or its straddling tail could be released on its own.
  const probe = offset > 0 ? offset - 1 : 0;
  const got = chunk(src, probe, CAP + 1);
  const size = got.size;
  const rotated = offset > 0 && got.start === 0; // the file was replaced and is now shorter than `offset`
  let data = got.buf, from = got.start, midline = false;
  if (offset > 0 && !rotated) { midline = got.buf[0] !== 0x0a; data = got.buf.subarray(1); from = got.start + 1; }
  if (midline) { // still inside an over-long line: drop through its end before releasing anything
    const first = data.indexOf(0x0a);
    if (first < 0) return { text: '', next: from + data.length, ...tag };
    data = data.subarray(first + 1); from += first + 1;
  }
  const atEof = from + data.length >= size; // read right up to the current end of file
  const nl = data.lastIndexOf(0x0a); // last newline as a raw byte, so UTF-8 decoding can't shift the cut
  let emit, consumed;
  if ((running || !atEof) && nl < 0) {
    // No line boundary and more is still coming (or the file is longer than one read): hold the
    // partial line so a secret in it can't be cut mid-pattern. If a single line is itself longer
    // than the read window it would stall forever, so note it and skip past it (we land mid-line,
    // and the next read drops the remainder via the `midline` path above).
    if (data.length >= CAP) { emit = '[a line too long to show was hidden]\n'; consumed = data.length; } else { emit = ''; consumed = 0; }
  } else if (running || !atEof) {
    emit = data.subarray(0, nl + 1).toString('utf8'); consumed = nl + 1; // release whole lines, hold the rest
  } else {
    emit = data.toString('utf8'); consumed = data.length; // finished step, read to EOF: flush the lot
  }
  return { text: cleanLines(emit), next: from + consumed, ...tag };
}
