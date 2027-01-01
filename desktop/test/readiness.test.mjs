import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { git } from '../../src/read.mjs';
import { flowsOf } from '../../src/flow.mjs';
import { audit } from '../../src/audit.mjs';
import { plan, put } from '../../src/base.mjs';
import { classify, commitPlan, commit, initRepo, repoOf, isSecret, jobFolder } from '../src/main/readiness.mjs';

const deps = { git, flowsOf };
const tmp = (p = 'rdy-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
const write = (dir, f, t = 'x') => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), t); };
function initCommit(dir) { git(dir, ['init', '-b', 'main']); write(dir, 'app.js', 'console.log(1)\n'); git(dir, ['add', '-A']); git(dir, ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-m', 'first']); }
function setupFactory(dir) { const r = audit(dir); const facts = { ...r.facts, departments: (r.departments ?? []).map((d) => d.facts.factory) }; put(dir, plan(dir, facts, 'npx dispatcher', null)); }

test('a non-git folder classifies as not git', () => {
  const d = tmp();
  const s = classify(d, deps);
  assert.equal(s.git, false);
  assert.equal(s.head, false);
  assert.equal(repoOf(d, git), null);
});

test('a git repo with no commit and no factory has head false and factory none', () => {
  const d = tmp();
  git(d, ['init', '-b', 'main']);
  const s = classify(d, deps);
  assert.equal(s.git, true);
  assert.equal(s.head, false);
  assert.equal(s.factory, 'none');
});

test('a committed repo with no factory classifies factory: none', () => {
  const d = tmp();
  initCommit(d);
  const s = classify(d, deps);
  assert.equal(s.factory, 'none');
  assert.equal(s.dirty, false);
});

test('after setup is written and committed, the repo is ready with workflows', () => {
  const d = tmp();
  initCommit(d);
  setupFactory(d);
  commit(d, deps, 'set up Dispatcher');
  const s = classify(d, deps);
  assert.equal(s.factory, 'ready');
  assert.ok(s.workflows.length > 0, 'at least one begin-able workflow');
  assert.equal(s.dirty, false);
});

test('a written-but-uncommitted factory classifies ready (no commit forced)', () => {
  const d = tmp();
  initCommit(d);
  setupFactory(d);
  const s = classify(d, deps);
  assert.equal(s.factory, 'ready');
  assert.equal(s.head, true);
  assert.ok(s.workflows.length > 0);
  assert.equal(s.dirty, true); // the setup files are there, uncommitted
});

test('an unborn repo with a factory on disk is ready but head false (needs a first commit)', () => {
  const d = tmp();
  git(d, ['init', '-b', 'main']);
  write(d, 'app.js', 'console.log(1)\n');
  setupFactory(d);
  const s = classify(d, deps);
  assert.equal(s.head, false);
  assert.equal(s.factory, 'ready');
  assert.ok(s.workflows.length > 0);
});

test('uncommitted app changes on a ready repo show dirty', () => {
  const d = tmp();
  initCommit(d);
  setupFactory(d);
  commit(d, deps, 'setup');
  write(d, 'app.js', 'console.log(2)\n');
  assert.equal(classify(d, deps).dirty, true);
});

test('commitPlan keeps secrets and dep files out of the commit', () => {
  const d = tmp();
  initCommit(d);
  write(d, '.env', 'TOKEN=abc\n');
  write(d, 'id_rsa', 'KEY\n');
  write(d, 'src/main.js', 'ok\n');
  const p = commitPlan(d, deps);
  assert.ok(p.include.includes('src/main.js'));
  assert.ok(p.excluded.includes('.env'));
  assert.ok(p.excluded.includes('id_rsa'));
  assert.ok(!p.include.includes('.env'));
});

test('commit writes the non-secret paths and leaves secrets untracked', () => {
  const d = tmp();
  initCommit(d);
  write(d, '.env', 'TOKEN=abc\n');
  write(d, 'feature.js', 'ok\n');
  const r = commit(d, deps, 'add feature');
  assert.ok(r.committed.includes('feature.js'));
  assert.ok(r.excluded.includes('.env'));
  assert.equal(git(d, ['ls-files', '--', '.env']).stdout.trim(), '', '.env is not tracked');
  assert.ok(git(d, ['ls-files', '--', 'feature.js']).stdout.trim() !== '');
});

test('commit refuses while a merge is in progress', () => {
  const d = tmp();
  initCommit(d);
  write(d, 'x.js', 'ok\n');
  const gd = git(d, ['rev-parse', '--absolute-git-dir']).stdout.trim();
  fs.writeFileSync(path.join(gd, 'MERGE_HEAD'), git(d, ['rev-parse', 'HEAD']).stdout.trim() + '\n');
  assert.throws(() => commit(d, deps, 'nope'), /merge, rebase or unresolved conflict/);
});

test('initRepo turns a plain folder into a repo on main', () => {
  const d = tmp();
  initRepo(d, deps);
  const r = repoOf(d, git);
  assert.ok(r && r.root);
  assert.equal(git(d, ['symbolic-ref', '--short', 'HEAD']).stdout.trim(), 'main');
});

test('a pre-staged secret is NOT committed, even though git add stages it', () => {
  const d = tmp();
  initCommit(d);
  write(d, '.env', 'TOKEN=abc\n');
  git(d, ['add', '.env']); // the user (or an editor) already staged it
  write(d, 'feature.js', 'ok\n');
  const r = commit(d, deps, 'setup');
  assert.ok(r.excluded.includes('.env'));
  assert.equal(git(d, ['ls-tree', '-r', '--name-only', 'HEAD']).stdout.split('\n').includes('.env'), false, '.env is not in the commit');
  assert.equal(git(d, ['ls-files', '--', '.env']).stdout.trim(), '', '.env stays untracked');
});

test('commit refuses during a conflicted state with no MERGE_HEAD (unmerged index)', () => {
  const d = tmp();
  initCommit(d);
  // forge an unmerged index entry (stage 1/2/3) as a conflicted stash-pop would leave
  const blob = git(d, ['hash-object', '-w', '--stdin'], { input: 'conflict\n' }).stdout.trim();
  git(d, ['update-index', '--index-info'], { input: `100644 ${blob} 1\tapp.js\n100644 ${blob} 2\tapp.js\n100644 ${blob} 3\tapp.js\n` });
  assert.throws(() => commit(d, deps, 'nope'), /merge, rebase or unresolved conflict/);
});

test('a staged rename or deletion does not wedge the commit', () => {
  const d = tmp();
  initCommit(d); // has app.js
  git(d, ['mv', 'app.js', 'renamed.js']); // staged rename
  write(d, 'new.js', 'ok\n');
  const r = commit(d, deps, 'rename + add');
  const tracked = git(d, ['ls-files']).stdout.trim().split('\n');
  assert.ok(tracked.includes('renamed.js'));
  assert.ok(tracked.includes('new.js'));
  assert.ok(!tracked.includes('app.js'), 'the old name is gone');
});

test('a subfolder pick only ever commits its own sub-tree, not a sibling', () => {
  const d = tmp();
  initCommit(d);
  write(d, 'pick/mine.js', 'ok\n');
  write(d, 'sibling/wip.js', 'ok\n');
  const sub = path.join(d, 'pick');
  const p = commitPlan(sub, deps);
  assert.ok(p.include.includes('pick/mine.js'));
  assert.ok(!p.include.some((x) => x.startsWith('sibling/')), 'no sibling file is swept in');
});

test('a pre-staged sibling outside the pick is not swept into a subfolder commit, and stays staged', () => {
  const d = tmp();
  initCommit(d);
  write(d, 'pick/mine.js', 'ok\n');
  write(d, 'sibling/wip.js', 'ok\n');
  git(d, ['add', 'sibling/wip.js']); // a person (or editor) already staged unrelated work
  const r = commit(path.join(d, 'pick'), deps, 'set up pick');
  const inCommit = git(d, ['ls-tree', '-r', '--name-only', 'HEAD']).stdout.trim().split('\n');
  assert.ok(inCommit.includes('pick/mine.js'), 'the picked sub-tree is committed');
  assert.ok(!inCommit.includes('sibling/wip.js'), 'the pre-staged sibling is NOT in the commit');
  assert.ok(!r.committed.includes('sibling/wip.js'), 'and it is not reported as committed');
  const stillStaged = git(d, ['diff', '--cached', '--name-only']).stdout.trim().split('\n');
  assert.ok(stillStaged.includes('sibling/wip.js'), 'the sibling stays staged — unrelated work is preserved');
});

test('a subfolder commit works on an unborn branch and still scopes to the pick', () => {
  const d = tmp();
  git(d, ['init', '-b', 'main']); // no commit yet
  write(d, 'pick/mine.js', 'ok\n');
  write(d, 'sibling/wip.js', 'ok\n');
  git(d, ['add', 'sibling/wip.js']);
  const r = commit(path.join(d, 'pick'), deps, 'first');
  const inCommit = git(d, ['ls-tree', '-r', '--name-only', 'HEAD']).stdout.trim().split('\n');
  assert.deepEqual(inCommit, ['pick/mine.js'], 'only the pick is in the first commit');
  assert.ok(r.committed.includes('pick/mine.js'));
});

test('isSecret matches credentials and keys but not src/secrets or .env.example', () => {
  for (const s of ['.env', 'prod.env', '.envrc', 'id_rsa', 'deploy_key', 'app.pem', '.aws/credentials', 'gcp-credentials.json', 'terraform.tfvars', 'firebase-adminsdk-x.json'])
    assert.ok(isSecret(s), `${s} should be a secret`);
  for (const ok of ['src/secretary.js', 'src/secrets/index.ts', '.env.example', 'key.pub', 'README.md'])
    assert.ok(!isSecret(ok), `${ok} should not be a secret`);
});

test('jobFolder resolves an id to its project folder, and names the gaps', () => {
  const dir = tmp('job-'); fs.mkdirSync(dir, { recursive: true });
  const load = (id) => { // stand-in for the engine's run.load: validates the id, carries project
    if (!/^[\w.-]+$/.test(id)) throw new Error(`Not a task: ${id}`);
    if (id === 'gone') throw new Error('No task called gone.');
    return { project: id === 'moved' ? path.join(dir, 'does-not-exist') : dir };
  };
  assert.equal(jobFolder('261231111317', { load }), dir);                       // valid
  assert.throws(() => jobFolder('gone', { load }), /No task called gone/);       // unknown id
  assert.throws(() => jobFolder('../etc', { load }), /Not a task/);              // path-like id
  assert.throws(() => jobFolder('moved', { load }), /folder for this job is missing/); // folder deleted
});
