import './tmp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { acquire, renew, release, ownerOf, admit, unslot, latch, latched, clearStop, withSchedLock, setManage, manageOf, raise, requests, resolve, budgetBlock, blockReason, control, pauseJob, resumeJob, killJob, drive, survivors, quitScope } from '../src/orchestrate.mjs';

const freshHome = () => { const h = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-')); process.env.DISPATCHER_HOME = h; fs.mkdirSync(path.join(h, 'runs', 'job-a'), { recursive: true }); return h; };
const deadPid = 2147480000; // all but certainly not a running process

test('a job has one owner; a second acquire while it is live is refused', () => {
  freshHome();
  const h = acquire('job-a');
  assert.ok(h.gen, 'no generation token minted');
  assert.throws(() => acquire('job-a'), /owned/);
  assert.equal(renew(h), true);
  assert.equal(release(h), true);
  assert.equal(ownerOf('job-a'), null, 'release left the lock behind');
  assert.doesNotThrow(() => acquire('job-a')); // free again
});

test('a dead owner with an expired lease is reclaimed, and the old handle is void', () => {
  const home = freshHome();
  const lock = path.join(home, 'runs', 'job-a', 'owner.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: deadPid, host: os.hostname(), up: 1, began: new Date(Date.now() - 100000).toISOString(), gen: 'OLD', lease: Date.now() - 50000 }));
  const old = { id: 'job-a', gen: 'OLD' };
  const h = acquire('job-a'); // reclaims
  assert.notEqual(h.gen, 'OLD');
  assert.equal(renew(old), false, 'the stale handle could still renew');
  assert.equal(release(old), false, 'the stale handle removed the new owner');
  assert.equal(ownerOf('job-a').gen, h.gen, 'reclaim did not install the new generation');
  // A second reclaimer that still holds the pre-reclaim view loses: the owner is now live + fresh.
  assert.throws(() => acquire('job-a'), /owned/);
});

test('a live owner whose lease merely expired is NOT reclaimed (no two live owners)', () => {
  const home = freshHome();
  const lock = path.join(home, 'runs', 'job-a', 'owner.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: os.hostname(), up: os.uptime(), began: new Date().toISOString(), gen: 'LIVE', lease: Date.now() - 1 }));
  assert.throws(() => acquire('job-a'), /owned/);
});

test('admission claims up to cap slots; over it a job stays queued', () => {
  freshHome();
  assert.equal(admit('j1', 2), true);
  assert.equal(admit('j2', 2), true);
  assert.equal(admit('j3', 2), false, 'cap was exceeded');
  assert.equal(admit('j1', 2), true, 'a slot-holder re-admits idempotently');
  assert.equal(unslot('j1'), true);
  assert.equal(admit('j3', 2), true, 'a freed slot is reused');
});

test('the kill switch latches and clears', () => {
  freshHome();
  assert.equal(latched(), false);
  latch('test');
  assert.equal(latched(), true);
  clearStop();
  assert.equal(latched(), false);
});

test('the scheduler lock runs its body and is released even on throw', () => {
  freshHome();
  assert.equal(withSchedLock(() => 42), 42);
  assert.throws(() => withSchedLock(() => { throw new Error('boom'); }), /boom/);
  assert.equal(withSchedLock(() => 7), 7, 'the lock was not released after a throw');
});

test('only the owner writes the overlay, and revision climbs', () => {
  freshHome();
  const h = acquire('job-a');
  const m = setManage(h, { goal: 'ship it', mode: 'solo' });
  assert.equal(m.goal, 'ship it');
  assert.equal(m.revision, 1);
  assert.equal(setManage(h, { goal: 'ship it twice' }).revision, 2);
  assert.throws(() => setManage({ id: 'job-a', gen: 'OLD' }, { goal: 'x' }), /not the owner/);
  assert.equal(manageOf('job-a').goal, 'ship it twice');
});

test('a request is bound to the job revision; a stale or repeat answer is rejected', () => {
  freshHome();
  const h = acquire('job-a');
  setManage(h, { goal: 'x' }); // revision 1
  const req = raise('job-a', { kind: 'permission', step: 'build', text: 'write files?' });
  assert.equal(req.revision, 1);
  assert.equal(requests('job-a').length, 1);
  assert.equal(raise('job-a', { kind: 'permission', step: 'build', text: 'again' }).reqId, req.reqId, 'a duplicate request was created');
  assert.throws(() => resolve('job-a', req.reqId, 'grant', 2), /moved on/);
  const done = resolve('job-a', req.reqId, 'grant', 1);
  assert.equal(done.decision, 'grant');
  assert.equal(requests('job-a').length, 0, 'a resolved request still shows as open');
  assert.throws(() => resolve('job-a', req.reqId, 'grant', 1), /already answered/);
});

test('budgetBlock stops at the step and minute caps', () => {
  assert.equal(budgetBlock({ steps: [{}, {}] }, { budget: { steps: 3 } }), null);
  assert.match(budgetBlock({ steps: [{}, {}, {}] }, { budget: { steps: 3 } }), /step budget/);
  assert.match(budgetBlock({ steps: [{ seconds: 400 }] }, { budget: { minutes: 5 } }), /time budget/);
  assert.equal(budgetBlock({ steps: [] }, null), null);
  assert.equal(budgetBlock({ steps: [{}, { role: 'person' }] }, { budget: { steps: 2 } }), null, 'a person step (a gate choice or answer) spends no agent, so it does not count against the worker-step budget');
});

test('blockReason reads kill, stop, pause, open requests and budget the same way the loop does', () => {
  freshHome();
  const run = { steps: [] };
  assert.equal(blockReason('job-a', run), null);
  pauseJob('job-a');
  assert.equal(blockReason('job-a', run), 'paused');
  resumeJob('job-a');
  assert.equal(blockReason('job-a', run), null);
  killJob('job-a');
  assert.equal(blockReason('job-a', run), 'stopped');
  resumeJob('job-a'); // clears paused but not stop
  assert.equal(control('job-a').stop, true);
  latch('x');
  assert.equal(blockReason('job-a', run), 'killed');
  clearStop();
});

test('drive refuses when the kill switch is latched, and when another live owner holds the job', () => {
  const home = freshHome();
  latch('all stop');
  return drive('job-a').then((r) => {
    assert.deepEqual(r, { paused: 'killed' });
    clearStop();
    fs.writeFileSync(path.join(home, 'runs', 'job-a', 'task.json'), JSON.stringify({ id: 'job-a', task: 't', project: '/x', base: 'b', branch: 'dispatcher-job-a' }));
    fs.writeFileSync(path.join(home, 'runs', 'job-a', 'owner.lock'), JSON.stringify({ pid: process.pid, host: os.hostname(), up: os.uptime(), began: new Date().toISOString(), gen: 'LIVE', lease: Date.now() + 30000 }));
    return drive('job-a').then((r2) => assert.ok(r2.owned, 'drive ran while another owner held the job'));
  });
});

test('quitScope stops a quitting owner\'s own jobs and dead-owner orphans, but not a live other owner\'s', async () => {
  const home = freshHome();
  const sleeper = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' }); sleeper.unref();
  await new Promise((r) => setTimeout(r, 200));
  try {
    const id = '261231052011-ship';
    const runs = path.join(home, 'runs', id); fs.mkdirSync(runs, { recursive: true });
    fs.writeFileSync(path.join(runs, 'manage.json'), JSON.stringify({ goal: 'g', mode: 'solo' }));
    fs.writeFileSync(path.join(runs, 'task.json'), JSON.stringify({ task: 't', project: '/tmp', work: '/tmp', workflow: 'wf', does: { writer: 'w' } }));
    fs.writeFileSync(path.join(runs, '1.start'), JSON.stringify({ worker: 'w', role: 'builder', began: new Date().toISOString(), up: os.uptime() }));
    fs.writeFileSync(path.join(runs, '1.pid'), String(sleeper.pid)); // a real detached process group, so runnersOf sees a live worker
    const lock = path.join(runs, 'owner.lock');
    const owner = (obj) => fs.writeFileSync(lock, JSON.stringify({ host: os.hostname(), up: os.uptime(), ...obj }));
    assert.deepEqual(survivors(), [id], 'the forged job is a survivor');
    owner({ pid: process.pid });
    assert.deepEqual(quitScope(process.pid), [id], 'a quitting owner stops its own job');
    owner({ pid: deadPid });
    assert.deepEqual(quitScope(process.pid), [id], 'a dead-owner orphan is stopped too');
    owner({ pid: sleeper.pid });
    assert.deepEqual(quitScope(process.pid), [], 'a job owned by a live other process is left alone');
  } finally { try { process.kill(sleeper.pid); } catch { /* gone */ } }
});
