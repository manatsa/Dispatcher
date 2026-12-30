// The parts that let a job run itself: who owns it, how many run at once, and the switch that
// stops them all. Pure files under the Dispatcher home, so two apps or a CLI never both drive
// one job. Nothing here is special to software — a team of any kind runs the same way.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { home, alive } from './run.mjs';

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
      if (!rec || holderGone(rec)) { if (free < 0) free = k; }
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

// ---- the kill switch ----
const flag = () => dir(SLOTS, 'stop.flag');
export function latch(why = 'stopped by hand') { fs.mkdirSync(dir(SLOTS), { recursive: true }); writeAtomic(flag(), { ...me(), why }); }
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
