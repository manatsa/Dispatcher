import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { takeOver } from '../src/main/handoff.mjs';
import { acquire, release, startManaged, drive } from '../../src/orchestrate.mjs';
import { load } from '../../src/run.mjs';

const cli = new URL('../../src/cli.mjs', import.meta.url).pathname;

// --- the three refusal paths, with injected fakes (no engine needed) ---
test('takeOver refuses a job with no working copy, and never acquires', () => {
  let acquired = false;
  const deps = { acquire: () => { acquired = true; return {}; }, release: () => {}, load: () => ({ work: '/no/such/work' }), exists: () => false };
  assert.throws(() => takeOver('x', deps), /no working copy/);
  assert.equal(acquired, false);
});

test('takeOver refuses a job that is working, and leaves the lock untouched', () => {
  let released = false;
  const deps = { acquire: () => { throw new Error('job x is owned by pid 999'); }, release: () => { released = true; }, load: () => ({ work: '/w' }), exists: () => true };
  assert.throws(() => takeOver('x', deps), /working\. Pause it first/);
  assert.equal(released, false); // we never held it, so we must not release someone else's lock
});

test('takeOver refuses — and releases — when a worker is still running', () => {
  const handle = { id: 'x', gen: 'g' };
  let released = null;
  let n = 0;
  const deps = {
    acquire: () => handle,
    release: (h) => { released = h; },
    load: () => (n++ === 0 ? { work: '/w' } : { work: '/w', steps: [{ running: true }] }),
    exists: () => true,
  };
  assert.throws(() => takeOver('x', deps), /still running/);
  assert.equal(released, handle); // the lock we took is handed back
});

// --- the real guarantee: while held, the driver takes no step; after release, it can ---
test('while a session holds a job the driver spawns nothing, and resumes after release', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ho-'));
  process.env.DISPATCHER_HOME = home;
  const BUILD = "console.log('Built it\\nNext: review')";
  const REVIEW = "console.log('No findings\\n**Next: merge.**')";
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [{ name: 'w', command: process.execPath, run: { builder: ['-e', BUILD, '{task}'], reviewer: ['-e', REVIEW, '{task}'] } }] }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ho-repo-'));
  spawnSync('git', ['-C', dir, 'init', '-b', 'main']);
  fs.writeFileSync(path.join(dir, 'app.js'), 'x\n');
  spawnSync(process.execPath, [cli, 'setup', dir]);
  for (const a of [['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  const { id } = startManaged(dir, 'build a thing', { workflow: 'feature', does: { builder: 'w', reviewer: 'w' }, goal: 'x' });

  const before = load(id).steps.length;
  const { handle } = takeOver(id, { acquire, release, load });
  const held = await drive(id);
  assert.ok(held.owned, `drive should report the job owned while a session holds it: ${JSON.stringify(held)}`);
  assert.equal(load(id).steps.length, before, 'no step was taken while the session held the job');

  release(handle);
  await drive(id);
  assert.ok(load(id).steps.length > before, 'the driver takes a step once the session releases the job');
});
