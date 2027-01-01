import './tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startManaged, drive, requests, blockReason, latch, killJob, survivors, clearStop, reviveJob, pickerFor, manageOf, resolve, control, guardCheck, raise, capacityOf, claimHeadroom, capacityBlock, adopt, ownerOf, pauseJob, seatsOf, sendPrompt, archiveJob, queuedPrompt } from '../src/orchestrate.mjs';
import { follow, NO_NEXT, RETRIES } from '../src/flow.mjs';
import { cards } from '../src/board.mjs';
import { load, crew, workers, start } from '../src/run.mjs';
import { AGENTS } from '../src/agents.mjs';
import { project, CLI } from './helpers.mjs';

// A workflow a team with no code can run: lead decides, a writer writes, an editor reviews, lead publishes.
const role = (more) => `---\nname: R\ndoes: works\n${more}---\n`;
const PAGE = '---\nname: Page\ndoes: a\nstarts: b\ndone: c\n---\n## Agree\n- By: lead\n## Write\n- By: writer\n## Read\n- By: editor\n- Next: write, when it is wrong\n- Next: publish, when it is fine\n## Publish\n- By: lead\n- Asks: the person\n';
const FILES = { 'factory/factory.json': '{"dispatcher":1,"name":"news"}', 'factory/roles/lead.md': role(''), 'factory/roles/writer.md': role('edits: yes\n'), 'factory/roles/editor.md': role('reviews: yes\n'), 'factory/workflows/page.md': PAGE };

// A home with one stub worker `w`; each role runs a tiny node program that sees the task as argv[1].
function rig(writer, editor, worker = 'w') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'of-drive-'));
  const as = (js) => ['-e', `const fs=require('fs');const told=process.argv[1];${js}`, '{task}'];
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [{ name: worker, command: process.execPath, run: { builder: as(writer), reviewer: as(editor) } }] }));
  const dir = project({ ...FILES });
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  process.env.DISPATCHER_HOME = home;
  return { home, dir };
}
const WRITE = "fs.appendFileSync('page.txt','x');console.log('Wrote it\\nNext: read')";
const REVIEW = "console.log(fs.readFileSync('page.txt','utf8').length<2?'Too thin\\nNext: write':'No findings\\n**Next: publish.**')";

test('a managed job drives itself through the workflow and stops where a person comes in', async () => {
  const { dir } = rig(WRITE, REVIEW);
  const { id } = startManaged(dir, 'a page on tea', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'publish a page' });
  const r = await drive(id);
  assert.ok(/Publish/.test(r.stop ?? ''), `did not stop at the person gate: ${JSON.stringify(r)}`);
  const steps = load(id).steps.filter((s) => s.role !== 'person');
  assert.deepEqual(steps.map((s) => [s.role, s.next]), [['writer', 'read'], ['editor', 'write'], ['writer', 'read'], ['editor', 'publish']]);

  // Driving it again when it waits on a person takes no new step (no spawn, no token burn).
  const before = load(id).steps.length;
  const again = await drive(id);
  assert.ok(/Publish/.test(again.stop ?? ''), 'a waiting job should re-report the same gate');
  assert.equal(load(id).steps.length, before, 'a waiting job must not take another step');
});

test('a step that ends early (no handover line) is re-run a few times, and finishes without a person', async () => {
  // The writer ends with no "Next:" line the first two times (an early exit), then finishes on the third.
  const EARLY = "const n=(fs.existsSync('t')?+fs.readFileSync('t','utf8'):0)+1;fs.writeFileSync('t',String(n));if(n<3){console.log('I had a look around.')}else{fs.appendFileSync('page.txt','x');console.log('Wrote it\\nNext: read')}";
  const { dir } = rig(EARLY, REVIEW);
  const { id } = startManaged(dir, 'a page on tea', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'ship' });
  const r = await drive(id);
  const writes = load(id).steps.filter((s) => s.role === 'writer');
  assert.equal(writes.filter((s) => s.why === NO_NEXT).length, 2, 'the two early exits were re-run automatically, not left for a person');
  assert.ok(writes.some((s) => s.ok && s.next === 'read'), 'the third attempt finished and named the next step');
  assert.ok(/Publish/.test(r.stop ?? ''), `after the retries the job drove on to the person gate: ${JSON.stringify(r)}`);
});

test('a worker whose command disappears raises a stuck request, not a silent retry loop', async () => {
  const { home, dir } = rig(WRITE, REVIEW);
  const { id } = startManaged(dir, 'a page on tea', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'ship' });
  // The worker stays in workers.json, but its command is now gone (uninstalled / moved).
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [{ name: 'w', command: '/no/such/worker-xyz', run: { builder: ['-e', '1', '{task}'], reviewer: ['-e', '1', '{task}'] } }] }));
  await drive(id);
  const reqs = requests(id);
  const stuck = reqs.find((q) => q.kind === 'stuck');
  assert.ok(stuck, `no stuck request was raised: ${JSON.stringify(reqs)}`);
  assert.match(stuck.text, /cannot start/);
  assert.ok(cards().find((x) => x.id === id).blocked, 'the stuck job must be blocked so the 4s driver skips it instead of re-running the same step forever');
});

test('a step that never finishes is re-run only RETRIES times, then waits for the person (no endless loop)', async () => {
  const NEVER = "console.log('I had a look around.')"; // no handover line, ever
  const { dir } = rig(NEVER, REVIEW);
  const { id } = startManaged(dir, 'a page on tea', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'ship' });
  await drive(id);
  const writes = load(id).steps.filter((s) => s.role === 'writer');
  assert.equal(writes.length, RETRIES + 1, `the step ran the initial time plus RETRIES, then stopped, not forever: ${writes.length}`);
  assert.ok(writes.every((s) => s.why === NO_NEXT), 'every attempt was the same early exit');
});

test('the CLI "answer --next end" signs off a person-gate and the job ends, exit 0, no lock held', async () => {
  const { home, dir } = rig(WRITE, REVIEW);
  const { id } = startManaged(dir, 'a page on tea', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'ship' });
  const r1 = await drive(id);
  assert.ok(/Publish/.test(r1.stop ?? ''), `did not reach the person gate: ${JSON.stringify(r1)}`);
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [cli, 'answer', id, '--next', 'end', 'ship it now'], { cwd: dir, env: { ...process.env, DISPATCHER_HOME: home }, encoding: 'utf8' });
  assert.equal(r.status, 0, `answer at a gate should exit 0: ${r.stderr}`);
  const steps = load(id).steps;
  assert.ok(steps.some((s) => s.next === 'end' && s.said === 'ship it now'), `the sign-off did not route to end: ${JSON.stringify(steps.map((s) => [s.role, s.next, s.said]))}`);
  const card = cards().find((c) => c.id === id);
  assert.ok(['end', 'done'].includes(card.state), `the job should have finished after the sign-off, was ${card.state}`);
  assert.equal(ownerOf(id), null, 'the CLI released the owner lock after answering');
});

const card = (id) => cards().find((c) => c.id === id);

test('a job\u2019s progress climbs with the plan and is 100 at the end; a job with no plan has none', async () => {
  const { home, dir } = rig(WRITE, REVIEW);
  const { id } = startManaged(dir, 'a page on tea', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'ship' });
  const p0 = card(id).progress;
  assert.ok(typeof p0 === 'number' && p0 >= 0 && p0 <= 100, `progress should be a number, was ${p0}`);
  await drive(id); // to the publish gate
  const p1 = card(id).progress;
  assert.ok(p1 > p0, `progress should climb with the plan: ${p0} -> ${p1}`);
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  spawnSync(process.execPath, [cli, 'answer', id, '--next', 'end', 'ship it'], { cwd: dir, env: { ...process.env, DISPATCHER_HOME: home }, encoding: 'utf8' });
  assert.equal(card(id).progress, 100, 'at the end the whole plan is done');
  // A plain job with no workflow has no plan, so no progress (the dots run as a loader).
  const plain = start(dir, 'just say hi', {});
  assert.equal(card(plain.id).progress, null, 'a job with no workflow has no progress');
});

test('closing a job hides it from the board but keeps it on disk', async () => {
  const { dir } = rig(WRITE, REVIEW);
  const { id } = startManaged(dir, 'a page on tea', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'ship' });
  await drive(id); // it now waits at the publish gate
  assert.ok(card(id), 'the job is on the board before it is closed');
  archiveJob(id);
  assert.equal(card(id), undefined, 'a closed job is gone from the board');
  assert.ok(fs.existsSync(path.join(load(id).at, 'task.json')), 'but the run is kept on disk');
  assert.equal(control(id).archived, true);
});

test('Send Now replaces the task for every later step, and repeated sends still run', async () => {
  // The writer records the prompt it was handed, so we can prove the new task reached the worker.
  const { dir } = rig("fs.writeFileSync('page.txt',told);console.log('Wrote it\\nNext: read')", REVIEW);
  const { id } = startManaged(dir, 'the old task', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'ship' });
  const r = await sendPrompt(id, 'BUILD THE NEW THING');
  assert.deepEqual(r, { sent: true });
  const t = load(id);
  assert.equal(t.task, 'BUILD THE NEW THING', 'the task the workers follow is replaced');
  assert.equal(t.task0, 'the old task', 'the original task is kept as task0');
  assert.equal(queuedPrompt(id), null, 'the queued prompt is cleared once sent');
  assert.ok(!control(id).paused, 'the job is un-paused so the driver runs it again');
  await drive(id); // the writer runs with the new task
  const seen = fs.readFileSync(path.join(t.work, 'page.txt'), 'utf8');
  assert.ok(seen.includes('BUILD THE NEW THING'), `the worker's prompt should carry the new task: ${seen.slice(0, 120)}`);
  // Repeated sends on a job still at a worker step all take effect (each resets the repeat counter),
  // and it then runs the latest — a person's send is never refused as "done too many times".
  const j = startManaged(dir, 'first', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'ship' });
  for (const n of [2, 3, 4, 5]) { const x = await sendPrompt(j.id, `TASK ${n}`); assert.deepEqual(x, { sent: true }, `send #${n} should go through`); }
  assert.equal(load(j.id).task, 'TASK 5');
  await drive(j.id);
  assert.ok(fs.readFileSync(path.join(load(j.id).work, 'page.txt'), 'utf8').includes('TASK 5'), 'the worker runs with the latest sent task after repeated sends');
});

test('Send Now is refused at a person gate, so it cannot forge a sign-off', async () => {
  const { dir } = rig(WRITE, REVIEW);
  const { id } = startManaged(dir, 'a page on tea', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'ship' });
  await drive(id); // parks at the Publish gate (By: lead, Asks: the person)
  const before = load(id).task;
  await assert.rejects(() => sendPrompt(id, 'deploy it now'), /waiting on you/i, 'a steering prompt must not run a gated step');
  assert.equal(load(id).task, before, 'a refused send leaves the task untouched');
  assert.ok(!control(id).paused, 'a refused send does not strand the job paused');
});

// The kill-switch gate for concurrent reviewers: a step done by two reviewers must stay as stoppable
// as one. Two reviewers trap SIGTERM and record their own pids; killJob, the latch and the quit sweep
// must each leave zero of them alive.
const alivePid = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
for (const [how, stop] of [['killJob', (id, o) => o.killJob(id)], ['the latch', (id, o) => o.latch()], ['the quit sweep', (id, o) => o.stopWorkers(id)]]) {
  test(`two concurrent reviewers all die under ${how}`, async () => {
    const o = await import('../src/orchestrate.mjs');
    const TRAP = `process.on('SIGTERM',()=>{});process.on('SIGINT',()=>{});fs.writeFileSync(process.env.PIDDIR+'/pid-'+told,String(process.pid));setInterval(()=>{},1e9)`;
    const { dir, home } = rig(WRITE, TRAP);
    const piddir = fs.mkdtempSync(path.join(os.tmpdir(), 'pid-')); process.env.PIDDIR = piddir;
    const { id } = startManaged(dir, 'a reviewed page', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' });
    const run = load(id);
    const w = workers(AGENTS, dir).find((x) => x.name === 'w');
    const team = [{ worker: w, role: 'editor', text: 'A' }, { worker: w, role: 'editor', text: 'B' }];
    const h = o.acquire(id); // crew runs under the job's owner, as drive() does
    const running = crew(run, team, { more: { step: 'read', reads: true }, owner: h.gen }); // not awaited: it resolves only once the reviewers exit
    const ok = await until(() => fs.existsSync(path.join(piddir, 'pid-A')) && fs.existsSync(path.join(piddir, 'pid-B')), 6000);
    assert.ok(ok, 'both reviewers started and recorded their pids');
    const pids = ['A', 'B'].map((t) => Number(fs.readFileSync(path.join(piddir, `pid-${t}`), 'utf8')));
    assert.ok(pids.every(alivePid), 'both reviewers are alive before the stop');
    stop(id, o);
    await running; // the leader (and its reviewers) must now be reaped
    const gone = await until(() => pids.every((p) => !alivePid(p)), 6000);
    assert.ok(gone, `${how} left a reviewer alive: ${pids.filter(alivePid).join(', ')}`);
  });
}

test('a step by two reviewers runs them at once and joins their routes', async () => {
  const FAN = '---\nname: Page\ndoes: a\nstarts: b\ndone: c\n---\n## Write\n- By: writer\n## Check\n- By: editor, auditor\n- Next: write, when it is wrong\n- Next: publish, when it is fine\n## Publish\n- By: lead\n- Asks: the person\n';
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'of-fan-'));
  const WRITE_CHECK = "fs.appendFileSync('page.txt','xx');console.log('Wrote it\\nNext: check')"; // 2+ chars so REVIEW routes to publish, not back to write
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [{ name: 'w', command: process.execPath, run: { builder: ['-e', `const fs=require('fs');const told=process.argv[1];${WRITE_CHECK}`, '{task}'], reviewer: ['-e', `const fs=require('fs');const told=process.argv[1];${REVIEW}`, '{task}'] } }] }));
  const dir = project({ ...FILES, 'factory/roles/auditor.md': role('reviews: yes\n'), 'factory/workflows/page.md': FAN });
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  process.env.DISPATCHER_HOME = home;
  const { id } = startManaged(dir, 'a reviewed page', { workflow: 'page', does: { writer: 'w', editor: 'w', auditor: 'w' }, goal: 'x' });
  const r = await drive(id);
  assert.ok(/Publish/.test(r.stop ?? ''), `did not reach the person gate after the crew: ${JSON.stringify(r)}`);
  const check = load(id).steps.find((s) => s.step === 'check');
  assert.ok(check?.crew?.length === 2, `the check step did not run as a crew of two: ${JSON.stringify(check)}`);
  assert.equal(check.next, 'publish', 'two agreeing reviewers joined to the publish route');
  assert.ok(check.crew.every((p) => p.ok), 'both reviewers finished cleanly');
});

// The desktop Simple tab seats a builder + N reviewers onto crew-N. Prove the real software crew2 is
// accepted with just two reviewers (no reviewer3) and that its review runs as a concurrent crew of two.
test('the software crew2 is accepted with two reviewers and drives its review as a crew of two', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'of-crew2-'));
  // The builder runs on both the build step and the try step; route by a marker so build→try→review.
  const BUILD = "if(fs.existsSync('.built')){console.log('Tried it\\nNext: review')}else{fs.writeFileSync('.built','1');console.log('Built it\\nNext: try')}";
  const CLEAN = "console.log('No findings\\n**Next: merge.**')";
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [{ name: 'w', command: process.execPath, run: { builder: ['-e', BUILD, '{task}'], reviewer: ['-e', CLEAN, '{task}'] } }] }));
  const dir = project({ 'app.js': 'x\n' });
  spawnSync(process.execPath, [CLI, 'setup', dir]);
  for (const a of [['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  process.env.DISPATCHER_HOME = home;
  const { id } = startManaged(dir, 'build a thing', { workflow: 'crew2', does: { builder: 'w', reviewer: 'w', reviewer2: 'w' }, goal: 'x' }); // no reviewer3
  await drive(id);
  const review = load(id).steps.find((s) => s.step === 'review');
  assert.ok(review?.crew?.length === 2, `the review step did not run as a crew of two: ${JSON.stringify(review)}`);
  assert.ok(review.crew.every((p) => p.ok), 'both reviewers finished cleanly');
});

test('a running crew shows a heartbeat per reviewer and reads as "reviewing"', async () => {
  const o = await import('../src/orchestrate.mjs');
  const slow = "setTimeout(()=>console.log('Reads clean\\nNext: publish'),1500)"; // alive ~1.5s, then a clean verdict
  const { dir, home } = rig(WRITE, slow);
  const { id } = startManaged(dir, 'a reviewed page', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' });
  const run = load(id);
  const w = workers(AGENTS, dir).find((x) => x.name === 'w');
  const h = o.acquire(id);
  const running = crew(run, [{ worker: w, role: 'editor', text: 'A' }, { worker: w, role: 'editor', text: 'B' }], { more: { step: 'read', reads: true }, owner: h.gen });
  const ok = await until(() => cards().find((x) => x.id === id)?.beats?.length === 2, 4000);
  assert.ok(ok, 'two heartbeats while the crew runs');
  const c = cards().find((x) => x.id === id);
  assert.match(c.update, /reviewing/, `a running crew should read as reviewing, not "is on it": ${c.update}`);
  assert.ok(c.beats.every((b) => ['live', 'quiet', 'done'].includes(b.status)), 'each heartbeat has a real status');
  await running;
});

test('a plain run (no owner) parks a two-reviewer step instead of fanning out', () => {
  const FAN = '---\nname: Page\ndoes: a\nstarts: b\ndone: c\n---\n## Write\n- By: writer\n## Check\n- By: editor, auditor\n- Next: write, when it is wrong\n- Next: publish, when it is fine\n## Publish\n- By: lead\n- Asks: the person\n';
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'of-plain-'));
  const node = (js) => ['-e', `const fs=require('fs');const told=process.argv[1];${js}`, '{task}'];
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [{ name: 'w', command: process.execPath, run: { builder: node("fs.appendFileSync('page.txt','xx');console.log('Wrote it\\nNext: check')"), reviewer: node(REVIEW) } }] }));
  const dir = project({ ...FILES, 'factory/roles/auditor.md': role('reviews: yes\n'), 'factory/workflows/page.md': FAN });
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [cli, 'run', 'make a page', '--workflow', 'page', '--with', 'w'], { cwd: dir, env: { ...process.env, DISPATCHER_HOME: home }, encoding: 'utf8' });
  assert.match(r.stderr + r.stdout, /is for editor, auditor/, `a plain run should park the crew step, not fan out: ${r.stderr}`);
  const runDir = path.join(home, 'runs', fs.readdirSync(path.join(home, 'runs'))[0]);
  const id = path.basename(runDir);
  const stepFiles = fs.readdirSync(runDir);
  assert.ok(!stepFiles.some((f) => /^\d+\.0\.md$/.test(f)), 'no crew step files were written on a plain run');
  // The park tells the person to move it on with `--next <step>`; that path must still reach the gate,
  // even though works()/doerOf now treat the multi-reviewer step as an agent's.
  const on = spawnSync(process.execPath, [cli, 'run', '--on', id, '--next', 'publish'], { cwd: dir, env: { ...process.env, DISPATCHER_HOME: home }, encoding: 'utf8' });
  assert.match(on.stderr + on.stdout, /Publish/, `--next publish should skip the parked crew step and reach the Publish gate: ${on.stderr}`);
});

test('when two reviewers disagree, the earliest step (the send-back) wins', async () => {
  const FAN = '---\nname: Page\ndoes: a\nstarts: b\ndone: c\n---\n## Write\n- By: writer\n## Check\n- By: editor, auditor\n- Next: write, when it is wrong\n- Next: publish, when it is fine\n## Publish\n- By: lead\n- Asks: the person\n';
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'of-fan2-'));
  const node = (js) => ['-e', `const fs=require('fs');const told=process.argv[1];${js}`, '{task}'];
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [
    { name: 'w', command: process.execPath, run: { builder: node("fs.appendFileSync('page.txt','xx');console.log('Wrote it\\nNext: check')"), reviewer: node(REVIEW) } }, // routes to publish (page is thick)
    { name: 'w2', command: process.execPath, run: { builder: node("console.log('Done')"), reviewer: node("console.log('Not ready\\nNext: write')") } }, // always sends back
  ] }));
  const dir = project({ ...FILES, 'factory/roles/auditor.md': role('reviews: yes\n'), 'factory/workflows/page.md': FAN });
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  process.env.DISPATCHER_HOME = home;
  const { id } = startManaged(dir, 'a reviewed page', { workflow: 'page', does: { writer: 'w', editor: 'w', auditor: 'w2' }, goal: 'x' });
  await drive(id);
  const check = load(id).steps.find((s) => s.step === 'check');
  assert.ok(check?.crew?.length === 2, `the check step did not run as a crew: ${JSON.stringify(check)}`);
  assert.equal(check.next, 'write', 'the send-back (earliest step) wins over the publish route');
});

test('a crew the budget cannot afford blocks at the gate, shown as "Budget reached", not a silent spin', async () => {
  const FAN = '---\nname: Page\ndoes: a\nstarts: b\ndone: c\n---\n## Write\n- By: writer\n## Check\n- By: editor, auditor\n- Next: write, when it is wrong\n- Next: publish, when it is fine\n## Publish\n- By: lead\n- Asks: the person\n';
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'of-bud-'));
  const node = (js) => ['-e', `const fs=require('fs');const told=process.argv[1];${js}`, '{task}'];
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [{ name: 'w', command: process.execPath, run: { builder: node("fs.appendFileSync('page.txt','xx');console.log('Wrote it\\nNext: check')"), reviewer: node(REVIEW) } }] }));
  const dir = project({ ...FILES, 'factory/roles/auditor.md': role('reviews: yes\n'), 'factory/workflows/page.md': FAN });
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  process.env.DISPATCHER_HOME = home;
  const { id } = startManaged(dir, 'a reviewed page', { workflow: 'page', does: { writer: 'w', editor: 'w', auditor: 'w' }, goal: 'x', budget: { steps: 2 } });
  await drive(id); // Write (1 step) runs; the Check crew of 2 would make 3 > 2, so the gate must stop it
  const check = load(id).steps.find((s) => s.step === 'check');
  assert.ok(!check, `the crew must not run when the budget cannot afford it: ${JSON.stringify(check)}`);
  const c = cards().find((x) => x.id === id);
  assert.equal(c.label, 'Budget reached', `the card should name the budget, not spin: ${JSON.stringify(c)}`);
  assert.ok(c.blocked, 'a budget-blocked job must be left alone by the 4s driver, not retried forever');
});

test('handover gives a stand-in the role its agent can no longer fill, and the job runs with it', async () => {
  const o = await import('../src/orchestrate.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'of-ho-'));
  const node = (js) => ['-e', `const fs=require('fs');const told=process.argv[1];${js}`, '{task}'];
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [
    { name: 'w', command: process.execPath, run: { builder: node("console.log('b')"), reviewer: node("console.log('r')") } },
    { name: 'w2', command: process.execPath, run: { builder: node("fs.appendFileSync('page.txt','x');console.log('Wrote it\\nNext: read')"), reviewer: node(REVIEW) } },
  ] }));
  const dir = project({ ...FILES });
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  process.env.DISPATCHER_HOME = home;
  const { id } = startManaged(dir, 'a page', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x', standins: ['w2'] });
  const moved = o.handover(id, 'w'); // w ran out; w2 stands in
  assert.deepEqual(o.seatsOf(id), { writer: 'w2', editor: 'w2' }, 'both seats w held pass to the stand-in');
  assert.ok(moved.some((m) => m.from === 'w' && m.to === 'w2'), `the move is recorded: ${JSON.stringify(moved)}`);
  await drive(id);
  const ran = load(id).steps.find((s) => s.worker === 'w2');
  assert.ok(ran, `the job should run with the stand-in after handover: ${JSON.stringify(load(id).steps.map((s) => s.worker))}`);
  const c = cards().find((x) => x.id === id);
  assert.ok(c.agents.includes('w2'), 'the card chip shows the stand-in now');
  assert.ok(c.handover?.length, 'the card carries the handover for display');
});

test('handover holds when there is no stand-in, and refuses one the guardrails cannot keep', async () => {
  const o = await import('../src/orchestrate.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'of-ho2-'));
  const node = (js) => ['-e', `const fs=require('fs');const told=process.argv[1];${js}`, '{task}'];
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [
    { name: 'w', command: process.execPath, run: { builder: node("console.log('b')"), reviewer: node("console.log('r')") } },
    { name: 'wpush', command: process.execPath, push: true, run: { builder: node("console.log('b')"), reviewer: node("console.log('r')") } }, // cannot be kept from push
  ] }));
  const dir = project({ ...FILES });
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  process.env.DISPATCHER_HOME = home;
  const none = startManaged(dir, 'p', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x', standins: [] });
  assert.equal(o.handover(none.id, 'w'), null, 'no stand-in: handover holds');
  assert.deepEqual(o.seatsOf(none.id), {}, 'no seat changed');
  const guarded = startManaged(dir, 'p', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x', guard: { deny: ['push'], ask: [] }, standins: ['wpush'] });
  assert.equal(o.handover(guarded.id, 'w'), null, 'a stand-in that cannot be kept from a denied class is refused');
  assert.deepEqual(o.seatsOf(guarded.id), {}, 'no seat changed when the only stand-in fails the guard');
});

// A home with named stub workers for the auto-handover tests. `hang` never exits (times out on its cap).
function autoHome(workers) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'of-auto-'));
  const node = (js) => ['-e', `const fs=require('fs');const told=process.argv[1];${js}`, '{task}'];
  const defs = { WRITE, REVIEW, HANG: 'setInterval(()=>{},1e9)', BOOM: "console.error('boom');process.exit(1)", CLEAN: "console.log('No findings\\nNext: publish')" };
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: workers.map((w) => ({ name: w.name, command: process.execPath, ...(w.minutes ? { minutes: w.minutes } : {}), run: { builder: node(defs[w.build] ?? w.build ?? "console.log('b')"), reviewer: node(defs[w.review] ?? w.review ?? defs.CLEAN) } })) }));
  const dir = project({ ...FILES, 'factory/roles/auditor.md': role('reviews: yes\n'), 'factory/workflows/crew.md': '---\nname: Crew\ndoes: a\nstarts: b\ndone: c\n---\n## Write\n- By: writer\n## Check\n- By: editor, auditor\n- Next: write, when wrong\n- Next: publish, when fine\n## Publish\n- By: lead\n- Asks: the person\n' });
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  process.env.DISPATCHER_HOME = home;
  return { home, dir };
}

test('an agent that runs out of its own time mid-step hands its role to a stand-in, no person needed', async () => {
  const o = await import('../src/orchestrate.mjs');
  const { dir } = autoHome([{ name: 'slow', minutes: 0.03, build: 'HANG' }, { name: 'fast', build: 'WRITE' }, { name: 'rev', review: 'CLEAN' }]);
  const { id } = startManaged(dir, 'a timed-out page', { workflow: 'page', does: { writer: 'slow', editor: 'rev' }, goal: 'x', standins: ['fast'] });
  await drive(id);
  assert.equal(o.seatsOf(id).writer, 'fast', 'the timed-out writer seat passed to the stand-in by itself');
  assert.ok(load(id).steps.some((s) => s.worker === 'fast' && !s.reads && s.ok), 'the stand-in then ran the Write step');
  const c = cards().find((x) => x.id === id);
  assert.notEqual(c.state, 'failed', `the job moved on, not stuck failed: ${c.state}`);
  assert.ok(c.handover?.some((m) => m.to === 'fast'), 'the card shows the handover');
});

test('an ordinary failure (exit 1, not exhaustion) stays failed even with a stand-in free', async () => {
  const o = await import('../src/orchestrate.mjs');
  const { dir } = autoHome([{ name: 'boom', build: 'BOOM' }, { name: 'fast', build: 'WRITE' }, { name: 'rev' }]);
  const { id } = startManaged(dir, 'a crashing page', { workflow: 'page', does: { writer: 'boom', editor: 'rev' }, goal: 'x', standins: ['fast'] });
  await drive(id);
  assert.deepEqual(o.seatsOf(id), {}, 'no handover for a plain crash');
  assert.equal(cards().find((x) => x.id === id).state, 'failed', 'it waits for a person');
});

test('a mid-step exhaustion with no stand-in stays failed', async () => {
  const o = await import('../src/orchestrate.mjs');
  const { dir } = autoHome([{ name: 'slow', minutes: 0.03, build: 'HANG' }, { name: 'rev' }]);
  const { id } = startManaged(dir, 'a stuck page', { workflow: 'page', does: { writer: 'slow', editor: 'rev' }, goal: 'x', standins: [] });
  await drive(id);
  assert.deepEqual(o.seatsOf(id), {}, 'no seat to pass to');
  assert.equal(cards().find((x) => x.id === id).state, 'failed');
});

test('one crew reviewer running out of time moves only its seat, and the review re-runs to the gate', async () => {
  const o = await import('../src/orchestrate.mjs');
  const { dir } = autoHome([{ name: 'wr', build: "fs.appendFileSync('page.txt','x');console.log('Wrote it\\nNext: check')" }, { name: 'slow', minutes: 0.03, review: 'HANG' }, { name: 'rev', review: 'CLEAN' }, { name: 'sub', review: 'CLEAN' }]);
  const { id } = startManaged(dir, 'a crew page', { workflow: 'crew', does: { writer: 'wr', editor: 'slow', auditor: 'rev' }, goal: 'x', standins: ['sub'] });
  await drive(id);
  assert.equal(o.seatsOf(id).editor, 'sub', 'only the timed-out reviewer seat moved');
  assert.equal(o.seatsOf(id).auditor, undefined, 'the reviewer that was fine kept its seat');
  const checks = load(id).steps.filter((s) => s.step === 'check');
  assert.ok(checks.some((s) => (s.crew ?? []).some((c) => c.worker === 'sub' && c.ok)), 'the stand-in reviewed on the re-run');
  assert.notEqual(cards().find((x) => x.id === id).state, 'failed', 'the job reached the person gate, not a dead end');
});

test('an account used up DURING a step (not just before it) hands the seat over by itself', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'of-spend-'));
  const node = (js) => ['-e', `const fs=require('fs');const told=process.argv[1];${js}`, '{task}'];
  const H = JSON.stringify(home);
  // w's builder spends its quota to full (writes a fresh 97% reading for THIS hour) and then fails.
  const spend = `fs.mkdirSync(${H}+'/limits/w',{recursive:true});const h=new Date().toISOString().slice(0,13);fs.writeFileSync(${H}+'/limits/w/'+h+'.json',JSON.stringify({at:Date.now(),plan:'Pro',limits:[{title:'Now, 5 hours',used:97,resets:new Date(Date.now()+7200000).toISOString(),main:true}]}));process.exit(1)`;
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [
    { name: 'w', command: process.execPath, run: { builder: node(spend), reviewer: node("console.log('r')") } },
    { name: 'sub', command: process.execPath, run: { builder: node(WRITE), reviewer: node("console.log('No findings\\nNext: publish')") } },
  ] }));
  const dir = project({ ...FILES });
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  process.env.DISPATCHER_HOME = home;
  meterWorker(home, 40, 'w'); // a fresh, ok reading BEFORE the step, so the gate lets w run
  const { id } = startManaged(dir, 'a quota page', { workflow: 'page', does: { writer: 'w', editor: 'sub' }, goal: 'x', standins: ['sub'] });
  await drive(id);
  assert.equal(capacityOf({ name: 'w', agent: 'claude-code' }), 'full', 'the reading w left behind is full');
  assert.equal(seatsOf(id).writer, 'sub', 'a mid-step quota exhaustion moved the seat to the stand-in');
  assert.ok(load(id).steps.some((s) => s.worker === 'sub' && !s.reads && s.ok), 'the stand-in then did the Write');
  assert.notEqual(cards().find((x) => x.id === id).state, 'failed');
});

test('an automatic handover never overrides a person who paused the job', async () => {
  const { dir } = autoHome([{ name: 'slow', minutes: 0.03, build: 'HANG' }, { name: 'rev' }, { name: 'fast', build: 'WRITE' }]);
  const { id } = startManaged(dir, 'a paused page', { workflow: 'page', does: { writer: 'slow', editor: 'rev' }, goal: 'x', standins: ['fast'] });
  const running = drive(id); // slow hangs and will time out at ~1.8s
  await new Promise((r) => setTimeout(r, 500));
  pauseJob(id); // the person pauses while the step is still running
  await running;
  assert.deepEqual(seatsOf(id), {}, 'a paused job is not handed over behind the person');
  assert.ok(control(id).paused, 'and it stays paused');
  assert.ok(!load(id).steps.some((s) => s.worker === 'fast'), 'the stand-in never ran');
});

test('a kill during the auto-handover rerun leaves nothing alive', async () => {
  const { dir } = autoHome([{ name: 'slow', minutes: 0.03, build: 'HANG' }, { name: 'rev' }, { name: 'slow2', minutes: 5, build: 'HANG' }]);
  const { id } = startManaged(dir, 'a killed rerun', { workflow: 'page', does: { writer: 'slow', editor: 'rev' }, goal: 'x', standins: ['slow2'] });
  const running = drive(id); // slow times out ~1.8s, hands to slow2, which also hangs
  assert.ok(await until(() => load(id).steps.some((s) => s.worker === 'slow2' && s.running), 6000), 'the stand-in is running the rerun');
  killJob(id);
  await running;
  assert.equal(survivors(id).length, 0, 'the kill reaped the rerun');
  assert.ok(control(id).stop, 'the job is stopped');
});

test('a failed job retries once per click, then blocks again', async () => {
  const o = await import('../src/orchestrate.mjs');
  const { dir } = rig("console.error('boom');process.exit(1)", REVIEW);
  const { id } = startManaged(dir, 'a doomed page', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' });
  await drive(id);
  let c = cards().find((x) => x.id === id);
  assert.equal(c.state, 'failed'); assert.ok(c.blocked, 'a fresh failure is blocked');
  o.retryJob(id);
  c = cards().find((x) => x.id === id);
  assert.ok(!c.blocked, 'after Retry the driver is allowed to run the step again');
  await drive(id); // re-runs, fails again — a new step with a new `began`
  c = cards().find((x) => x.id === id);
  assert.equal(c.state, 'failed'); assert.ok(c.blocked, 'a second failure blocks again without another Retry');
});

test('raising the budget keeps the goal, mode and guard', async () => {
  const o = await import('../src/orchestrate.mjs');
  const { dir } = rig(WRITE, REVIEW);
  const { id } = startManaged(dir, 'a reviewed page', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'ship it', budget: { steps: 5, minutes: 10 }, guard: { deny: [], ask: [] } });
  const before = o.manageOf(id);
  o.reBudget(id, { steps: before.budget.steps + 20 });
  const after = o.manageOf(id);
  assert.equal(after.goal, before.goal, 'goal kept');
  assert.equal(after.mode, before.mode, 'mode kept');
  assert.deepEqual(after.guard, before.guard, 'guard kept');
  assert.equal(after.budget.steps, before.budget.steps + 20, 'steps raised');
  assert.equal(after.budget.minutes, before.budget.minutes, 'minutes kept (budget merged, not reset)');
});

test('a crew with a missing worker writes no half-step, so the job is not wedged (and resumes once restored)', async () => {
  const o = await import('../src/orchestrate.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'of-miss-'));
  const node = (js) => ['-e', `const fs=require('fs');const told=process.argv[1];${js}`, '{task}'];
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [
    { name: 'w', command: process.execPath, run: { builder: node("console.log('b')"), reviewer: node("console.log('Reads clean')") } },
    { name: 'gone', command: '/nonexistent/reviewer-x', run: { builder: node("console.log('b')"), reviewer: node("console.log('x')") } }, // its program is not installed
  ] }));
  const dir = project({ ...FILES, 'factory/roles/auditor.md': role('reviews: yes\n') });
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  process.env.DISPATCHER_HOME = home;
  const { id } = startManaged(dir, 'a reviewed page', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' });
  const run = load(id);
  const w = workers(AGENTS, dir).find((x) => x.name === 'w');
  const gone = workers(AGENTS, dir).find((x) => x.name === 'gone');
  const h = o.acquire(id);
  await assert.rejects(crew(run, [{ worker: w, role: 'editor', text: 'A' }, { worker: gone, role: 'auditor', text: 'B' }], { more: { step: 'check', reads: true }, owner: h.gen }), /not installed/);
  const files = fs.readdirSync(run.at);
  assert.ok(!files.some((f) => /^1\.start$/.test(f)), `a missing worker left a half-written step: ${files.join(', ')}`);
  assert.ok(!files.some((f) => /^1\.pid$/.test(f)), 'a missing worker left a pid with no step');
  // Restored: the same step now runs cleanly, so the earlier failure wedged nothing.
  await crew(load(id), [{ worker: w, role: 'editor', text: 'A' }, { worker: w, role: 'auditor', text: 'B' }], { more: { step: 'check', reads: true }, owner: h.gen });
  assert.ok(fs.existsSync(path.join(run.at, '1.json')), 'the step ran once the worker was restored');
});

test('a reviewer past its own time cap brings the whole crew down, grandchildren and all', async () => {
  const o = await import('../src/orchestrate.mjs');
  const piddir = fs.mkdtempSync(path.join(os.tmpdir(), 'pid-')); process.env.PIDDIR = piddir;
  // Traps SIGTERM (so only the group SIGKILL ends it), spawns a SIGTERM-trapping grandchild, records both
  // pids, prints a clean "Next: publish" then hangs forever — a reviewer that looks fine but never ends.
  const TRAP = `process.on('SIGTERM',()=>{});const g=require('child_process').spawn(process.execPath,['-e','process.on("SIGTERM",()=>{});setInterval(()=>{},1e9)']);fs.writeFileSync(process.env.PIDDIR+'/pid-'+told,String(process.pid));fs.writeFileSync(process.env.PIDDIR+'/gc-'+told,String(g.pid));console.log('Looks fine\\nNext: publish');setInterval(()=>{},1e9)`;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'of-cap-'));
  const node = (js) => ['-e', `const fs=require('fs');const told=process.argv[1];${js}`, '{task}'];
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [
    { name: 'slow', command: process.execPath, minutes: 0.02, run: { builder: node("console.log('b')"), reviewer: node(TRAP) } }, // ~1.2s cap
    { name: 'hang', command: process.execPath, minutes: 5, run: { builder: node("console.log('b')"), reviewer: node(TRAP) } }, // would run far longer
  ] }));
  const dir = project({ ...FILES, 'factory/roles/auditor.md': role('reviews: yes\n') });
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  process.env.DISPATCHER_HOME = home;
  const { id } = startManaged(dir, 'a reviewed page', { workflow: 'page', does: { writer: 'slow', editor: 'slow' }, goal: 'x' });
  const run = load(id);
  const slow = workers(AGENTS, dir).find((x) => x.name === 'slow');
  const hang = workers(AGENTS, dir).find((x) => x.name === 'hang');
  const h = o.acquire(id);
  await crew(run, [{ worker: slow, role: 'editor', text: 'A' }, { worker: hang, role: 'auditor', text: 'B' }], { more: { step: 'check', reads: true }, owner: h.gen, judge: () => ({ next: 'publish' }) });
  const step = load(id).steps.find((s) => s.step === 'check');
  assert.ok(step && !step.ok, `the crew should fail when a reviewer runs past its cap: ${JSON.stringify(step)}`);
  assert.match(step.why, /past its/, `the failure should name the timeout, not a sibling's "did not finish": ${step.why}`);
  const pids = fs.readdirSync(piddir).map((f) => Number(fs.readFileSync(path.join(piddir, f), 'utf8')));
  assert.ok(pids.length >= 3, `expected two reviewers and a grandchild to have recorded pids: ${pids.length}`);
  assert.ok(await until(() => pids.every((p) => !alivePid(p)), 6000), `the timeout left a process alive: ${pids.filter(alivePid).join(', ')}`);
});

test('a failed step leaves a card the driver skips, so it is not re-run', async () => {
  const { dir } = rig("console.error('boom');process.exit(1)", REVIEW);
  const { id } = startManaged(dir, 'a doomed page', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' });
  const r = await drive(id);
  assert.ok(r.failed, `expected a failed step: ${JSON.stringify(r)}`);
  const card = cards().find((c) => c.id === id);
  assert.equal(card.state, 'failed', 'a worker that exits non-zero is a genuine failure, not a stop');
  assert.ok(card.blocked, 'the background driver must leave a genuinely failed job alone');
});

const until = async (ok, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (ok()) return true; await new Promise((r) => setTimeout(r, 40)); } return false; };
const BLOCK = "setInterval(()=>{},1e9)"; // a worker that never finishes on its own
const TRAP143 = "process.on('SIGTERM',()=>process.exit(143));setInterval(()=>{},1e9)"; // traps SIGTERM, exits non-zero like a real agent CLI

test('a worker that traps SIGTERM and exits non-zero is still a retryable stop, not a dead failure', async () => {
  const { dir } = rig(TRAP143, REVIEW);
  const { id } = startManaged(dir, 'p', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' });
  const p = drive(id);
  assert.ok(await until(() => { try { return load(id).steps.some((s) => s.running && s.pid); } catch { return false; } }), 'no worker started');
  killJob(id); await p;
  assert.ok(await until(() => survivors().length === 0), 'the worker survived killJob');
  const last = load(id).steps.at(-1);
  assert.ok(last.stopped, `a trapped-SIGTERM exit (code 143) must be marked stopped: ${JSON.stringify({ ok: last.ok, why: last.why })}`);
  assert.ok(cards().find((c) => c.id === id).blocked, 'a stopped job is blocked until revived');
  reviveJob(id);
  assert.ok(!cards().find((c) => c.id === id).blocked, 'after Revive a trapped-SIGTERM stop must be drivable again');
});

test('a worker killed from outside (no stop marker) stays failed, never auto-retried', async () => {
  const { dir } = rig(BLOCK, REVIEW);
  const { id } = startManaged(dir, 'p', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' });
  const p = drive(id);
  assert.ok(await until(() => { try { return load(id).steps.some((s) => s.running && s.pid); } catch { return false; } }), 'no worker started');
  const n = load(id).steps.find((s) => s.running).n;
  const wpid = Number(fs.readFileSync(path.join(process.env.DISPATCHER_HOME, 'runs', id, `${n}.pid`), 'utf8'));
  process.kill(-wpid, 'SIGKILL'); // an external kill, bypassing stopWorkers, writes no stop marker
  await p;
  const last = load(id).steps.at(-1);
  assert.ok(!last.stopped, 'an external kill must not be mistaken for a deliberate stop');
  const card = cards().find((c) => c.id === id);
  assert.equal(card.state, 'failed', 'an externally-killed worker is a genuine failure');
  assert.ok(card.blocked, 'a genuine failure must not be auto-retried');
});

test('a stop marker with no result file comes back as a retryable stop after relaunch', () => {
  const { dir } = rig(WRITE, REVIEW);
  const { id } = startManaged(dir, 'p', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' });
  const runDir = path.join(process.env.DISPATCHER_HOME, 'runs', id);
  // Forge a step that started, was deliberately stopped (marker), then the app died before <n>.json.
  fs.writeFileSync(path.join(runDir, '1.start'), JSON.stringify({ worker: 'w', role: 'writer', began: new Date().toISOString(), pid: 999999, up: os.uptime(), own: os.uptime() }));
  fs.writeFileSync(path.join(runDir, '1.pid'), '999998');
  fs.writeFileSync(path.join(runDir, '1.stop'), '{}');
  const last = load(id).steps.at(-1);
  assert.equal(last.running, false, 'the dead worker must not read as running');
  assert.ok(last.stopped, 'a cut-off step with a stop marker must be retryable, not a dead failure');
});

test('the kill switch stops a running worker, and nothing survives it', async () => {
  const { dir } = rig(BLOCK, REVIEW);
  const { id } = startManaged(dir, 'a long page', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' });
  const p = drive(id);
  assert.ok(await until(() => { try { return load(id).steps.some((s) => s.running && s.pid); } catch { return false; } }), 'the worker never started');
  const hit = latch('test');
  assert.ok(hit.includes(id), 'latch did not signal the running job');
  await p;
  assert.ok(await until(() => survivors().length === 0), `a worker survived the kill switch: ${survivors()}`);
  const last = load(id).steps.at(-1);
  assert.ok(!last.running && !last.ok, `the killed step should be stopped and not ok, got ${JSON.stringify({ running: last.running, ok: last.ok, why: last.why })}`);
  assert.match(last.why, /SIGTERM|SIGKILL|stopped/, `unexpected stop reason: ${last.why}`);
  clearStop();
});

test('resuming after the kill switch lets the job drive again (not left dead as failed)', async () => {
  const { dir } = rig(BLOCK, REVIEW);
  const { id } = startManaged(dir, 'p', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' });
  const p1 = drive(id);
  assert.ok(await until(() => { try { return load(id).steps.some((s) => s.running && s.pid); } catch { return false; } }), 'no worker started');
  const n1 = load(id).steps.length;
  latch('test'); await p1;
  assert.ok(await until(() => survivors().length === 0), 'a worker survived the kill switch');
  let card = cards().find((c) => c.id === id);
  assert.equal(card.state, 'paused', `a killed step must be paused (retryable), not failed: was ${card.state}`);
  assert.ok(card.blocked, 'while latched the job must stay blocked');
  clearStop();
  card = cards().find((c) => c.id === id);
  assert.ok(!card.blocked, 'after Resume the job must be drivable again — this is the bug the driver had');
  const p2 = drive(id);
  assert.ok(await until(() => load(id).steps.length > n1 && load(id).steps.at(-1).running), 'Resume did not drive the job again');
  latch('cleanup'); await p2; await until(() => survivors().length === 0); clearStop();
});

test('reviving a stopped job lets it drive again', async () => {
  const { dir } = rig(BLOCK, REVIEW);
  const { id } = startManaged(dir, 'p', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' });
  const p1 = drive(id);
  assert.ok(await until(() => { try { return load(id).steps.some((s) => s.running && s.pid); } catch { return false; } }), 'no worker started');
  const n1 = load(id).steps.length;
  killJob(id); await p1;
  assert.ok(await until(() => survivors().length === 0), 'the worker survived killJob');
  assert.ok(cards().find((c) => c.id === id).blocked, 'a stopped job must be blocked until revived');
  reviveJob(id);
  assert.ok(!cards().find((c) => c.id === id).blocked, 'after Revive the job must be drivable again');
  const p2 = drive(id);
  assert.ok(await until(() => load(id).steps.length > n1 && load(id).steps.at(-1).running), 'Revive did not drive the job again');
  killJob(id); await p2; await until(() => survivors().length === 0);
});

test('the cap holds across jobs: a fourth stays queued, and the kill switch frees them all', async () => {
  const { dir } = rig(BLOCK, REVIEW);
  const ids = [1, 2, 3].map((i) => startManaged(dir, `job ${i}`, { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' }).id);
  const ps = ids.map((id) => drive(id, { cap: 3 }));
  assert.ok(await until(() => ids.every((id) => { try { return load(id).steps.some((s) => s.running && s.pid); } catch { return false; } })), 'not all three jobs started a worker');
  // A fourth, over the cap of 3, is admitted no slot: it stays queued with no worker spawned.
  const q = startManaged(dir, 'fourth', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' }).id;
  const r = await drive(q, { cap: 3 });
  assert.deepEqual(r, { queued: true }, `the fourth should be queued, got ${JSON.stringify(r)}`);
  assert.equal(load(q).steps.filter((s) => s.role !== 'person').length, 0, 'a queued job must spawn no worker');
  latch('test');
  await Promise.all(ps);
  assert.ok(await until(() => survivors().length === 0), 'a worker survived the kill switch');
  for (const id of ids) assert.ok(cards().find((c) => c.id === id).blocked, 'every job is blocked while the kill switch is on');
  clearStop();
  for (const id of ids) assert.ok(!cards().find((c) => c.id === id).blocked, 'resume frees every job to drive again');
});

test('stopping one job kills its worker and leaves others alone', async () => {
  const { dir } = rig(BLOCK, REVIEW);
  const { id } = startManaged(dir, 'one job', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' });
  const p = drive(id);
  assert.ok(await until(() => { try { return load(id).steps.some((s) => s.running && s.pid); } catch { return false; } }), 'the worker never started');
  assert.ok(killJob(id).includes(id), 'killJob did not signal the worker');
  await p;
  assert.ok(await until(() => survivors().length === 0), 'the worker survived killJob');
});

test('a managed job refuses a step that does not come from its owner (the legacy CLI path)', async () => {
  const { dir } = rig(WRITE, REVIEW);
  const { id } = startManaged(dir, 'guarded', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' });
  // follow() with no owner token stands in for `run --on` reaching a managed job.
  await assert.rejects(() => follow(id, { pick: pickerFor(load(id)), tell() {} }), /owner|run --on/);
  assert.equal(load(id).steps.filter((s) => s.role !== 'person').length, 0, 'the guarded job took a step it should have refused');
});

test('a managed job is never unlimited: it gets a finite default budget, overridable', () => {
  const { dir } = rig(WRITE, REVIEW);
  const a = startManaged(dir, 'default', { workflow: 'page', does: { writer: 'w', editor: 'w' } });
  const b = manageOf(a.id).budget;
  assert.ok(b.steps > 0 && b.minutes > 0, `a blank budget stayed unlimited: ${JSON.stringify(b)}`);
  const c = startManaged(dir, 'custom', { workflow: 'page', does: { writer: 'w', editor: 'w' }, budget: { steps: 3 } });
  assert.equal(manageOf(c.id).budget.steps, 3, 'an explicit step budget was lost');
  assert.ok(manageOf(c.id).budget.minutes > 0, 'the default minutes should remain when only steps are set');
});

test('a "never allow" guardrail no worker can enforce is refused at creation, not stuck from birth', () => {
  const { dir } = rig(WRITE, REVIEW);
  // 'delete' has no enforcement adapter, so a deny on it is impossible to honour.
  assert.throws(() => startManaged(dir, 'p', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x', guard: { deny: ['delete'] } }), /kept from: delete/);
  assert.equal(cards().length, 0, 'an impossible job must not be created');
});

test('"never allow: push" works today: a non-pushing worker is kept from push by pushless()', () => {
  const { dir } = rig(WRITE, REVIEW);
  // The rig worker has no push flag, so it runs under pushless() and enforce includes 'push'.
  const { id } = startManaged(dir, 'p', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x', guard: { deny: ['push'] } });
  assert.ok(id, 'a push deny on a non-pushing worker should be allowed (it is enforceable)');
  assert.equal(guardCheck(id, pickerFor(load(id))('writer')), null, 'the non-pushing worker is already kept from push, so it may run');
});

test('guardCheck still refuses a per-worker gap (the group case, for when adapters exist)', () => {
  const { dir } = rig(WRITE, REVIEW);
  // Build a job with no deny guardrail (so it is creatable), then exercise guardCheck directly with a
  // guard and a worker that cannot be kept from the denied class — the path a mixed group would hit.
  const { id } = startManaged(dir, 'p', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' });
  fs.writeFileSync(path.join(process.env.DISPATCHER_HOME, 'runs', id, 'manage.json'), JSON.stringify({ ...manageOf(id), guard: { deny: ['push'] } }));
  assert.equal(guardCheck(id, { name: 'B', can: ['push'] }), 'refused', 'a worker that cannot be kept from a denied class must be refused');
  assert.ok(requests(id).some((q) => q.kind === 'stuck'), 'the refusal must be surfaced as a stuck request');
  assert.equal(guardCheck(id, { name: 'A', enforce: ['push'], can: ['push'] }), null, 'a worker that can be kept from it proceeds');
});

test('an ask class raises one permission, and a grant lets the job go on', async () => {
  const { dir } = rig(WRITE, REVIEW);
  const { id } = startManaged(dir, 'p', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x', guard: { ask: ['spend'] } });
  const base = pickerFor(load(id))('writer');
  const pick = () => base;
  const r1 = await drive(id, { pick });
  assert.equal(r1.paused, 'waiting on you', `an ask class should pause for a yes: ${JSON.stringify(r1)}`);
  assert.equal(load(id).steps.filter((s) => s.role !== 'person').length, 0, 'no step before the person grants it');
  const req = requests(id).find((q) => q.kind === 'permission');
  assert.ok(req && (req.classes ?? []).includes('spend'), 'the permission did not name the class asked');
  resolve(id, req.reqId, 'grant', req.revision);
  const r2 = await drive(id, { pick });
  assert.ok(/Publish/.test(r2.stop ?? ''), `after the grant the job should run: ${JSON.stringify(r2)}`);
});

test('a job with 2+ distinct agents is a group card listing its members', async () => {
  const { dir } = rig(WRITE, REVIEW);
  const { id: solo } = startManaged(dir, 's', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' });
  const { id: grp } = startManaged(dir, 'g', { workflow: 'page', does: { writer: 'w', editor: 'w2' }, goal: 'x' });
  const by = Object.fromEntries(cards().map((c) => [c.id, c]));
  assert.equal(by[solo].group, false, 'one agent in two roles is not a group');
  assert.equal(by[grp].group, true, 'two distinct agents should be a group');
  assert.deepEqual(by[grp].agents.sort(), ['w', 'w2'], 'the group card should list both members');
  assert.equal(manageOf(grp).mode, 'group', 'the overlay should record the group mode');
  assert.equal(manageOf(solo).mode, 'workflow', 'a single-agent job stays a workflow');
});

test('denying a permission stops the job, so the driver does not re-drive it forever', async () => {
  const { dir } = rig(WRITE, REVIEW);
  const { id } = startManaged(dir, 'p', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x', guard: { ask: ['spend'] } });
  const base = pickerFor(load(id))('writer');
  const pick = () => base;
  await drive(id, { pick });
  const req = requests(id).find((q) => q.kind === 'permission');
  resolve(id, req.reqId, 'deny', req.revision);
  const r = await drive(id, { pick });
  assert.equal(r.paused, 'stopped', `a denied permission should stop the job: ${JSON.stringify(r)}`);
  assert.equal(control(id).stop, true, 'the job was not marked stopped, so the driver would spin on it');
  assert.ok(blockReason(id, load(id)) === 'stopped', 'blockReason should report the job stopped');
});

test('a present but unreadable overlay blocks the job instead of running it unbounded', async () => {
  const { dir } = rig(WRITE, REVIEW);
  const { id } = startManaged(dir, 'p', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' });
  fs.writeFileSync(path.join(process.env.DISPATCHER_HOME, 'runs', id, 'manage.json'), '{ this is not json');
  assert.equal(manageOf(id), null, 'the corrupt overlay should not parse');
  assert.ok(blockReason(id, load(id)), 'a job with an unreadable overlay must be blocked, not unbounded');
});

test('a grant is bound to its worker: one agent\'s yes does not license another', () => {
  const { dir } = rig(WRITE, REVIEW);
  const { id } = startManaged(dir, 'g', { workflow: 'page', does: { writer: 'w', editor: 'w2' }, goal: 'x', guard: { ask: ['spend'] } });
  const rA = raise(id, { kind: 'permission', worker: 'A', classes: ['spend'], text: 'x', options: ['grant', 'deny'] });
  resolve(id, rA.reqId, 'grant', rA.revision);
  assert.equal(guardCheck(id, { name: 'A', can: ['spend'] }), null, 'A was granted spend and should proceed');
  assert.equal(guardCheck(id, { name: 'B', can: ['spend'] }), 'waiting on you', "A's grant must not license B");
});

test('reviving a job supersedes an earlier denial, so it asks again instead of re-stopping', () => {
  const { dir } = rig(WRITE, REVIEW);
  const { id } = startManaged(dir, 'd', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x', guard: { ask: ['spend'] } });
  assert.equal(guardCheck(id, { name: 'w', can: ['spend'] }), 'waiting on you', 'first encounter should ask');
  const req = requests(id).find((q) => q.kind === 'permission');
  resolve(id, req.reqId, 'deny', req.revision);
  assert.equal(guardCheck(id, { name: 'w', can: ['spend'] }), 'stopped', 'a denial stops the job');
  reviveJob(id);
  assert.equal(guardCheck(id, { name: 'w', can: ['spend'] }), 'waiting on you', 'after revive the old denial is superseded and it asks again');
});

test('capacityOf reads account headroom, and exempts a tool with no metered account', () => {
  const now = Date.now();
  const w = { name: 'claude', agent: 'claude' };
  const row = (o) => ({ name: 'claude', agent: 'claude', can: true, state: 'in', limits: [], at: now, ...o });
  assert.equal(capacityOf(w, [row({ limits: [{ main: true, used: 40 }] })], now), 'ok', 'fresh headroom is ok');
  assert.equal(capacityOf(w, [row({ limits: [{ main: true, used: 99 }] })], now), 'full', 'a near-full account is full');
  assert.equal(capacityOf(w, [row({ state: 'out' })], now), 'full', 'an out account is full');
  assert.equal(capacityOf(w, [row({ limits: [] })], now), 'unknown', 'signed in with no reading is unknown');
  assert.equal(capacityOf(w, [row({ limits: [{ main: true, used: 40 }], at: now - 7 * 3600 * 1000 })], now), 'unknown', 'a stale reading is unknown');
  assert.equal(capacityOf({ name: 'tool' }, [{ name: 'tool', can: false, state: 'in', limits: [], at: now }], now), 'exempt', 'a non-metered tool is exempt');
});

test('a preset measures the one account it draws on (of), not every account of its agent', () => {
  const now = Date.now();
  const fast = { name: 'fast', of: 'work', agent: 'claude' }; // a preset pinned to the "work" account
  const rows = [
    { name: 'work', agent: 'claude', can: true, state: 'in', limits: [{ main: true, used: 99 }], at: now },
    { name: 'personal', agent: 'claude', can: true, state: 'in', limits: [{ main: true, used: 10 }], at: now },
  ];
  assert.equal(capacityOf(fast, rows, now), 'full', 'full on its own account (work), even though a sibling account has room');
});

test('claimHeadroom keeps a reserve so concurrent jobs cannot all drain one account', () => {
  rig(WRITE, REVIEW); // sets DISPATCHER_HOME
  const q = path.join(process.env.DISPATCHER_HOME, 'queue');
  fs.mkdirSync(q, { recursive: true });
  const live = { pid: process.pid, host: os.hostname(), up: os.uptime() }; // a slot whose holder is this live process (not gone)
  fs.writeFileSync(path.join(q, 'slot-0'), JSON.stringify({ id: 'a', account: 'acct', ...live })); // one other job already on 'acct'
  fs.writeFileSync(path.join(q, 'slot-1'), JSON.stringify({ id: 'b', ...live })); // this job's slot, no account yet
  assert.equal(claimHeadroom('b', 'acct', 85), false, '85% used + one other drawer must leave no room');
  assert.equal(claimHeadroom('b', 'acct', 40), true, '40% used + one other drawer still has room');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(q, 'slot-1'), 'utf8')).accounts, ['acct'], 'a successful claim records the account in the job slot');
});

test('a stub-worker (unmetered tool) job drives without a capacity opt-in', async () => {
  const { dir } = rig(WRITE, REVIEW);
  const { id } = startManaged(dir, 'p', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'x' });
  const r = await drive(id);
  assert.ok(/Publish/.test(r.stop ?? ''), `an exempt-capacity job should run to the gate: ${JSON.stringify(r)}`);
});

test('a missing worker becomes an attention card, not a silent retry loop', async () => {
  const { dir } = rig(WRITE, REVIEW);
  const { id } = startManaged(dir, 'a page', { workflow: 'page', does: { writer: 'nonesuch', editor: 'w' }, goal: 'x' });
  const r = await drive(id);
  assert.equal(r.paused, 'stuck', `a missing worker should pause the job: ${JSON.stringify(r)}`);
  assert.equal(requests(id).length, 1, 'no request was raised for the person to fix');
  assert.equal(blockReason(id, load(id)), 'waiting on you', 'the loop would keep driving a stuck job');
});

// Give the stub worker a metered agent, and hand-write a fresh usage reading, so capacity verdicts
// run through a real drive(). A fresh reading means the refresh seam skips it — no real agent spawns.
function meterWorker(home, used, name = 'w', now = Date.now()) {
  const wf = path.join(home, 'workers.json');
  const j = JSON.parse(fs.readFileSync(wf, 'utf8'));
  j.workers[0].agent = 'claude-code';
  fs.writeFileSync(wf, JSON.stringify(j));
  if (used === null) return; // no reading: an unmeasured ("unknown") account
  const at = path.join(home, 'limits', name);
  fs.mkdirSync(at, { recursive: true });
  const future = new Date(now + 2 * 3600e3).toISOString();
  fs.writeFileSync(path.join(at, `${new Date(now).toISOString().slice(0, 13)}.json`), JSON.stringify({ at: now, plan: 'Pro', limits: [{ title: 'Now, 5 hours', used, resets: future, main: true }] }));
}

test('a used-up agent account holds a managed job; one with headroom drives', async () => {
  const full = rig(WRITE, REVIEW); meterWorker(full.home, 97);
  const idF = startManaged(full.dir, 'ship', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'g' }).id;
  await drive(idF);
  assert.equal(load(idF).steps.filter((s) => s.role !== 'person').length, 0, 'a used-up account takes no step');
  assert.ok(cards().find((c) => c.id === idF).blocked, 'the held job is blocked');
  assert.match(blockReason(idF, load(idF)) ?? '', /used up/);

  const ok = rig(WRITE, REVIEW); meterWorker(ok.home, 40);
  const idO = startManaged(ok.dir, 'ship', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'g' }).id;
  await drive(idO);
  assert.ok(load(idO).steps.filter((s) => s.role !== 'person').length >= 1, 'an account with headroom drives a step');
});

test('an agent whose usage cannot be measured asks the person, unless the job opted in', async () => {
  const { home, dir } = rig(WRITE, REVIEW); meterWorker(home, null); // metered agent, no reading → unknown
  const id = startManaged(dir, 'ship', { workflow: 'page', does: { writer: 'w', editor: 'w' }, goal: 'g' }).id;
  const worker = { name: 'w', agent: 'claude-code' };
  assert.equal(capacityOf(worker), 'unknown');
  const barred = capacityBlock(id, worker);
  assert.ok(barred, 'without opt-in it is barred');
  assert.ok(requests(id).some((r) => r.kind === 'permission'), 'and it raised a permission request');
  adopt(id, { capacityOptIn: true });
  assert.equal(capacityBlock(id, worker), null, 'with opt-in it runs');
});
