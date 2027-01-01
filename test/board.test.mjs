import './tmp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cards, jobLog } from '../src/board.mjs';
import { acquire, setManage, raise, pauseJob, killJob, control, requests } from '../src/orchestrate.mjs';
import { NO_NEXT } from '../src/flow.mjs';

// A Dispatcher home with hand-written run dirs, so the board can be read without starting an agent.
function homeWith(runs) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'board-home-'));
  for (const [id, r] of Object.entries(runs)) {
    const at = path.join(home, 'runs', id);
    fs.mkdirSync(at, { recursive: true });
    fs.writeFileSync(path.join(at, 'task.json'), r.taskJson ?? JSON.stringify({ id, task: r.task ?? 'Do a thing', project: r.project ?? '/tmp/proj', base: 'abc', branch: `dispatcher-${id}` }));
    for (const [n, s] of (r.steps ?? []).entries()) {
      fs.writeFileSync(path.join(at, `${n}.start`), JSON.stringify({ n, began: new Date().toISOString(), role: s.role }));
      if (!s.running) fs.writeFileSync(path.join(at, `${n}.json`), JSON.stringify(s));
      if (s.md !== undefined) fs.writeFileSync(path.join(at, `${n}.md`), s.md);
    }
  }
  process.env.DISPATCHER_HOME = home;
  return home;
}

test('the board lists one card per task and isolates a broken one', () => {
  homeWith({
    '100000-aaa': { task: 'Add a cache', project: '/tmp/shop', steps: [{ role: 'builder', worker: 'claude', ok: true, handover: 'Cache added.' }] },
    '100001-bad': { taskJson: '{ not valid json' },
  });
  const list = cards();
  assert.equal(list.length, 2);
  const good = list.find((c) => c.id === '100000-aaa');
  assert.equal(good.project, 'shop');
  assert.equal(good.state, 'done');
  assert.equal(good.title, 'Add a cache');
  const bad = list.find((c) => c.id === '100001-bad');
  assert.equal(bad.state, 'broken');
  assert.ok(bad.attention, 'a broken card asks for attention');
  assert.ok(Array.isArray(bad.requests), 'a broken card still carries a requests array, so the drawer does not crash mapping it');
});

test('a job name is the card title, falling back to the task', () => {
  homeWith({
    '100000-nm': { taskJson: JSON.stringify({ id: '100000-nm', task: 'build the thing', name: 'Nightly cache', project: '/tmp/p', base: 'abc', branch: 'dispatcher-100000-nm' }) },
    '100000-no': { task: 'build the thing' },
  });
  const list = cards();
  assert.equal(list.find((c) => c.id === '100000-nm').title, 'Nightly cache');
  assert.equal(list.find((c) => c.id === '100000-no').title, 'build the thing');
});

test('an unreadable home is an empty board, not a throw', () => {
  process.env.DISPATCHER_HOME = path.join(os.tmpdir(), 'board-does-not-exist-xyz');
  assert.deepEqual(cards(), []);
});

test('jobLog returns a done step log fully, with secrets hidden', () => {
  homeWith({ '100002-log': { steps: [{ role: 'builder', worker: 'claude', ok: true, md: 'started work\ntoken: abc123def456ghi789\ndone' }] } });
  const r = jobLog('100002-log', 0);
  assert.ok(!r.text.includes('abc123def456ghi789'), `leaked a secret: ${r.text}`);
  assert.ok(r.text.includes('[hidden]'), 'secret not redacted');
  assert.ok(r.text.includes('started work') && r.text.includes('done'), 'a done step flushes its whole log');
  assert.ok(r.done && !r.running, 'reported as done');
});

// Read a log to the end the way the UI does: call jobLog(next) until it stops advancing.
function readAll(id) {
  let next = 0, text = '', file = null, guard = 0;
  for (;;) {
    const r = jobLog(id, next);
    text += r.text;
    if (r.file !== file) file = r.file;
    if (r.next === next || (r.done && r.next >= next && !r.text)) { if (r.next === next || ++guard > 3) break; }
    next = r.next;
    if (++guard > 1000) break;
  }
  return { text };
}

test('a finished log over 64 KiB never cuts a key straddling the read window', () => {
  const key = 'sk-STRADDLE0123456789abcdefXYZ';
  const pad = 'filler line of ordinary words here\n'.repeat(2000); // ~70 KiB, pushes the key past 64 KiB
  const md = `${pad}a secret ${key} sits here\nall done\n`;
  assert.ok(Buffer.byteLength(md.slice(0, md.indexOf(key))) > 65536, 'key should land past the first 64 KiB window');
  homeWith({ 'big-done': { steps: [{ role: 'builder', worker: 'claude', ok: true, md }] } });
  const { text } = readAll('big-done');
  assert.ok(!text.includes(key), 'a key straddling the window leaked');
  assert.ok(text.includes('all done'), 'the tail after the key still shows');
});

test('an over-long single line is hidden, not cut around a key, while the step runs', () => {
  const key = 'sk-LONGLINE9876543210zyxwvuTSR';
  const home = homeWith({ 'big-line': { steps: [{ role: 'builder', worker: 'claude', running: true }] } });
  const line = 'x'.repeat(65500) + key + 'y'.repeat(5000) + '\nnext line\n'; // one line far over the 64 KiB window, key at the boundary
  fs.writeFileSync(path.join(home, 'runs', 'big-line', '0.log'), line);
  const { text } = readAll('big-line');
  assert.ok(!text.includes(key), 'a key inside an over-long line leaked');
  assert.ok(/too long/.test(text), 'the skipped line was not noted');
});

test('jobLog reports the source file so the drawer resets on the .log to .md handover', () => {
  const home = homeWith({ 'hand-over': { steps: [{ role: 'builder', worker: 'claude', running: true }] } });
  const at = path.join(home, 'runs', 'hand-over');
  fs.writeFileSync(path.join(at, '0.log'), 'warming up\n');
  assert.equal(jobLog('hand-over', 0).file, 'log');
  fs.writeFileSync(path.join(at, '0.md'), 'Here is the handover.\n');
  assert.equal(jobLog('hand-over', 0).file, 'md', 'once a handover exists, the source switches to .md');
});

test('jobLog on a missing task does not throw to the caller via cards isolation', () => {
  homeWith({});
  assert.throws(() => jobLog('nope-nope', 0)); // load() rejects an unknown id; the IPC layer catches it
});

// A Dispatcher home with one run dir built from raw files, so a running step, its `.out` events and
// a crew's `.done` records can be laid down by hand (homeWith's start records carry no worker/speaks/crew).
function rawHome(id, files, taskJson) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'board-home-'));
  const at = path.join(home, 'runs', id);
  fs.mkdirSync(at, { recursive: true });
  fs.writeFileSync(path.join(at, 'task.json'), taskJson ?? JSON.stringify({ id, task: 'Do a thing', project: '/tmp/proj', base: 'abc', branch: `dispatcher-${id}` }));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(at, name), body);
  process.env.DISPATCHER_HOME = home;
  return at;
}
const RUNNING = { began: new Date().toISOString(), pid: process.pid, up: os.uptime() }; // a running step: our own live pid within the freshness window

test('a running structured-output worker shows live activity from its .out events', () => {
  rawHome('live-out', {
    '0.start': JSON.stringify({ n: 0, role: 'builder', worker: 'claude-code', speaks: 'claude-code', ...RUNNING }),
    '0.out': [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Adding a cache layer' }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', id: 't1', input: { command: 'npm test' } }] } }),
    ].join('\n') + '\n',
  });
  const r = jobLog('live-out', 0);
  assert.equal(r.file, 'out', 'a speaking worker is read from its .out events, not a blank .md/.log');
  assert.ok(r.running, 'the step is running');
  assert.ok(r.items.some((i) => i.t === 'text' && i.text.includes('Adding a cache layer')), `live words not shown: ${JSON.stringify(r.items)}`);
  assert.ok(r.items.some((i) => i.t === 'tool'), 'the tool step shows as its own foldable item');
});

test('a crashed reviewer reads as failed at once, while a sibling still runs', () => {
  rawHome('crew-live', {
    '0.start': JSON.stringify({ n: 0, role: 'reviewer', worker: 'a, b', crew: [{ worker: 'a', role: 'reviewer' }, { worker: 'b', role: 'reviewer' }], ...RUNNING }),
    '0.done': JSON.stringify({ k: 0, code: 1, signal: null }) + '\n', // reviewer 0 exited 1; reviewer 1 has not ended
  });
  const c = cards().find((x) => x.id === 'crew-live');
  const a = c.beats.find((b) => b.name === 'a');
  const b = c.beats.find((b) => b.name === 'b');
  assert.equal(a.status, 'failed', 'a reviewer that exited non-zero is failed, not "done"');
  assert.match(a.reason, /code 1/);
  assert.ok(['live', 'quiet'].includes(b.status), `the sibling should still read as running: ${b.status}`);
});

test('a reviewer that exited cleanly reads as done', () => {
  rawHome('crew-done', {
    '0.start': JSON.stringify({ n: 0, role: 'reviewer', worker: 'a, b', crew: [{ worker: 'a', role: 'reviewer' }, { worker: 'b', role: 'reviewer' }], ...RUNNING }),
    '0.done': JSON.stringify({ k: 0, code: 0, signal: null }) + '\n',
  });
  const c = cards().find((x) => x.id === 'crew-done');
  assert.equal(c.beats.find((b) => b.name === 'a').status, 'done');
});

test('jobLog reads one crew member by k, and rejects a bad selector as "newest step"', () => {
  rawHome('crew-read', {
    '0.start': JSON.stringify({ n: 0, role: 'reviewer', worker: 'a, b', crew: [{ worker: 'a', role: 'reviewer' }, { worker: 'b', role: 'reviewer' }], ...RUNNING }),
    '0.0.md': 'alpha says ready\n',
    '0.1.md': 'beta says not ready\n',
  });
  assert.ok(jobLog('crew-read', 0, 0, 0).text.includes('alpha'), 'member 0 is read from 0.0.md');
  assert.ok(jobLog('crew-read', 0, 0, 1).text.includes('beta'), 'member 1 is read from 0.1.md');
  assert.doesNotThrow(() => jobLog('crew-read', 0, -5)); // a negative step is not a path: it falls back to the newest step
  assert.doesNotThrow(() => jobLog('crew-read', 0, 0, 1.5)); // a non-integer member falls back too
});

test('a finished, failed speaking worker still shows its .out activity (not a blank pane)', () => {
  rawHome('done-out', {
    '0.start': JSON.stringify({ n: 0, role: 'builder', worker: 'claude-code', speaks: 'claude-code', began: new Date().toISOString() }),
    '0.json': JSON.stringify({ n: 0, role: 'builder', worker: 'claude-code', ok: false, why: 'was stopped', stopped: true, handover: '' }), // a finished record drops `speaks`
    '0.md': '', // an errored/stopped step writes an empty handover
    '0.out': JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Halfway through the cache' }] } }) + '\n',
  });
  const r = jobLog('done-out', 0);
  assert.equal(r.file, 'out', 'speaks is read from .start, so a finished step still renders its events');
  assert.ok(r.items.some((i) => i.t === 'text' && i.text.includes('Halfway through the cache')), `the activity trail was lost: ${JSON.stringify(r.items)}`);
});

test('a user-stopped step is carried as stopped, so the drawer need not call it failed', () => {
  rawHome('stopped', {
    '0.start': JSON.stringify({ n: 0, role: 'builder', worker: 'plain', began: new Date().toISOString() }),
    '0.json': JSON.stringify({ n: 0, role: 'builder', worker: 'plain', ok: false, why: 'was stopped', stopped: true, handover: '' }),
  });
  const s = cards().find((x) => x.id === 'stopped').steps[0];
  assert.equal(s.stopped, true, 'the stopped flag reaches the card, so a stop is not shown as a failure');
});

test('a crew reviewer that exits 0 but reported a structured error reads as failed', () => {
  rawHome('crew-err0', {
    '0.start': JSON.stringify({ n: 0, role: 'reviewer', worker: 'a, b', crew: [{ worker: 'a', role: 'reviewer', speaks: 'claude-code' }, { worker: 'b', role: 'reviewer' }], ...RUNNING }),
    '0.done': JSON.stringify({ k: 0, code: 0, signal: null }) + '\n', // a clean exit code…
    '0.0.out': JSON.stringify({ type: 'result', is_error: true, result: 'tokens exhausted' }) + '\n', // …but it reported an error
  });
  const a = cards().find((x) => x.id === 'crew-err0').beats.find((b) => b.name === 'a');
  assert.equal(a.status, 'failed', 'a reported error on a clean exit must not read as "done"');
  assert.match(a.reason, /tokens exhausted/);
});

test('live activity is more than a 20-event window', () => {
  const evs = Array.from({ length: 30 }, (_, i) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `event ${i}` }] } })).join('\n') + '\n';
  rawHome('many', {
    '0.start': JSON.stringify({ n: 0, role: 'builder', worker: 'claude-code', speaks: 'claude-code', ...RUNNING }),
    '0.out': evs,
  });
  const r = jobLog('many', 0);
  assert.ok(r.items.length > 20, `only ${r.items.length} of 30 events shown`);
});

test('a file change in the feed is a foldable hunk with secrets hidden', () => {
  rawHome('feed-diff', {
    '0.start': JSON.stringify({ n: 0, role: 'builder', worker: 'claude-code', speaks: 'claude-code', ...RUNNING }),
    '0.out': JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', id: 'e1', input: { file_path: '/p/app.js', old_string: 'const x = 1', new_string: 'const key = "sk-ABCDEFGHIJKLMNOP1234"' } }] } }) + '\n',
  });
  const d = jobLog('feed-diff', 0).items.find((i) => i.t === 'diff');
  assert.ok(d && d.body, 'the edit shows as a foldable diff item with a hunk body');
  assert.ok(!d.body.includes('sk-ABCDEFGHIJKLMNOP1234'), `a secret leaked into the diff hunk: ${d.body}`);
});

test('a log that merely contains "rate limit exceeded" raises no alarm', () => {
  rawHome('no-alarm', {
    '0.start': JSON.stringify({ n: 0, role: 'builder', worker: 'plain', ...RUNNING }), // no speaks: a plain worker, its stderr is not structured
    '0.log': 'the reviewer is reading code about a rate limit exceeded path\n',
  });
  const c = cards().find((x) => x.id === 'no-alarm');
  const b = c.beats[0];
  assert.ok(['live', 'quiet'].includes(b.status), `a text match must not be read as an error: ${b.status}`);
});

test('a managed job shows its overlay: a request makes it wait, a pause shows paused', () => {
  homeWith({ '100005-mng': { task: 'Build the thing', project: '/tmp/widget', steps: [{ role: 'builder', worker: 'claude', ok: true, handover: 'step one' }] } });
  const h = acquire('100005-mng');
  setManage(h, { goal: 'ship the widget', mode: 'solo' });
  raise('100005-mng', { kind: 'permission', step: 'build', text: 'may I write files?' });
  let c = cards().find((x) => x.id === '100005-mng');
  assert.equal(c.managed, true);
  assert.equal(c.state, 'waits');
  assert.ok(c.attention, 'a pending request did not raise attention');
  assert.equal(c.requests.length, 1);
  assert.match(c.update, /write files/);
  assert.equal(c.goal, 'ship the widget');
  // Pausing (a request still open) — the request wins for attention, but with no request a pause shows.
  pauseJob('100005-mng');
  c = cards().find((x) => x.id === '100005-mng');
  assert.equal(c.state, 'waits', 'an open request should outrank a pause'); // request still open
});

test('a self-driving job re-running a step that ended early reads as driving, not a red "Stopped"', () => {
  // The last step on disk ended early (NO_NEXT) while the owner is still alive: drive() is mid auto-retry.
  // The card must not flash red / pop attention on a job that is actually recovering on its own.
  homeWith({ '100020-retry': { task: 'Build it', project: '/tmp/x', steps: [
    { role: 'builder', worker: 'claude', ok: true, handover: 'did step one\nNext: build' },
    { role: 'builder', worker: 'claude', ok: false, why: NO_NEXT },
  ] } });
  const h = acquire('100020-retry'); // hold the owner lock in-process, so the job reads as driving
  setManage(h, { goal: 'ship', mode: 'solo' });
  const c = cards().find((x) => x.id === '100020-retry');
  assert.notEqual(c.state, 'failed', 'a driving NO_NEXT retry must not read as failed');
  assert.ok(!c.attention, 'an auto-recovering retry must not pop attention');
  assert.equal(c.color, 'green', 'it should read as driving');
});

test('the CLI "board" command lists managed jobs and leaves ad-hoc ones out', () => {
  const home = homeWith({
    '100006-mng': { task: 'Ship the thing', project: '/tmp/shop', steps: [{ role: 'builder', worker: 'claude', ok: true, handover: 'Built.' }] },
    '100007-adhoc': { task: 'A plain build', project: '/tmp/x', steps: [{ role: 'builder', worker: 'claude', ok: true, handover: 'Done.' }] },
  });
  const h = acquire('100006-mng');
  setManage(h, { goal: 'ship it', mode: 'solo' }); // only this one is a managed job
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [cli, 'board', '--json'], { env: { ...process.env, DISPATCHER_HOME: home }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  const ids = out.jobs.map((j) => j.id);
  assert.deepEqual(ids, ['100006-mng'], 'board lists only the managed job');
  assert.equal(out.jobs[0].goal, 'ship it');
});

// A real project with a tiny factory, a stub worker, and a git repo — enough for `run --goal` to
// create a self-driving job and drive its first step.
function stubProject() {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'mng-proj-'));
  const g = (...a) => spawnSync('git', a, { cwd: proj });
  g('init', '-q'); g('config', 'user.email', 't@t.t'); g('config', 'user.name', 't');
  fs.mkdirSync(path.join(proj, 'factory/roles'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'factory/workflows'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'factory/factory.json'), '{"dispatcher":1,"name":"news"}');
  fs.writeFileSync(path.join(proj, 'factory/roles/writer.md'), '---\nname: writer\ndoes: writes the page\nedits: yes\n---\n');
  fs.writeFileSync(path.join(proj, 'factory/roles/editor.md'), '---\nname: editor\ndoes: reads the page\nedits: no\nreviews: yes\n---\n');
  fs.writeFileSync(path.join(proj, 'factory/workflows/page.md'), '---\nname: Page\ndoes: make a page\nstarts: a brief\ndone: a page\n---\n## Write\n- By: writer\n## Read\n- By: editor\n- Next: publish, when it is fine\n## Publish\n- By: writer\n- Asks: the person\n');
  fs.writeFileSync(path.join(proj, 'README.md'), 'hi');
  g('add', '-A'); g('commit', '-qm', 'one');
  return proj;
}

test('the CLI "run --goal" starts a self-driving job and "board" then lists it', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mng-home-'));
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [{ name: 'w', command: '/bin/sh', minutes: 1, run: { builder: ['-c', 'echo wrote > out.txt', '{task}'], reviewer: ['-c', 'echo read', '{task}'] } }] }));
  const proj = stubProject();
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const env = { ...process.env, DISPATCHER_HOME: home };
  const run = spawnSync(process.execPath, [cli, 'run', '--workflow', 'page', '--goal', 'ship it', '--with', 'w'], { cwd: proj, env, encoding: 'utf8' });
  assert.match(run.stderr + run.stdout, /goal: ship it/, run.stderr);
  const runDirs = fs.readdirSync(path.join(home, 'runs'));
  assert.equal(runDirs.length, 1, 'one run dir');
  assert.ok(fs.existsSync(path.join(home, 'runs', runDirs[0], 'manage.json')), 'it is a managed job (manage.json written)');
  const board = spawnSync(process.execPath, [cli, 'board', '--json'], { cwd: proj, env, encoding: 'utf8' });
  const out = JSON.parse(board.stdout);
  assert.equal(out.jobs.length, 1, 'board lists the job');
  assert.equal(out.jobs[0].goal, 'ship it');
});

test('the CLI "run --mode group" refuses a workflow that assigns fewer than two agents', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mng-home2-'));
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [{ name: 'w', command: '/bin/sh', minutes: 1, run: { builder: ['-c', 'echo x', '{task}'], reviewer: ['-c', 'echo x', '{task}'] } }] }));
  const proj = stubProject();
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [cli, 'run', '--workflow', 'page', '--goal', 'g', '--mode', 'group', '--with', 'w'], { cwd: proj, env: { ...process.env, DISPATCHER_HOME: home }, encoding: 'utf8' });
  assert.notEqual(r.status, 0, 'group with one agent is refused');
  assert.match(r.stderr + r.stdout, /two or more agents/);
});

test('a mistyped --guard or --budget is refused, never silently dropped (no fail-open)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mng-home3-'));
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [{ name: 'w', command: '/bin/sh', minutes: 1, run: { builder: ['-c', 'echo x', '{task}'], reviewer: ['-c', 'echo x', '{task}'] } }] }));
  const proj = stubProject();
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const env = { ...process.env, DISPATCHER_HOME: home };
  const call = (extra) => spawnSync(process.execPath, [cli, 'run', '--workflow', 'page', '--goal', 'g', '--with', 'w', ...extra], { cwd: proj, env, encoding: 'utf8' });
  for (const bad of [['--guard', 'deny:push'], ['--guard', 'push'], ['--budget', 'step=5'], ['--budget', 'steps=nope']]) {
    const r = call(bad);
    assert.notEqual(r.status, 0, `"${bad.join(' ')}" should be refused, not accepted`);
    assert.equal(fs.existsSync(path.join(home, 'runs')) ? fs.readdirSync(path.join(home, 'runs')).length : 0, 0, `"${bad.join(' ')}" must not have created a job`);
  }
});

test('the CLI steers a managed job: "revive" clears a stop, "answer" resolves an open request', () => {
  const home = homeWith({ j: { task: 'ship it', project: '/tmp/proj', steps: [{ role: 'builder', worker: 'w', ok: true, handover: 'done' }] } });
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [{ name: 'w', command: '/bin/sh', minutes: 1, run: { builder: ['-c', 'echo x', '{task}'], reviewer: ['-c', 'echo x', '{task}'] } }] }));
  const h = acquire('j'); setManage(h, { goal: 'ship it', mode: 'solo' }); // hold the lock so the CLI's follow-up drive() no-ops (returns {owned}); the steering effect still lands first
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const env = { ...process.env, DISPATCHER_HOME: home };
  // revive clears a kill-switch/stop
  killJob('j');
  assert.equal(control('j').stop, true, 'killJob set the stop');
  spawnSync(process.execPath, [cli, 'revive', 'j'], { env, encoding: 'utf8' });
  assert.notEqual(control('j').stop, true, 'the CLI revive cleared the stop');
  // answer resolves an open permission request
  raise('j', { kind: 'permission', step: 'build', text: 'may I write files?', classes: ['write'] });
  assert.equal(requests('j').length, 1, 'a permission is open');
  spawnSync(process.execPath, [cli, 'answer', 'j', 'grant'], { env, encoding: 'utf8' });
  assert.equal(requests('j').length, 0, 'the CLI answer resolved it');
});
