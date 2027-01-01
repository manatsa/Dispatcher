// The Accounts screen's coding-CLI list and adding a custom CLI: known agents report whether they can run,
// and a custom worker is written to workers.json without losing the ones Dispatcher found by itself.
import './tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const top = fs.mkdtempSync(path.join(os.tmpdir(), 'of-cli-'));
process.env.DISPATCHER_HOME = path.join(top, 'of');
const { AGENTS } = await import('../src/agents.mjs');
const { cliList, withWorker, workers, home, workersFile, find } = await import('../src/run.mjs');
const { newAccount } = await import('../src/accounts.mjs');

// withWorker is pure (the desktop app writes the result); these tests write it themselves to check the merge.
const save = (obj) => { fs.mkdirSync(home(), { recursive: true }); fs.writeFileSync(workersFile(), JSON.stringify(obj, null, 2)); };
const read = () => JSON.parse(fs.readFileSync(workersFile(), 'utf8')).workers;
const custom = { name: 'my-cli', command: 'mytool', run: { builder: ['go', '{task}'], reviewer: ['review', '{task}'] } };

test('cliList reports every known agent and whether it can run headless', () => {
  const { known } = cliList(AGENTS);
  for (const id of ['claude-code', 'codex', 'opencode', 'kilo']) {
    const row = known.find((k) => k.id === id);
    assert.ok(row, `${id} should be listed`);
    assert.equal(row.runnable, true, `${id} has a run block so it is runnable`);
    assert.equal(typeof row.installed, 'boolean');
  }
});

test('withWorker seeds the detected agents so they are not lost, then keeps them on a second add', () => {
  fs.rmSync(workersFile(), { force: true });
  const seeded = workers(AGENTS, home()).map((w) => w.name); // whatever is detected on this machine
  save(withWorker(AGENTS, custom));
  const after = read();
  assert.ok(after.some((w) => w.name === 'my-cli'), 'the custom worker is written');
  for (const n of seeded) assert.ok(after.some((w) => w.name === n), `detected worker ${n} survives`);
  save(withWorker(AGENTS, { ...custom, name: 'my-cli-2' }));
  const again = read();
  assert.ok(again.some((w) => w.name === 'my-cli') && again.some((w) => w.name === 'my-cli-2'), 'both custom workers are kept');
  // And the list still resolves end to end.
  assert.ok(workers(AGENTS, home()).some((w) => w.name === 'my-cli-2'));
});

test('withWorker refuses a worker whose reviewer has no {task}', () => {
  const before = fs.readFileSync(workersFile(), 'utf8');
  assert.throws(() => withWorker(AGENTS, { name: 'bad', command: 'x', run: { builder: ['b', '{task}'], reviewer: ['r'] } }), /\{task\}/);
  assert.equal(fs.readFileSync(workersFile(), 'utf8'), before, 'the file on disk is untouched');
});

test('withWorker keeps only name, command and run — no env, so no secret can ride along', () => {
  const obj = withWorker(AGENTS, { name: 'keyed', command: 'x', env: { API_KEY: 'sk-1' }, run: { builder: ['b', '{task}'], reviewer: ['r', '{task}'] } });
  const entry = obj.workers.at(-1);
  assert.deepEqual(Object.keys(entry).sort(), ['command', 'name', 'run']);
});

// Finding 1: a sign-in account must stay dynamic — baking it into the seed would drop its isolated env (the
// account's own CLAUDE_CONFIG_DIR) and any off-PATH command, silently running it under the wrong credentials.
test('withWorker never bakes a sign-in account into the file; the account stays dynamic with its own env', () => {
  fs.rmSync(workersFile(), { force: true });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'of-cli-bin-'));
  const claude = path.join(bin, process.platform === 'win32' ? 'claude.exe' : 'claude');
  fs.writeFileSync(claude, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  try {
    const acc = newAccount('claude-code', 'work acct');
    const written = withWorker(AGENTS, custom).workers;
    assert.ok(!written.some((w) => w.name === acc.name), 'the account is not written into workers.json');
    const w = workers(AGENTS, home()).find((x) => x.name === acc.name);
    assert.ok(w && String(w.env.CLAUDE_CONFIG_DIR ?? '').includes(acc.name), 'the account keeps its own isolated home');
  } finally { process.env.PATH = oldPath; }
});

// Finding 2: the PATH/places scan realpaths the folder it runs in; on a fresh install that folder is absent.
test('find() does not throw when its folder does not exist — a missing folder holds no program', () => {
  const absent = path.join(top, `absent-${Date.now()}`);
  assert.doesNotThrow(() => find('/Applications/Nope.app/bin/tool', absent));
  assert.equal(find('/Applications/Nope.app/bin/tool', absent), null);
});
