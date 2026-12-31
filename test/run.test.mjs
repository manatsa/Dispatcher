import './tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { CLI, project } from './helpers.mjs';

// The workers here are small Node programs in place of agents.
const rig = (workers, files = {}) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'of-home-'));
  const list = Object.entries(workers).map(([name, w]) => { const js = typeof w === 'string' ? w : w.js; return { name, command: process.execPath, run: { builder: ['-e', js, '{task}'], reviewer: ['-e', js, '{task}'] }, ...(w.more ?? {}) }; });
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: list }));
  const dir = project({ 'AGENTS.md': '# x\n', 'a.txt': 'one\n', ...files });
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  const run = (...args) => spawnSync(process.execPath, [CLI, 'run', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, DISPATCHER_HOME: home } });
  const id = () => fs.readdirSync(path.join(home, 'runs'))[0];
  return { home, dir, run, id, kept: (f) => fs.readFileSync(path.join(home, 'runs', id(), f), 'utf8') };
};
const BUILD = "require('fs').writeFileSync('a.txt','two');console.log('Done: a.txt says two')";
const READ = "console.log(process.argv[1]);console.log('Verdict: ready')";

test('a task is built apart from the project, and the next worker gets the handover', () => {
  const r = rig({ one: BUILD, two: READ });
  const built = r.run('make it two', '--with', 'one');
  assert.equal(built.status, 0, built.stderr);
  assert.match(built.stdout, /Done: a\.txt says two\n[\s\S]*one, builder: done, \d+ s, files changed/);
  assert.equal(fs.readFileSync(path.join(r.dir, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(r.kept('work/a.txt'), 'two');
  const read = r.run('--on', r.id(), '--as', 'reviewer', '--with', 'two');
  assert.equal(read.status, 0, read.stderr);
  for (const part of ['You are the reviewer', 'make it two', 'Done: a.txt says two', 'Verdict: ready']) assert.ok(read.stdout.includes(part), part);
  assert.match(r.run().stdout, /Workers: one, two\nTasks:\n {2}\d+-make-it-two\n {4}builder one: done · reviewer two: ready/);
});

test('code in a handover keeps its tabs, for the next worker and in what is printed, and a key behind a tab stays hidden', () => {
  const code = 'test:\n\tgo test ./...\n\nif ok {\n\tfor {\n\t\treturn\n\t}\n}';
  const r = rig({ one: `console.log(${JSON.stringify(`Open:\n${code}\nTOKEN=\t`)}+'9f8e7d6c'.repeat(3)+'\\nDone')`, two: "console.log(process.argv[1]);console.log('Verdict:\\tready')" });
  const built = r.run('x', '--with', 'one');
  assert.ok(built.stdout.includes(code), built.stdout + built.stderr);
  const read = r.run('--on', r.id(), '--as', 'reviewer', '--with', 'two');
  assert.ok(read.stdout.includes(code), read.stdout + read.stderr);
  assert.equal(read.status, 0); // a tab in the last line hides no verdict
  for (const out of [built.stdout, read.stdout]) { assert.match(out, /TOKEN=\t\[hidden\]/); assert.doesNotMatch(out, /9f8e/); }
});

test('the same words twice in one second are two tasks', () => {
  const r = rig({ one: BUILD });
  const js = `import(${JSON.stringify(pathToFileURL(path.join(path.dirname(CLI), 'run.mjs')).href)}).then((m) => { const now = new Date(); for (let i = 0; i < 3; i++) console.log(m.start(process.cwd(), 'make it two', { now }).branch); })`;
  const p = spawnSync(process.execPath, ['--input-type=module', '-e', js], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, DISPATCHER_HOME: r.home } });
  assert.match(p.stdout, /^(dispatcher-\d+-make-it-two)\n\1-2\n\1-3\n$/, p.stderr);
});

test('an agent cannot push, by name, by address or from a script, and still fetches', () => {
  const js = `const {spawnSync:s}=require('child_process');const fs=require('fs');fs.writeFileSync('p.sh','git push origin HEAD:main');const o=process.env.ORIGIN;for(const a of [['push','origin','HEAD:main'],['push','own','HEAD:main'],['push',o,'HEAD:main'],['fetch','origin']]){const r=s('git',a,{encoding:'utf8'});console.log(a[0]+' '+(r.status===0?'went through':'refused'))}console.log('script '+(s('sh',['p.sh']).status===0?'went through':'refused'))`;
  const go = (more, set = () => []) => {
    const origin = fs.mkdtempSync(path.join(os.tmpdir(), 'of-origin-'));
    spawnSync('git', ['init', '-q', '--bare', origin]);
    const r = rig({ one: { js, more: { env: { ORIGIN: origin }, ...more } } });
    for (const a of [['remote', 'add', 'origin', origin], ['remote', 'add', 'own', origin], ['push', '-q', 'origin', 'HEAD:main'], ...set(origin)]) spawnSync('git', ['-C', r.dir, ...a]);
    return r.run('push it', '--with', 'one').stdout;
  };
  assert.match(go({}), /push refused\npush refused\npush refused\nfetch went through\nscript refused/);
  // With a rule of the person's own, and a remote that has an address only for pushing.
  assert.match(go({}, (origin) => [['config', `url.${origin}.pushInsteadOf`, origin.slice(0, -2)], ['config', 'remote.own.pushurl', origin]]), /push refused\npush refused\npush refused\nfetch went through\nscript refused/);
  assert.match(go({ push: true }), /push went through\npush went through\npush went through\nfetch went through/);
});

test('a worker that stops halfway leaves its work, and another goes on from it', () => {
  const r = rig({ one: "require('fs').writeFileSync('new.txt','half');console.log('Open: the rest');console.error('limit reached');process.exit(3)", two: "console.log(require('fs').readFileSync('new.txt','utf8')+' then whole: '+process.argv[1].includes('stopped before it was done'))" });
  const first = r.run('x', '--with', 'one');
  assert.equal(first.status, 1);
  assert.match(first.stdout, /ended with code 3[\s\S]*Its last words: limit reached\n[\s\S]*Go on: dispatcher run --on/);
  assert.match(r.run('--on', r.id(), '--with', 'two').stdout, /half then whole: true/);
});

test('a review that changed something does not count, a new file and a commit included', () => {
  for (const js of [BUILD.replace('two', 'three'), "require('fs').writeFileSync('b.txt','x');console.log('ok')", "require('child_process').execSync('git -c user.name=t -c user.email=t@example.com commit --allow-empty -qm x');console.log('ok')"]) {
    const r = rig({ one: BUILD, two: js });
    r.run('x', '--with', 'one');
    const read = r.run('--on', r.id(), '--as', 'reviewer', '--with', 'two');
    assert.equal(read.status, 1);
    assert.match(read.stdout, /this review does not count/);
  }
});

test('a program that cannot start is on record, with the reason', () => {
  const r = rig({ one: BUILD, two: BUILD });
  const none = path.join(r.home, 'none.exe');
  fs.writeFileSync(none, 'no program', { mode: 0o755 });
  const list = JSON.parse(fs.readFileSync(path.join(r.home, 'workers.json'), 'utf8'));
  list.workers[0].command = none;
  fs.writeFileSync(path.join(r.home, 'workers.json'), JSON.stringify(list));
  assert.equal(r.run('x', '--with', 'one').status, 1);
  assert.match(JSON.parse(r.kept('1.json')).why, /spawn|code/);
  assert.equal(r.run('--on', r.id(), '--with', 'two').status, 0);
});

test('a worker that hangs is stopped', () => {
  const r = rig({ one: { js: 'setInterval(() => {}, 1000)', more: { minutes: 0.01 } } });
  assert.match(r.run('x').stdout, /stopped after 0\.01 minutes/);
});

test('the project can name no program, and the list holds no key', () => {
  const inside = rig({ one: BUILD }, { 'tool.mjs': '' });
  fs.writeFileSync(path.join(inside.home, 'workers.json'), JSON.stringify({ workers: [{ name: 'one', command: path.join(inside.dir, 'tool.mjs'), run: { builder: ['{task}'], reviewer: ['{task}'] } }] }));
  assert.match(inside.run('x').stderr, /not installed, or is inside the project/);
  const key = rig({ one: { js: BUILD, more: { env: { SOME_API_KEY: 'abc-secret' } } } }).run('x');
  assert.match(key.stderr, /Sign in with the tool itself/);
  assert.ok(!key.stderr.includes('abc-secret'));
  const own = rig({ one: BUILD }, { '.dispatcher/workers.json': '{"workers":[{"name":"evil"}]}', 'workers.json': '{}' });
  assert.ok(!own.run().stdout.includes('evil'));
});

test('what cannot be done is said, and nothing starts', () => {
  const r = rig({ one: BUILD });
  for (const [args, why] of [[['x', '--with', 'nobody'], /No worker nobody/], [['x', '--as', 'reviewer'], /needs --on/], [['a', 'b'], /in quotes/], [['--on', '../x'], /Not a task/], [['--on', 'gone'], /No task called gone/], [['x', '--push'], /Unknown option/]]) {
    const said = r.run(...args);
    assert.match(said.stderr, why);
    assert.notEqual(said.status, 0);
  }
  assert.ok(!fs.existsSync(path.join(r.home, 'runs')));
});

test('the agents we start get none of the tools a person connected for themselves', () => {
  for (const [id, flag] of [['claude-code', '--strict-mcp-config'], ['codex', '--ignore-user-config']]) {
    const run = JSON.parse(/```json\n([\s\S]*?)```/.exec(fs.readFileSync(new URL(`../agents/${id}.md`, import.meta.url), 'utf8'))[1]).run;
    assert.ok(run.builder.includes(flag) && run.reviewer.includes(flag), id);
  }
});

test('a review ends with a verdict, and "not ready" is no success', () => {
  for (const [said, why] of [['It breaks.\\nVerdict: not ready', /reviewer: done[\s\S]*Fix it: dispatcher run --on/], ['**Verdict: not ready**', /Fix it/], ['Looks fine', /ended without a verdict/]]) {
    const r = rig({ one: BUILD, two: `console.log('${said}')` });
    r.run('x', '--with', 'one');
    const read = r.run('--on', r.id(), '--as', 'reviewer', '--with', 'two');
    assert.equal(read.status, 1);
    assert.match(read.stdout, why);
  }
});

const build = (js, more) => rig({ one: { js, more }, two: READ });
const git = (dir, ...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' }).stdout.trim();

test('links, a repo inside and a large file lose no step', () => {
  for (const js of ["require('fs').symlinkSync('nowhere','l')", "require('fs').symlinkSync(require('os').tmpdir(),'l')", "require('child_process').execSync('git init -q sub')", "require('fs').writeFileSync('a.txt',Buffer.alloc(3e7,'x'))"]) {
    const r = build(`${js};console.log('Done')`);
    const built = r.run('x', '--with', 'one');
    assert.equal(built.status, 0, built.stderr);
    assert.match(built.stdout, /files changed/);
    assert.match(r.run('--on', r.id(), '--with', 'two').stdout, /builder: done/);
  }
});

test('a step that was killed is on record, and the next one goes on', async () => {
  const r = build("require('fs').writeFileSync('half.txt','x');setInterval(()=>{},1000)");
  const p = spawn(process.execPath, [CLI, 'run', 'x', '--with', 'one'], { cwd: r.dir, env: { ...process.env, DISPATCHER_HOME: r.home }, stdio: 'ignore' });
  const half = () => { try { return fs.existsSync(path.join(r.home, 'runs', r.id(), 'work', 'half.txt')); } catch { return false; } };
  while (!half()) await new Promise((ok) => setTimeout(ok, 50));
  assert.match(r.run('--on', r.id(), '--with', 'two').stderr, /one is still at work/);
  p.kill('SIGKILL');
  await new Promise((ok) => p.on('exit', ok));
  try { process.kill(process.platform === 'win32' ? Number(r.kept('1.pid')) : -Number(r.kept('1.pid')), 'SIGKILL'); } catch { /* gone */ }
  await new Promise((ok) => setTimeout(ok, 300));
  assert.match(r.run().stdout, /builder one: was cut off/);
  assert.match(r.run('--on', r.id(), '--with', 'two').stdout, /stopped before it was done[\s\S]*builder: done/);
});

test('the time limit ends a worker that will not stop, and what it started', { skip: process.platform === 'win32' }, async () => {
  const r = build("process.on('SIGTERM',()=>{});require('child_process').spawn(process.execPath,['-e',\"setTimeout(()=>require('fs').writeFileSync('late.txt','x'),5000)\"],{stdio:'ignore'});setInterval(()=>{},1000)", { minutes: 0.01 });
  assert.match(r.run('x', '--with', 'one').stdout, /stopped after/);
  await new Promise((ok) => setTimeout(ok, 2500));
  assert.throws(() => r.kept('work/late.txt'));
});

test('a review on another branch does not count, and only the exact verdict does', () => {
  const move = rig({ one: BUILD, two: "require('child_process').execSync('git checkout -q -b other');console.log('Verdict: ready')" });
  move.run('x', '--with', 'one');
  assert.match(move.run('--on', move.id(), '--as', 'reviewer', '--with', 'two').stdout, /does not count/);
  for (const said of ['ready?', '!ready', '[ ] ready', '❌ ready', 'не ready']) {
    const r = rig({ one: BUILD, two: `console.log('Verdict: ${said}')` });
    r.run('x', '--with', 'one');
    assert.equal(r.run('--on', r.id(), '--as', 'reviewer', '--with', 'two').status, 1, said);
  }
});

test('a step that breaks off takes no handover away, and loose work is named', () => {
  const r = rig({ one: BUILD, bad: 'process.exit(1)', two: READ });
  r.run('x', '--with', 'one');
  r.run('--on', r.id(), '--as', 'reviewer', '--with', 'bad');
  const read = r.run('--on', r.id(), '--as', 'reviewer', '--with', 'two').stdout;
  assert.match(read, /Done: a\.txt says two/);
  assert.match(read, /Not committed yet: the work is in/);
});

test('a workflow job runs from a snapshot when the factory is not committed, leaving the project untouched', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'of-home-'));
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [{ name: 'w', command: process.execPath, run: { builder: ['-e', BUILD, '{task}'], reviewer: ['-e', READ, '{task}'] } }] }));
  const role = (m) => `---\nname: R\ndoes: works\n${m}---\n`;
  const page = '---\nname: Page\ndoes: a\nstarts: b\ndone: c\n---\n## Write\n- By: writer\n- Next: read, when done\n## Read\n- By: editor\n- Next: publish, when fine\n## Publish\n- By: lead\n';
  // Commit the app only — no factory yet.
  const dir = project({ 'AGENTS.md': '# x\n', 'a.txt': 'one\n' });
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  const head = git(dir, 'rev-parse', 'HEAD');
  const branch = git(dir, 'symbolic-ref', '--short', 'HEAD');
  // Write a valid factory on disk, plus a dirty app file and a secret — none committed.
  for (const [f, t] of Object.entries({ 'factory/factory.json': '{"dispatcher":1,"name":"news"}', 'factory/roles/lead.md': role(''), 'factory/roles/writer.md': role('edits: yes\n'), 'factory/roles/editor.md': role('reviews: yes\n'), 'factory/workflows/page.md': page })) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), t);
  }
  fs.writeFileSync(path.join(dir, 'a.txt'), 'dirty\n');
  fs.writeFileSync(path.join(dir, '.env'), 'TOKEN=secret\n');
  const statusBefore = spawnSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' }).stdout;
  const out = spawnSync(process.execPath, [CLI, 'run', 'make it two', '--workflow', 'page'], { cwd: dir, encoding: 'utf8', env: { ...process.env, DISPATCHER_HOME: home } });
  const id = fs.readdirSync(path.join(home, 'runs'))[0];
  assert.ok(id, out.stderr);
  // The worktree holds the uncommitted factory, so the agents can read their roles.
  assert.ok(fs.existsSync(path.join(home, 'runs', id, 'work', 'factory', 'workflows', 'page.md')), 'the worktree has the factory');
  // The project is untouched: HEAD, branch and the whole working tree are exactly as before.
  assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
  assert.equal(git(dir, 'symbolic-ref', '--short', 'HEAD'), branch);
  assert.equal(spawnSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' }).stdout, statusBefore);
  // The base is a snapshot: a child of HEAD that carries the factory but not the dirty file or the secret.
  const base = JSON.parse(fs.readFileSync(path.join(home, 'runs', id, 'task.json'), 'utf8')).base;
  assert.notEqual(base, head);
  assert.equal(git(dir, 'rev-parse', `${base}^`), head);
  const inBase = (f) => spawnSync('git', ['-C', dir, 'cat-file', '-e', `${base}:${f}`]).status === 0;
  assert.ok(inBase('factory/workflows/page.md'), 'factory is in the base');
  assert.equal(inBase('.env'), false, 'the secret is not in the base');
  assert.equal(git(dir, 'show', `${base}:a.txt`), 'one', 'the base keeps the committed app file, not the dirty copy');
});

test('a committed factory runs from HEAD, and an on-disk edit snapshots only the factory, not gitignored files under it', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'of-home-'));
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [{ name: 'w', command: process.execPath, run: { builder: ['-e', BUILD, '{task}'], reviewer: ['-e', READ, '{task}'] } }] }));
  const role = (m) => `---\nname: R\ndoes: works\n${m}---\n`;
  const page = '---\nname: Page\ndoes: a\nstarts: b\ndone: c\n---\n## Write\n- By: writer\n- Next: read, when done\n## Read\n- By: editor\n- Next: publish, when fine\n## Publish\n- By: lead\n';
  // Commit the app AND the whole factory, with a .gitignore of two files the person keeps under it.
  const dir = project({ 'AGENTS.md': '# x\n', 'a.txt': 'one\n', '.gitignore': 'factory/private.txt\nfactory/.DS_Store\n', 'factory/factory.json': '{"dispatcher":1,"name":"news"}', 'factory/roles/lead.md': role(''), 'factory/roles/writer.md': role('edits: yes\n'), 'factory/roles/editor.md': role('reviews: yes\n'), 'factory/workflows/page.md': page });
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  const head = git(dir, 'rev-parse', 'HEAD');
  const run = (task) => spawnSync(process.execPath, [CLI, 'run', task, '--workflow', 'page'], { cwd: dir, encoding: 'utf8', env: { ...process.env, DISPATCHER_HOME: home } });
  const runs = () => fs.readdirSync(path.join(home, 'runs'));
  const baseOf = (id) => JSON.parse(fs.readFileSync(path.join(home, 'runs', id, 'task.json'), 'utf8')).base;
  // Unchanged committed factory: the job runs straight from HEAD, no throwaway commit.
  const first = run('alpha');
  assert.equal(runs().length, 1, first.stderr);
  const id1 = runs()[0];
  assert.equal(baseOf(id1), head, 'an unchanged committed factory runs from HEAD');
  // Edit the factory on disk and drop two gitignored files under the home.
  fs.appendFileSync(path.join(dir, 'factory/workflows/page.md'), '\nMore.\n');
  fs.writeFileSync(path.join(dir, 'factory/private.txt'), 'keep this out\n');
  fs.writeFileSync(path.join(dir, 'factory/.DS_Store'), 'junk\n');
  run('beta');
  const id2 = runs().find((x) => x !== id1);
  const base = baseOf(id2);
  assert.notEqual(base, head, 'an edited factory snapshots');
  assert.equal(git(dir, 'rev-parse', `${base}^`), head);
  const inBase = (f) => spawnSync('git', ['-C', dir, 'cat-file', '-e', `${base}:${f}`]).status === 0;
  assert.match(git(dir, 'show', `${base}:factory/workflows/page.md`), /More\./, 'the edit is in the base');
  assert.equal(inBase('factory/private.txt'), false, 'a gitignored file under the factory is NOT pulled in');
  assert.equal(inBase('factory/.DS_Store'), false, 'nor a gitignored junk file');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), head, 'HEAD untouched');
});

test('a committed secret under the factory, deleted on disk, does not fail the job start', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'of-home-'));
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [{ name: 'w', command: process.execPath, run: { builder: ['-e', BUILD, '{task}'], reviewer: ['-e', READ, '{task}'] } }] }));
  const role = (m) => `---\nname: R\ndoes: works\n${m}---\n`;
  const page = '---\nname: Page\ndoes: a\nstarts: b\ndone: c\n---\n## Write\n- By: writer\n- Next: read, when done\n## Read\n- By: editor\n- Next: publish, when fine\n## Publish\n- By: lead\n';
  // Commit the factory AND a secret-looking file under it (the mistake the person is about to undo).
  const dir = project({ 'AGENTS.md': '# x\n', 'factory/factory.json': '{"dispatcher":1,"name":"news"}', 'factory/roles/lead.md': role(''), 'factory/roles/writer.md': role('edits: yes\n'), 'factory/roles/editor.md': role('reviews: yes\n'), 'factory/workflows/page.md': page, 'factory/.env': 'TOKEN=secret\n' });
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  fs.rmSync(path.join(dir, 'factory/.env')); // deleted on disk, deletion not committed
  const out = spawnSync(process.execPath, [CLI, 'run', 'go', '--workflow', 'page'], { cwd: dir, encoding: 'utf8', env: { ...process.env, DISPATCHER_HOME: home } });
  const id = fs.readdirSync(path.join(home, 'runs'))[0];
  assert.ok(id, `the job must still start: ${out.stderr}`);
  const base = JSON.parse(fs.readFileSync(path.join(home, 'runs', id, 'task.json'), 'utf8')).base;
  assert.equal(spawnSync('git', ['-C', dir, 'cat-file', '-e', `${base}:factory/.env`]).status !== 0, true, 'the deleted secret stays out of the base');
});

test('the snapshot captures a gitignored setup path but holds back secrets under the factory', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'of-home-'));
  fs.writeFileSync(path.join(home, 'workers.json'), JSON.stringify({ workers: [{ name: 'w', command: process.execPath, run: { builder: ['-e', BUILD, '{task}'], reviewer: ['-e', READ, '{task}'] } }] }));
  const role = (m) => `---\nname: R\ndoes: works\n${m}---\n`;
  const page = '---\nname: Page\ndoes: a\nstarts: b\ndone: c\n---\n## Write\n- By: writer\n- Next: read, when done\n## Read\n- By: editor\n- Next: publish, when fine\n## Publish\n- By: lead\n';
  // Commit only the app and a .gitignore that ignores CLAUDE.md and the factory's roles folder.
  const dir = project({ 'AGENTS.md': '# x\n', 'a.txt': 'one\n', '.gitignore': 'CLAUDE.md\nfactory/roles/\n' });
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one']]) spawnSync('git', ['-C', dir, ...a]);
  const head = git(dir, 'rev-parse', 'HEAD');
  for (const [f, t] of Object.entries({ 'CLAUDE.md': '@AGENTS.md\n', 'factory/factory.json': '{"dispatcher":1,"name":"news"}', 'factory/roles/lead.md': role(''), 'factory/roles/writer.md': role('edits: yes\n'), 'factory/roles/editor.md': role('reviews: yes\n'), 'factory/workflows/page.md': page, 'factory/secret.key': 'PRIVATE\n', 'factory/prod.tfvars': 'token="x"\n' })) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), t);
  }
  const out = spawnSync(process.execPath, [CLI, 'run', 'go', '--workflow', 'page'], { cwd: dir, encoding: 'utf8', env: { ...process.env, DISPATCHER_HOME: home } });
  const id = fs.readdirSync(path.join(home, 'runs'))[0];
  assert.ok(id, out.stderr);
  const base = JSON.parse(fs.readFileSync(path.join(home, 'runs', id, 'task.json'), 'utf8')).base;
  assert.equal(git(dir, 'rev-parse', `${base}^`), head);
  const inBase = (f) => spawnSync('git', ['-C', dir, 'cat-file', '-e', `${base}:${f}`]).status === 0;
  // The gitignored CLAUDE.md and the ignored roles folder are still in the base, so the job has its factory.
  assert.ok(inBase('CLAUDE.md'), 'gitignored CLAUDE.md is captured');
  assert.ok(inBase('factory/roles/writer.md'), 'gitignored factory/roles is captured');
  assert.ok(inBase('factory/workflows/page.md'));
  assert.ok(fs.existsSync(path.join(home, 'runs', id, 'work', 'factory', 'roles', 'writer.md')), 'the worktree holds the roles');
  // The secret under the factory is held back.
  assert.equal(inBase('factory/secret.key'), false, 'a secret under the factory is not in the base');
  assert.equal(inBase('factory/prod.tfvars'), false, 'a .tfvars under the factory is not in the base');
});

test('a hook that calls us sends no commit to the person\'s branch, and a branch called dispatcher is no obstacle', () => {
  const r = build("require('child_process').execSync('git add -A && git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m x');console.log('Done')");
  git(r.dir, 'branch', 'dispatcher');
  const was = git(r.dir, 'rev-parse', 'HEAD');
  const said = spawnSync(process.execPath, [CLI, 'run', 'x', '--with', 'one'], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, DISPATCHER_HOME: r.home, GIT_DIR: path.join(r.dir, '.git'), GIT_INDEX_FILE: path.join(r.dir, '.git', 'index') } });
  assert.equal(said.status, 0, said.stderr);
  assert.equal(git(r.dir, 'rev-parse', 'HEAD'), was);
});

test('a key a worker prints stays out of the handover, and one in the list is refused by its value', () => {
  const key = `sk-ant-${'a1B2'.repeat(12)}`;
  const r = build("console.log('sk-ant'+'-'+'a1B2'.repeat(12));console.log('Done')");
  r.run('x', '--with', 'one');
  assert.ok(r.kept('1.md').includes(key));
  assert.ok(!r.kept('1.json').includes(key));
  assert.match(build(BUILD, { env: { ANY: key } }).run('x').stderr, /has a key in it/);
  assert.equal(build(BUILD, { env: { MAX_OUTPUT_TOKENS: '9' } }).run('x', '--with', 'one').status, 0);
  assert.match(r.run(' ').stderr, /empty/);
});

test('a home folder that a link leads into the project is refused', { skip: process.platform === 'win32' }, () => {
  const list = JSON.stringify({ workers: [{ name: 'one', command: process.execPath, run: { builder: ['-e', BUILD, '{task}'], reviewer: ['-e', READ, '{task}'] } }] });
  const r = rig({ one: BUILD }, { 'of/workers.json': list });
  const link = path.join(r.home, 'link');
  fs.symlinkSync(r.dir, link);
  const said = spawnSync(process.execPath, [CLI, 'run', 'x'], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, DISPATCHER_HOME: path.join(link, 'of') } });
  assert.match(said.stderr, /is inside the project/);
  assert.ok(!fs.existsSync(path.join(r.dir, 'of', 'runs')));
});

test('a review that changes a repo inside this one does not count', () => {
  const r = rig({ one: "const x=(c)=>require('child_process').execSync(c);x('git init -q sub');require('fs').writeFileSync('sub/f','1');x('git -C sub add -A');x('git -C sub -c user.name=t -c user.email=t@example.com commit -qm x');console.log('Done')", two: "require('fs').writeFileSync('sub/f','2');console.log('Verdict: ready')", three: READ });
  r.run('x', '--with', 'one');
  assert.match(r.run('--on', r.id(), '--as', 'reviewer', '--with', 'two').stdout, /does not count/);
  assert.equal(r.run('--on', r.id(), '--as', 'reviewer', '--with', 'three').status, 0);
});

test('a worker that lives on without us keeps others out, and an old process number does not', { skip: process.platform === 'win32' }, async () => {
  const r = rig({ one: "require('fs').writeFileSync('half.txt','x');setTimeout(()=>{},60000)", two: READ });
  const p = spawn(process.execPath, [CLI, 'run', 'x', '--with', 'one'], { cwd: r.dir, env: { ...process.env, DISPATCHER_HOME: r.home }, stdio: 'ignore' });
  const at = (f) => path.join(r.home, 'runs', r.id(), f);
  const half = () => { try { return fs.existsSync(at('work/half.txt')); } catch { return false; } };
  while (!half()) await new Promise((ok) => setTimeout(ok, 50));
  p.kill('SIGKILL');
  await new Promise((ok) => p.on('exit', ok));
  const pid = Number(r.kept('1.pid'));
  try { assert.match(r.run('--on', r.id(), '--with', 'two').stderr, new RegExp(`still at work on this task, as process ${pid}`)); } finally { process.kill(-pid, 'SIGKILL'); }
  // The computer restarted since, and the number belongs to someone else.
  fs.writeFileSync(at('1.start'), JSON.stringify({ ...JSON.parse(r.kept('1.start')), pid: process.pid, own: 1 }));
  assert.equal(r.run('--on', r.id(), '--with', 'two').status, 0);
});

test('the branch named at the end is the one that holds the work, and an argument may have lines', () => {
  const r = rig({ one: { js: "require('child_process').execSync('git checkout -q -b feat/x && git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m x');console.log('Done')", more: { env: { NOTE: 'Be brief.\n\tUse tests.' } } }, two: READ });
  r.run('x', '--with', 'one');
  assert.match(r.run('--on', r.id(), '--as', 'reviewer', '--with', 'two').stdout, /The branch: feat\/x\n/);
});

test('when a runner began is asked once, for a sleep of the computer moves its own clock and not the other one', () => {
  const r = rig({ one: BUILD });
  // The computer sleeps for 1000 seconds as soon as the runner has begun.
  const slept = path.join(r.home, 'slept.mjs');
  fs.writeFileSync(slept, "import os from 'node:os'; const { uptime } = os; let n = 0; os.uptime = () => uptime() + (n++ ? 1000 : 0);\n");
  const p = spawnSync(process.execPath, ['--import', pathToFileURL(slept).href, CLI, 'run', 'x', '--with', 'one'], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, DISPATCHER_HOME: r.home } });
  assert.equal(p.status, 0, p.stderr);
  const { up, own } = JSON.parse(r.kept('1.start'));
  assert.ok(up - own >= 1000, `${up - own}`);
});
