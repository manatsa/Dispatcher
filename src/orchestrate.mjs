// The parts that let a job run itself: who owns it, how many run at once, and the switch that
// stops them all. Pure files under the Dispatcher home, so two apps or a CLI never both drive
// one job. Nothing here is special to software — a team of any kind runs the same way.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { home, alive, lives, load, workers, start, stopRun, installed } from './run.mjs';
import { withPresets } from './who.mjs';
import { follow, flowOf, whereTo, crewSize, NO_NEXT, RETRIES } from './flow.mjs';
import { AGENTS } from './agents.mjs';
import { accounts, worst, FULL, askAccount } from './accounts.mjs';

const LEASE = 30_000; // an owner must renew within this, or a dead one may be taken over
const STALE_LOCK = 20_000; // a scheduler lock whose holder is gone this long is broken open
const SLOTS = 'queue';

const sleep = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* best effort */ } };
const dir = (...p) => path.join(home(), ...p);
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const writeAtomic = (f, obj) => { const t = `${f}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`; fs.writeFileSync(t, JSON.stringify(obj), { mode: 0o600 }); fs.renameSync(t, f); };
const me = () => ({ pid: process.pid, host: os.hostname(), up: os.uptime(), began: new Date().toISOString() });
// A lock's holder is gone if its pid is dead, or (across a reboot) its recorded uptime exceeds the machine's now.
const holderGone = (rec) => !rec || !alive(rec.pid) || (rec.host === os.hostname() && typeof rec.up === 'number' && os.uptime() < rec.up);

// ---- the shared scheduler lock: serialises admission, reclamation, and the stop-check/spawn ----
export function withSchedLock(fn, { tries = 200, wait = 25 } = {}) {
  const lock = dir(SLOTS, 'sched.lock');
  fs.mkdirSync(dir(SLOTS), { recursive: true });
  let fd;
  for (let i = 0; i < tries; i += 1) {
    try { fd = fs.openSync(lock, 'wx', 0o600); fs.writeSync(fd, JSON.stringify(me())); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const rec = readJson(lock);
      const old = rec?.began && Date.now() - Date.parse(rec.began) > STALE_LOCK;
      if (holderGone(rec) || old) { try { fs.rmSync(lock, { force: true }); } catch { /* another took it */ } continue; }
      sleep(wait);
    }
  }
  if (fd === undefined) throw new Error('the scheduler is busy; try again');
  try { return fn(); } finally { try { fs.closeSync(fd); } catch { /* */ } try { fs.rmSync(lock, { force: true }); } catch { /* */ } }
}

// ---- one owner per job, with a generation token every command must carry ----
const lockOf = (id) => dir('runs', id, 'owner.lock');

// Take ownership of a job. Succeeds if it is free, or if the current owner is gone and may be
// reclaimed. Returns a handle { id, gen } whose gen proves this acquisition; a later reclaimer
// mints a new gen, so an older handle can no longer renew, release or command the job.
export function acquire(id) {
  const lock = lockOf(id);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const claim = () => { const gen = crypto.randomUUID(); const rec = { ...me(), gen, lease: Date.now() + LEASE }; fs.writeFileSync(lock, JSON.stringify(rec), { flag: 'wx', mode: 0o600 }); return { id, gen }; };
  try { return claim(); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  // Taken. Only reclaim under the scheduler lock, re-reading inside it so two reclaimers can't both win.
  return withSchedLock(() => {
    const rec = readJson(lock);
    const gen = crypto.randomUUID();
    const take = () => { writeAtomic(lock, { ...me(), gen, lease: Date.now() + LEASE }); return { id, gen }; };
    if (!rec) return take(); // freed between the wx attempt and the lock
    const reclaimable = Date.now() > (rec.lease ?? 0) && holderGone(rec); // expired lease AND a dead owner
    if (!reclaimable) throw new Error(`job ${id} is owned by pid ${rec.pid}`);
    return take();
  });
}

const mine = (id, gen) => { const rec = readJson(lockOf(id)); return rec && rec.gen === gen; };

// Renew the lease. Fails (returns false) if this handle is no longer the owner.
export function renew({ id, gen }) {
  const lock = lockOf(id);
  const rec = readJson(lock);
  if (!rec || rec.gen !== gen) return false;
  writeAtomic(lock, { ...rec, lease: Date.now() + LEASE });
  return true;
}

// Give up ownership. A stale handle (someone else reclaimed) removes nothing.
export function release({ id, gen }) { if (mine(id, gen)) { try { fs.rmSync(lockOf(id), { force: true }); } catch { /* */ } return true; } return false; }

export const ownerOf = (id) => readJson(lockOf(id));

// ---- admission: a fixed set of slots, claimed under the scheduler lock ----
const slotFile = (k) => dir(SLOTS, `slot-${k}`);

// Claim one of `cap` slots for a job. Returns true if admitted, false if all slots are taken
// (the job stays queued, no worker spawned). A slot a dead process left is reclaimed.
export function admit(id, cap) {
  return withSchedLock(() => {
    fs.mkdirSync(dir(SLOTS), { recursive: true });
    let free = -1;
    for (let k = 0; k < cap; k += 1) {
      const rec = readJson(slotFile(k));
      if (rec && rec.id === id) return true; // already holds a slot
      // A slot is free when empty, or when its owner is gone AND that job's worker is verified stopped —
      // a dead owner can leave a worker still running, and its slot stays reserved until that worker ends.
      if (!rec || (holderGone(rec) && runnersOf(rec.id).length === 0)) { if (free < 0) free = k; }
    }
    if (free < 0) return false;
    writeAtomic(slotFile(free), { id, ...me() });
    return true;
  });
}

// Release the slot a job holds (after its worker is verified stopped).
export function unslot(id, cap = 64) {
  return withSchedLock(() => {
    for (let k = 0; k < cap; k += 1) { const rec = readJson(slotFile(k)); if (rec && rec.id === id) { try { fs.rmSync(slotFile(k), { force: true }); } catch { /* */ } return true; } }
    return false;
  });
}

// ---- the kill switch: latch the flag, then stop every running worker ----
const flag = () => dir(SLOTS, 'stop.flag');
const managedIds = () => { const r = dir('runs'); return fs.existsSync(r) ? fs.readdirSync(r).filter((id) => fs.existsSync(manageFile(id))) : []; };
// The live WORKER of each running step of a job — the agent process itself, read from `<n>.pid`,
// not load()'s step.pid (which is the supervisor when it is alive). Stopping must end the worker,
// never the supervisor: on the desktop the supervisor is the app's own process. Verified with
// lives() against the started-at facts, so a reused pid is not mistaken for the worker.
const runnersOf = (id) => {
  let run; try { run = load(id); } catch { return []; }
  const out = [];
  for (const s of run.steps.filter((x) => x.running)) {
    const at = dir('runs', id);
    const begun = readJson(path.join(at, `${s.n}.start`)) ?? {};
    let wpid; try { wpid = Number(fs.readFileSync(path.join(at, `${s.n}.pid`), 'utf8')); } catch { continue; }
    if (!wpid) continue;
    const group = process.platform === 'win32' ? wpid : -wpid; // the worker's whole process group
    if (lives(group, { began: begun.began, up: begun.up, slack: 300_000 })) out.push({ id, n: s.n, wpid, began: begun.began, up: begun.up, group });
  }
  return out;
};
// Signal every running worker (a whole managed job, or just one). stopRun ends the worker's whole
// process group, so a test run or a server it started goes with it; it escalates to SIGKILL on its own.
export function stopWorkers(only = null) {
  const hit = [];
  for (const id of only ? [only] : managedIds()) for (const r of runnersOf(id)) {
    try { writeAtomic(dir('runs', id, `${r.n}.stop`), { at: new Date().toISOString(), ...me() }); } catch { /* the kill still matters more than the marker */ } // record the INTENT to stop before signalling, so step() knows this was deliberate however the worker exits
    stopRun(r.wpid, { group: true, began: r.began, up: r.up }); // pass the start facts so a reused pid is not killed (matters on Windows, where the group kill has no age guard)
    hit.push(id);
  }
  return [...new Set(hit)];
}
// Managed jobs whose worker is still alive — call after stopWorkers to report what would not stop.
export const survivors = () => managedIds().filter((id) => runnersOf(id).length > 0);
// Survivors a quitting owner (pid) may stop: its own jobs, plus orphans whose owner process is gone
// (nobody's left to tend them). A survivor owned by a DIFFERENT live process is left to that process.
export const quitScope = (pid) => survivors().filter((id) => { const o = ownerOf(id); return o?.pid === pid || holderGone(o); });
// Latch the switch, then stop the running workers. The flag write is serialised with an in-flight
// admission when the scheduler is free, but never waits long for it (this runs on the UI thread) and
// always latches: a worker that slips in during the race is caught by a later stopWorkers/survivors sweep.
export function latch(why = 'stopped by hand') {
  fs.mkdirSync(dir(SLOTS), { recursive: true });
  try { withSchedLock(() => writeAtomic(flag(), { ...me(), why }), { tries: 20 }); } catch { writeAtomic(flag(), { ...me(), why }); }
  return stopWorkers();
}
export const latched = () => fs.existsSync(flag());
export function clearStop() { try { fs.rmSync(flag(), { force: true }); } catch { /* */ } }

// ---- the per-job orchestration overlay (goal, guardrails, budget, mode) ----
const manageFile = (id) => dir('runs', id, 'manage.json');
export const manageOf = (id) => readJson(manageFile(id));
export const isManaged = (id) => fs.existsSync(manageFile(id));
// Only the owner writes the overlay; a stale handle changes nothing.
export function setManage({ id, gen }, patch) {
  if (!mine(id, gen)) throw new Error(`not the owner of ${id}`);
  const cur = manageOf(id) ?? { revision: 0 };
  writeAtomic(manageFile(id), { ...cur, ...patch, revision: (cur.revision ?? 0) + 1 });
  return manageOf(id);
}

// ---- per-job control a person sets from the screen (not the owner): pause, resume, stop one job ----
const ctrlFile = (id) => dir('runs', id, 'control.json');
export const control = (id) => readJson(ctrlFile(id)) ?? {};
const setControl = (id, patch) => writeAtomic(ctrlFile(id), { ...control(id), ...patch, at: new Date().toISOString() });
export const pauseJob = (id) => setControl(id, { paused: true });
export const resumeJob = (id) => setControl(id, { paused: false });
export const killJob = (id) => { setControl(id, { stop: true }); return stopWorkers(id); };
export const reviveJob = (id) => setControl(id, { stop: false, paused: false, revivedAt: new Date().toISOString() }); // revivedAt supersedes any permission denied before now, so a revived job asks again instead of re-stopping
// One retry of a genuinely failed step, on a person's say-so. Bound to that step's `began` (ended steps
// drop their number), so it allows exactly one attempt: once the step re-runs, the newest step has a new
// `began` and the marker no longer matches, so a second failure blocks again. Never edits the step's json.
export function retryJob(id) {
  const job = load(id);
  const last = job.steps.at(-1);
  if (!last || last.ok || last.running) throw new Error('this job has no failed step to retry');
  return setControl(id, { stop: false, paused: false, retry: last.began, revivedAt: new Date().toISOString() });
}
export const retryable = (id, lastBegan) => { const r = control(id).retry; return !!r && !!lastBegan && r === lastBegan; };
// Raise (or change) only a managed job's budget, keeping its goal, mode and guardrails. Budget is merged,
// so raising steps leaves minutes as they were.
export function reBudget(id, budget) {
  const h = acquire(id);
  try { const cur = manageOf(id); setManage(h, { budget: withBudget({ ...cur?.budget, ...budget }) }); return manageOf(id); }
  finally { release(h); }
}

// Close a job: end its worker, stop it, hide it from the board. The run dir and branch stay (nothing
// is deleted), so clearing `archived` reopens it.
export const archiveJob = (id) => { setControl(id, { archived: true, stop: true }); return stopWorkers(id); };

// A person's steering prompt: queued in the Prompt tab (in the control file, never the task the
// workers run), then sent to the current worker.
export const queuedPrompt = (id) => control(id).queued ?? null;
export function queuePrompt(id, text) { setControl(id, { queued: typeof text === 'string' ? text.slice(0, 8000) : null }); return { ok: true }; }
// Replace the task every later step (reviewer included) works to, keeping the original once as task0.
function setTask(id, text) { const f = dir('runs', id, 'task.json'); const rec = readJson(f); if (!rec) throw new Error(`no task ${id}`); writeAtomic(f, { ...rec, task: text, ...(rec.task0 === undefined ? { task0: rec.task } : {}) }); }
const napMs = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });
// Send a (given or queued) prompt to the job's CURRENT worker now: stop the running worker, wait for
// the driver to release the job, replace the task, record the send at the current step (which resets
// the repeat counter), then clear the pause so the driver re-runs it. Returns {sent}, or {queued} if
// the running worker does not free the job in time (the prompt stays queued for a later resend). A
// steering prompt only steers a live worker step — it is refused at a person gate or an open request,
// so it can never stand in for a person's sign-off (the task would otherwise run a gated step).
export async function sendPrompt(id, text) {
  const body = typeof text === 'string' ? text.trim().slice(0, 8000) : '';
  if (!body) throw new Error('The prompt is empty');
  if (!isManaged(id)) throw new Error('Only a self-driving job takes a steering prompt');
  if (requests(id).length) throw new Error('This job is waiting on you — answer its request first; a steering prompt only steers a running step.');
  const w0 = whereTo(load(id));
  if (w0.end || w0.stop) throw new Error('This job is waiting on you, not on a worker — answer or sign it off. A steering prompt only steers a running step.');
  queuePrompt(id, body);
  pauseJob(id); // the driver must not grab the job between the stop and the resend
  stopWorkers(id);
  const freed = () => { const o = ownerOf(id); return (!o || holderGone(o)) && runnersOf(id).length === 0; };
  let ok = false;
  try {
    for (const until = Date.now() + 20_000; Date.now() < until && !freed();) { stopWorkers(id); await napMs(150); } // re-sweep: a worker that slips past the gate after the first stop is caught here
    if (!freed()) return { queued: true };
    let h; try { h = acquire(id); } catch { return { queued: true }; }
    try {
      const run = load(id);
      const w = whereTo(run);
      const at = w.end ? run.flow.steps.at(-1)?.id : w.at?.id;
      setTask(id, body);
      // Lazy import: empirically a static byPerson import breaks CLI startup (test/first.test.mjs), so
      // it is loaded here instead (the module is already cached). Nothing else needs this treatment.
      try { if (at) { const { byPerson } = await import('./flow.mjs'); byPerson(load(id), { next: at }); } } catch { /* task is replaced; the driver re-runs the current step regardless */ }
      ok = true;
    } finally { release(h); }
    return { sent: true };
  } finally { setControl(id, ok ? { queued: null, paused: false, sent: new Date().toISOString() } : { paused: false }); } // never leave the job stranded paused
}

// ---- requests: a question, a permission, a sign-off — each bound to the job revision it was raised at ----
const reqFile = (id, reqId) => dir('runs', id, `req-${reqId}.json`);
export function requests(id, { all = false } = {}) {
  const d = dir('runs', id);
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).filter((f) => /^req-.*\.json$/.test(f)).map((f) => readJson(path.join(d, f))).filter(Boolean)
    .filter((r) => all || !r.resolvedAt).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
}
// Raise a request, unless an identical one of the same kind and step is already open (no duplicate balloons).
export function raise(id, { kind, step = null, text, options = null, classes = null, worker = null }) {
  const open = requests(id).find((r) => r.kind === kind && r.step === step && (r.worker ?? null) === (worker ?? null)); // worker is part of the key, so two reviewers at one step don't share a request
  if (open) return open;
  const reqId = `${Date.now().toString(36)}-${crypto.randomBytes(5).toString('hex')}`;
  const req = { reqId, kind, step, text, options, classes, worker, createdAt: new Date().toISOString(), revision: manageOf(id)?.revision ?? 0 };
  writeAtomic(reqFile(id, reqId), req);
  return req;
}
// Resolve one. A revision that no longer matches, or an already-resolved request, is rejected (stale answer).
export function resolve(id, reqId, decision, revision) {
  const f = reqFile(id, reqId);
  const req = readJson(f);
  if (!req) throw new Error('no such request');
  if (req.resolvedAt) throw new Error('that request was already answered');
  if (revision !== undefined && req.revision !== revision) throw new Error('the job has moved on since that request; look again');
  writeAtomic(f, { ...req, decision, resolvedAt: new Date().toISOString() });
  return { ...req, decision };
}

// ---- budget: durable step and minute totals, counting every step (planning, checks, retries) ----
export function budgetBlock(run, m) {
  const b = m?.budget;
  if (!b) return null;
  const steps = run.steps.filter((s) => s.role !== 'person').reduce((t, s) => t + (s.crew?.length ?? 1), 0); // a crew step is one entry but ran N reviewers; each counts against the step budget, which is the cost cap. A person step (an answer, a gate choice) spends no agent, so it never counts
  // The next step may be a crew of N: count it before it runs, so the gate (and the card) block at the
  // budget rather than letting a crew overshoot by N-1 and the driver spin on a silent permit refusal.
  // A card model (taskOf) carries crewAt; a live run (load) has the flow object, so derive it.
  let next = run.crewAt; if (next === undefined) { try { const to = whereTo(run); next = to.at ? crewSize(run.flow, to.at) : 1; } catch { next = 1; } }
  if (b.steps && steps + next > b.steps) return `step budget reached (${steps}/${b.steps})`;
  const mins = run.steps.reduce((t, s) => t + (s.seconds ?? 0), 0) / 60;
  if (b.minutes && mins >= b.minutes) return `time budget reached (${Math.round(mins)}/${b.minutes} min)`;
  return null;
}

// ---- seats: a per-job override of which worker fills a role, so a role can be handed to a stand-in
// without touching the task's own `does` (immutable) or the manage overlay (whose revision would
// invalidate open grants). `tried` remembers who has already held a seat, so handover doesn't loop. ----
const seatsFile = (id) => dir('runs', id, 'seats.json');
const seatsRec = (id) => (id ? readJson(seatsFile(id)) ?? {} : {}); // a synthetic task passed to taskOf may have no id, and then it has no seats
export const seatsOf = (id) => seatsRec(id).seats ?? {};
// The worker that actually fills each role now: the task's `does`, with any handover override on top.
export const doesFor = (job) => ({ ...(job.does ?? {}), ...seatsOf(job.id) });

// ---- a short, self-clearing hold the owner sets when a worker's account is used up for now ----
// Read by id alone, so the board (which has only the card model) and the loop (which has the run)
// both see it; it expires on its own, so a recovered account is driven again without an answer.
const holdFile = (id) => dir('runs', id, 'hold.json');
export const holdOf = (id) => { const h = readJson(holdFile(id)); return h && Date.now() < (h.until ?? 0) ? h.why : null; };
const setHold = (id, why, mins = 5) => writeAtomic(holdFile(id), { why, until: Date.now() + mins * 60_000 });
const clearHold = (id) => { if (fs.existsSync(holdFile(id)) && holdOf(id)) writeAtomic(holdFile(id), { why: '', until: 0 }); }; // expire it (not a delete, to keep the fs-write ban simple)

// Why the loop may not take another step right now — pure, so it is read the same way on screen and in the loop.
export function blockReason(id, run) {
  if (latched()) return 'killed';
  if (isManaged(id) && manageOf(id) === null) return 'the job overlay is unreadable'; // present but unparsable: block rather than run unbounded and unguarded
  const held = holdOf(id);
  if (held) return held;
  const c = control(id);
  if (c.stop) return 'stopped';
  if (c.paused) return 'paused';
  if (requests(id).length) return 'waiting on you';
  return budgetBlock(run, manageOf(id));
}

// ---- the permission boundary ----
// A job may carry guardrails over action classes: { deny:[], ask:[] }. The classes are opaque
// strings — software names them (push, delete, network, install, spend) in its factory, not here.
// A worker declares what it can do (`can`, unknown => it might do anything restricted) and what it
// can be kept from at launch (`enforce`). Because step() launches a whole invocation with no
// per-action interceptor, a denied class the worker cannot be kept from is refused EVEN AFTER a
// grant — approving one class never licenses another, and no grant overrides a deny. An `ask` class
// raises one blocking permission request; a grant records the classes it covered.
// shortcut: worker.can/worker.enforce are not yet filled from each agent's docs (agents/<id>.md),
// so today every real worker is treated as enforcing nothing — guardrails refuse or ask, never
// silently allow. Populate the adapter from verified agent docs to let a sandboxed worker run a
// restricted class without a prompt.
export function guardCheck(id, worker) {
  const guard = manageOf(id)?.guard;
  if (!guard) return null;
  const enforce = new Set(worker.enforce ?? []);
  const can = worker.can ? new Set(worker.can) : null; // null: unknown footprint, so assume it could do any restricted class
  const mayDo = (c) => !can || can.has(c);
  const refuse = (guard.deny ?? []).filter((c) => mayDo(c) && !enforce.has(c));
  if (refuse.length) {
    // The worker can't be kept from a forbidden class, and no grant may license one, so running it is
    // not safe. The open 'stuck' request both blocks the driver and shows the reason; the person's
    // exit is to edit the guardrails (jobGuard) or change the worker. No setControl: that would hide
    // the reason behind a bare "Stopped" and still re-stop on revive.
    raise(id, { kind: 'stuck', text: `"${worker.name}" can't be kept from: ${refuse.join(', ')}. Drop these from the guardrails, or use a worker that can be, then revive.` });
    return 'refused';
  }
  const ask = (guard.ask ?? []).filter((c) => mayDo(c) && !enforce.has(c));
  return askPermission(id, worker, ask, (w, cs) => `Let "${w.name}" ${cs.join(', ')}?`);
}

// A worker whose command is gone (uninstalled, or now only inside the project) cannot start. Without this
// the spawn throws before any step is recorded, and a self-driving owner re-runs the same step every few
// seconds with nothing on the card — a silent loop. Raise a durable 'stuck' instead, like guardCheck, so
// the board shows why and the driver leaves it be until the person fixes the command and revives.
export function startableCheck(id, worker) {
  const run = load(id);
  try { installed(worker, [run.work, run.project].filter(Boolean)); return null; }
  catch (e) { raise(id, { kind: 'stuck', worker: worker.name, text: `"${worker.name}" cannot start: ${e.message}. Install it or fix the worker's command, then revive.` }); return 'cannot start'; }
}

const grantRe = /^(grant|allow|yes)/i;
// Raise or await a worker-scoped permission for a set of classes. One tested grant/deny/revive path,
// shared by guardrail 'ask' classes and by unknown-capacity. A grant/denial is bound to {revision,
// worker}, so one agent's yes never licenses another and changing the overlay re-asks; a denial from
// before the last revive is superseded. Returns null (all granted), 'waiting on you', or 'stopped'.
function askPermission(id, worker, classes, phrase) {
  if (!classes.length) return null;
  const rev = manageOf(id)?.revision ?? 0;
  const revivedAt = control(id).revivedAt;
  const perms = requests(id, { all: true }).filter((r) => r.kind === 'permission' && r.revision === rev && r.worker === worker.name);
  const granted = new Set(perms.filter((r) => grantRe.test(r.decision ?? '')).flatMap((r) => r.classes ?? []));
  const need = classes.filter((c) => !granted.has(c));
  if (!need.length) return null;
  const denied = perms.some((r) => r.decision && !grantRe.test(r.decision) && (r.classes ?? []).some((c) => need.includes(c)) && (!revivedAt || (r.resolvedAt ?? '') > revivedAt));
  if (denied) { setControl(id, { stop: true }); return 'stopped'; } // a person said no: stop the job so the board shows it and the driver does not re-drive it
  raise(id, { kind: 'permission', step: null, worker: worker.name, text: phrase(worker, need), options: ['grant', 'deny'], classes: need });
  return 'waiting on you';
}

// ---- account-capacity admission: don't drain an agent whose plan is empty or unmeasured ----
// A worker's account rows: the one named for the worker (accounts() is built from workers()), else any
// for its agent. Only rows that meter an LLM account (`can`) matter — a plain command tool drains none.
export function accountsFor(worker, rows = accounts()) {
  const named = rows.filter((a) => a.name === (worker.of ?? worker.name)); // a preset draws on one named account (`of`); match it, not every account of the agent
  return (named.length ? named : worker.agent ? rows.filter((a) => a.agent === worker.agent) : []).filter((a) => a.can);
}
const CAP_FRESH = 6 * 60 * 60 * 1000;
// 'exempt' (no metered account — a plain tool), 'ok' (a fresh reading with headroom), 'full' (fresh or
// definitive, none has room), or 'unknown' (only stale/asking readings — blocked unless opted in).
const freshAccount = (a, now = Date.now()) => worst(a) >= 0 && Number.isFinite(a.at) && now - a.at < CAP_FRESH && !['out', 'gone', 'late'].includes(a.state);
export function capacityOf(worker, rows = accounts(), now = Date.now()) {
  const mine = accountsFor(worker, rows);
  if (!mine.length) return 'exempt';
  if (mine.some((a) => freshAccount(a, now) && worst(a) < FULL)) return 'ok';
  if (mine.some((a) => freshAccount(a, now) || ['out', 'gone'].includes(a.state))) return 'full';
  return 'unknown';
}
// Record (or, with account=null, clear) the account this job's slot draws on, so claimHeadroom counts
// it. Cheap no-op when already set, so the common exempt tick takes no lock.
function noteAccount(id, accounts, cap = 64) {
  const want = accounts == null || !accounts.length ? null : [...accounts]; // a list now: a crew draws on one account per reviewer
  const same = (rec) => { const cur = rec.accounts ?? (rec.account ? [rec.account] : null); return JSON.stringify(cur) === JSON.stringify(want); };
  for (let k = 0; k < cap; k += 1) { const rec = readJson(slotFile(k)); if (rec?.id === id) { if (same(rec)) return; break; } }
  try {
    withSchedLock(() => {
      for (let k = 0; k < cap; k += 1) { const rec = readJson(slotFile(k)); if (rec?.id === id) { const n = { ...rec }; delete n.account; if (want) n.accounts = want; else delete n.accounts; writeAtomic(slotFile(k), n); return; } }
    }, { tries: 20 });
  } catch { /* transient lock contention; next tick records it */ }
}
const RESERVE = 15; // percent of an account to keep in reserve for each other job already drawing on it
// Reserve headroom for this job on one account, under the scheduler lock so two jobs can't both take
// the last of it. Counts other live slots already on that account; records the account in this job's
// own slot (unslot frees it with the slot). Returns false when there isn't room for another drawer.
export function claimHeadroom(id, want, used, cap = 64) {
  const list = typeof want === 'string' ? [{ name: want, used }] : want; // back-compat: one account (id, name, used); or a list [{name, used}] for a crew
  return withSchedLock(() => {
    const need = new Map(); // account → the worst reading, and how many of THIS job's reviewers draw on it
    for (const w of list) { const e = need.get(w.name) ?? { used: w.used, count: 0 }; e.count += 1; e.used = Math.max(e.used, w.used); need.set(w.name, e); }
    const others = new Map(); let mine = -1; // other jobs' live drawers per account — counting each reviewer of a crew
    for (let k = 0; k < cap; k += 1) { const rec = readJson(slotFile(k)); if (!rec) continue; if (rec.id === id) { mine = k; continue; } if (holderGone(rec) && runnersOf(rec.id).length === 0) continue; for (const a of rec.accounts ?? (rec.account ? [rec.account] : [])) others.set(a, (others.get(a) ?? 0) + 1); } // an orphan still running on an account is still draining it
    for (const [name, e] of need) if (e.used + RESERVE * ((others.get(name) ?? 0) + e.count - 1) >= FULL) return false; // the last of this crew's drawers on that account sees every prior drawer, ours and others'
    if (mine >= 0) { const rec = readJson(slotFile(mine)); const n = { ...rec, accounts: list.map((w) => w.name) }; delete n.account; writeAtomic(slotFile(mine), n); }
    return true;
  }, { tries: 20 });
}

// Before a step is weighed, bring this job's metered accounts up to date, so a missing or stale
// reading is refreshed (which persists it) instead of stopping the job to ask. Best effort and
// bounded: only accounts whose reading is not fresh, each at most once, and only this job's team.
export async function refreshAccounts(id, { now = Date.now(), force = [] } = {}) {
  let job; try { job = load(id); } catch { return; }
  // The seated workers AND the stand-ins: a stand-in with only a stale reading reads as 'unknown' and
  // would never qualify for a handover, so measure it here too, before it might be needed.
  const named = new Set([...Object.values(doesFor(job)).filter(Boolean), ...(manageOf(id)?.standins ?? [])]);
  const forced = new Set(force); // these agents are re-asked even if their reading is still "fresh": a quota a step just spent won't show in the pre-step reading
  const team = withPresets(workers(AGENTS, job.work)).filter((w) => named.has(w.name));
  const rows = accounts();
  const seen = new Set();
  for (const w of team) for (const a of accountsFor(w, rows)) {
    if (seen.has(a.name) || (freshAccount(a, now) && !forced.has(w.name))) continue;
    seen.add(a.name);
    try { await askAccount(a); } catch { /* best effort; capacityBlock still gates on whatever readings exist */ }
  }
}

// Hand a role its owner can no longer fill (its account is used up) to a pre-approved stand-in. The
// person picks the stand-ins when the job starts, so this starts no agent they did not choose. A
// stand-in must be installed, have capacity, pass the job's guardrails, and not already have held and
// lost this seat (`tried`). Writes the new seat to seats.json (not the manage overlay, so open grants
// keep their revision) and records the move for the card and log. Returns the moves, or null.
export const lastHandover = (id) => seatsRec(id).last ?? null;
// The agent whose failure a step hangs on: the crew seat that timed out (or any that failed), else the
// lone worker. Used to decide an automatic handover and to aim the card's "Give to another agent".
export const failedSeat = (step) => (!step ? null : step.crew?.length ? (step.crew.find((c) => c.timeout) ?? step.crew.find((c) => !c.ok))?.worker ?? step.worker : step.worker);
export function handover(id, fullName) {
  let job; try { job = load(id); } catch { return null; }
  const eff = doesFor(job);
  const roles = Object.keys(eff).filter((r) => eff[r] === fullName);
  if (!roles.length) return null;
  const standins = (manageOf(id)?.standins ?? []).filter((n) => n && n !== fullName);
  if (!standins.length) return null;
  const all = withPresets(workers(AGENTS, job.work));
  const guard = manageOf(id)?.guard;
  const optIn = !!manageOf(id)?.capacityOptIn; // same rule as admission: an unmeasurable agent is allowed only if the person opted in
  const okCap = (v) => v === 'ok' || v === 'exempt' || (v === 'unknown' && optIn);
  const rec = seatsRec(id);
  const seats = { ...(rec.seats ?? {}) };
  const tried = { ...(rec.tried ?? {}) };
  const inUse = new Set(Object.values(eff)); // prefer a stand-in not already filling another role here
  const moved = [];
  for (const role of roles) {
    const done = [...(tried[role] ?? []), fullName]; // never hand back to a worker already burnt out of this seat
    // A stand-in must be installed, have capacity, and be keepable from every denied class (the pure
    // check — guardCheck raises a request as a side effect, which screening must not do).
    const fit = (name) => { const w = all.find((x) => x.name === name); return w && !done.includes(name) && okCap(capacityOf(w)) && unenforceableDeny(job.project, { [role]: name }, guard).length === 0 ? w : null; };
    const pick = standins.filter((n) => fit(n)).sort((a, b) => (inUse.has(a) ? 1 : 0) - (inUse.has(b) ? 1 : 0));
    if (!pick.length) continue;
    const to = pick[0];
    seats[role] = to; tried[role] = done; inUse.add(to);
    moved.push({ role, from: fullName, to });
  }
  if (!moved.length) return null;
  writeAtomic(seatsFile(id), { seats, tried, at: new Date().toISOString(), last: moved });
  clearHold(id);
  return moved;
}

// Why this worker may not run now on capacity grounds (permit seam — the worker is known).
export function capacityBlock(id, workerOrList) {
  const list = Array.isArray(workerOrList) ? workerOrList : [workerOrList]; // a crew weighs every reviewer at once
  const vs = list.map((w) => [w, capacityOf(w)]);
  const full = vs.find(([, v]) => v === 'full');
  if (full) {
    // The agent is out of capacity. Before parking the job, try to hand its seat to a stand-in; if one
    // takes over, this tick still stops (the seat changed) and the next picks the stand-in up.
    const moved = handover(id, full[0].name);
    if (moved) return moved.map((mv) => `${mv.from} ran out, ${mv.to} is taking over ${mv.role}`).join('; ');
    setHold(id, `every account for "${full[0].name}" is used up for now`); return 'used up for now';
  }
  const unknown = vs.filter(([, v]) => v === 'unknown');
  if (unknown.length && !manageOf(id)?.capacityOptIn) { // an unmeasurable agent must be allowed by the person, unless they opted in
    for (const [w] of unknown) { const r = askPermission(id, w, ['usage'], (x) => `"${x.name}"'s usage can't be measured. Run it anyway?`); if (r) return r; }
  }
  // Reserve a share of the freshest account with headroom for each metered reviewer, so concurrent
  // jobs — and concurrent reviewers of one job — don't all drain one account.
  const want = [];
  for (const [w, v] of vs) if (v === 'ok') { const fresh = accountsFor(w).filter((a) => freshAccount(a) && worst(a) < FULL); if (fresh.length) { const best = fresh.reduce((x, y) => (worst(y) < worst(x) ? y : x)); want.push({ name: best.name, used: worst(best) }); } }
  if (!want.length) { noteAccount(id, null); clearHold(id); return null; } // every reviewer is exempt, unknown-and-allowed, or has no fresh account to reserve
  let room; try { room = claimHeadroom(id, want); } catch { return 'the scheduler is busy'; } // transient lock contention: skip this tick, no lasting hold
  if (!room) { setHold(id, `other jobs are already using all of the account headroom "${want[0].name}" needs`); return 'no account headroom for now'; }
  clearHold(id);
  return null;
}

// A worker for a role, from the team the job was started with. Throws if that worker is not installed here.
export function pickerFor(job) {
  const all = withPresets(workers(AGENTS, job.work)); // a preset name passes the start-time check, so the driver must resolve it too
  const does = doesFor(job); // a handed-over role resolves to its stand-in, not the worker the job started with
  return (role) => {
    const name = does[role];
    const w = all.find((x) => x.name === name);
    if (!w) throw new Error(`no installed worker "${name ?? '?'}" for the role "${role}"`);
    return w;
  };
}

// A self-driving job is never unlimited by default: without a budget it would run an unbounded
// number of steps and spend. These finite caps apply unless the person sets their own.
export const DEFAULT_BUDGET = { steps: 40, minutes: 120 };
// A non-positive or non-finite steps/minutes is not "unlimited" — drop it so the default caps still apply.
const withBudget = (b) => { const clean = {}; for (const k of ['steps', 'minutes']) { const v = (b ?? {})[k]; if (Number.isFinite(v) && v > 0) clean[k] = v; } return { ...DEFAULT_BUDGET, ...clean }; };

// Start a fresh job that follows a workflow and drives itself toward a goal. `does` maps each
// editing/reviewing role to a worker name. The overlay records the goal, budget and cap.
// shortcut: a group (2+ agents) runs SEQUENTIALLY — the single owner serialises turns on one
// worktree, and the reviewer-changed-files guard (run.mjs) already voids a review whose worker
// touched the tree, so there is no mis-attribution and no concurrent clobber. The plan's advanced
// form — advisers running CONCURRENTLY against an enforced read-only snapshot of the live working
// state (uncommitted + untracked, taken while the writer is stopped) — is deferred to this safe
// sequential fallback; add it only with the turn-lease and "no force-yield before process stop".
// Which 'deny' classes at least one assigned worker cannot be kept from — an impossible guardrail.
// A class is a gap if ANY chosen worker lacks it: one capable worker must not hide an incapable one.
export function unenforceableDeny(top, does, guard) {
  if (!guard?.deny?.length) return [];
  const all = withPresets(workers(AGENTS, top));
  const chosen = [...new Set(Object.values(does ?? {}).filter(Boolean))].map((n) => all.find((w) => w.name === n)).filter(Boolean);
  if (!chosen.length) return guard.deny; // no resolvable worker: nothing can be kept from anything
  return guard.deny.filter((c) => chosen.some((w) => !(w.enforce ?? []).includes(c)));
}

export function startManaged(top, task, { workflow, does, goal, name, budget, cap = 4, guard = null, capacityOptIn = false, standins = [] }) {
  const flow = flowOf(top, workflow);
  // A step with two or more reviewers runs them in one process group; without a group-kill (Windows)
  // the kill switch could not stop them, so refuse such a workflow there at creation, not mid-run.
  if (process.platform === 'win32' && flow.steps.some((s) => s.by.length > 1 && s.by.every((r) => (flow.roles[r]?.edits || flow.roles[r]?.reviews) && (s.reads || !flow.roles[r]?.edits)))) throw new Error('A step with two or more reviewers runs them in one process group, which this build cannot stop safely on Windows. Give each such step a single reviewer.');
  // Fail fast: a "never allow" guardrail no assigned worker can be kept from would make a job that can
  // never take a step. Refuse to create it, rather than create a job that is stuck from birth.
  const gaps = unenforceableDeny(top, does, guard);
  if (gaps.length) throw new Error(`No assigned worker can be kept from: ${gaps.join(', ')}. A "never allow" guardrail needs an enforcement adapter, which these agents do not have yet — use "ask me first" instead, or pick a worker that can be sandboxed.`);
  const job = start(top, task, { flow, does, name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 200) : undefined });
  const h = acquire(job.id);
  const mode = new Set(Object.values(does ?? {}).filter(Boolean)).size >= 2 ? 'group' : 'workflow'; // 2+ agents sharing one worktree is a group; they take turns, which the single owner already serialises
  try { setManage(h, { goal: goal || task, budget: withBudget(budget), guard, caps: { cap }, mode, capacityOptIn: !!capacityOptIn, standins: [...new Set((standins ?? []).filter(Boolean))], createdBy: 'desktop' }); } finally { release(h); }
  return { id: job.id, work: job.work };
}

// Turn an existing workflow job into a self-driving one, or change its goal/budget/guardrails.
export function adopt(id, { goal, budget, cap = 4, guard, capacityOptIn }) {
  if (guard !== undefined) { const job = load(id); const gaps = unenforceableDeny(job.project, doesFor(job), guard); if (gaps.length) throw new Error(`No assigned worker can be kept from: ${gaps.join(', ')}. Use "ask me first" instead, or a worker that can be sandboxed.`); }
  const h = acquire(id);
  try { return setManage(h, { goal, budget: withBudget(budget), ...(guard === undefined ? {} : { guard }), ...(capacityOptIn === undefined ? {} : { capacityOptIn: !!capacityOptIn }), caps: { cap }, mode: 'workflow', createdBy: 'desktop' }); }
  finally { release(h); }
}

// Drive one job as far as it can go on its own: take a step only when nothing blocks it, and stop
// at a question, the kill switch, a pause, the budget, or the end. One owner throughout.
export async function drive(id, { cap = 4, tell = () => {}, pick } = {}) {
  if (latched()) return { paused: 'killed' };
  let h;
  try { h = acquire(id); } catch (e) { return { owned: e.message }; }
  try {
    if (!admit(id, cap)) return { queued: true };
    let picker;
    // A missing or misconfigured worker is not transient: turn it into an attention card the person
    // must resolve, rather than throwing so the 4s driver retries the same broken job forever.
    // pickerFor only throws when a role is picked, so check every named worker up front.
    try { const job = load(id); picker = pick ?? pickerFor(job); if (!pick) for (const role of Object.keys(job.does ?? {})) picker(role); }
    catch (e) { if (!requests(id).length) raise(id, { kind: 'stuck', text: e.message }); return { paused: 'stuck' }; }
    const opts = (p) => ({
      pick: p,
      tell,
      owner: h.gen, // only this owner may step a managed job; the guard in step() enforces it
      permit: (worker) => { for (const w of Array.isArray(worker) ? worker : [worker]) { const s = startableCheck(id, w); if (s) return s; const g = guardCheck(id, w); if (g) return g; } return capacityBlock(id, worker); }, // a worker that cannot start, then guardrails for every worker, then account capacity; the crew's budget is counted by budgetBlock at the gate
      ready: () => refreshAccounts(id).catch(() => {}), // refresh stale account readings before each step, so a metered agent is measured rather than stalled
      capMinutes: (run) => { const b = manageOf(id)?.budget; return b?.minutes ? Math.max(1, b.minutes - run.steps.reduce((t, s) => t + (s.seconds ?? 0), 0) / 60) : undefined; },
      gate: (run) => (renew(h) ? blockReason(id, run) : 'lost ownership'),
    });
    let prevHand = JSON.stringify(lastHandover(id));
    let early = 0; // how many times this drive re-ran a step that ended early (no handover line)
    let r = await follow(id, opts(picker));
    // Keep a job moving across a handover with no person in the loop: a seat that ran out partway through a
    // step (so the step failed), or one the capacity gate just reassigned (a 'full' reading before the step).
    // A person's hold always wins — the moment the job is stopped, paused or killed, this stops, so an
    // automatic handover can never override a Stop or a Pause. We do NOT call retryJob here (that would clear
    // stop/paused and supersede a denial); the re-follow re-runs the just-failed step on its own once the
    // seat has changed. handover()'s `tried` + the step budget + i<16 bound the chain.
    for (let i = 0; renew(h) && i < 16 && !latched(); i++) {
      const c = control(id);
      if (c.stop || c.paused) break; // a person stopped or paused it: leave it be
      if (r.failed) {
        if (r.failed.stopped) break; // a deliberately-stopped step is not an exhaustion
        // A worker that ended its turn early — no handover line, nothing finished — is re-run a few times
        // (its next prompt tells it to finish or to end with an Ask: line) before it waits for the person.
        if (r.failed.why === NO_NEXT && !r.failed.timeout && early < RETRIES) { early += 1; r = await follow(id, opts(pickerFor(load(id)))); continue; }
        const name = failedSeat(r.failed);
        if (!name) break;
        await refreshAccounts(id, { force: [name] }).catch(() => {}); // re-ask THIS agent even if its pre-step reading was fresh: a quota it just spent won't show otherwise
        const w = withPresets(workers(AGENTS, load(id).work)).find((x) => x.name === name);
        const seatTimedOut = r.failed.crew?.length ? !!r.failed.crew.find((cc) => cc.worker === name)?.timeout : !!r.failed.timeout;
        if (!seatTimedOut && !(w && capacityOf(w) === 'full')) break; // an ordinary failure waits for a person
        if (!handover(id, name)) break; // no fit stand-in: the failed card already asks the person
        tell({ handover: lastHandover(id), at: r.at });
      } else if (!(r.paused && JSON.stringify(lastHandover(id)) !== prevHand)) {
        break; // not a failure and not a fresh gate-handover: nothing to carry the loop on for
      }
      prevHand = JSON.stringify(lastHandover(id));
      r = await follow(id, opts(pickerFor(load(id)))); // the seat changed, so resolve roles afresh
    }
    return r;
  } finally { try { unslot(id); } finally { release(h); } } // free the slot while we still hold the lock (or a new owner's slot could be deleted), but never leak the owner lock if unslot throws
}
