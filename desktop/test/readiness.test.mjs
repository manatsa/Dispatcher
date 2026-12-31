import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { git } from '../../src/read.mjs';
import { flowsOf } from '../../src/flow.mjs';
import { audit } from '../../src/audit.mjs';
import { plan, put } from '../../src/base.mjs';
import { classify, commitPlan, commit, initRepo, repoOf } from '../src/main/readiness.mjs';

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

test('a git repo with no commit has head false and factory null', () => {
  const d = tmp();
  git(d, ['init', '-b', 'main']);
  const s = classify(d, deps);
  assert.equal(s.git, true);
  assert.equal(s.head, false);
  assert.equal(s.factory, null);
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

test('a written-but-uncommitted factory classifies factory: uncommitted', () => {
  const d = tmp();
  initCommit(d);
  setupFactory(d);
  const s = classify(d, deps);
  assert.equal(s.factory, 'uncommitted');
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
  assert.throws(() => commit(d, deps, 'nope'), /merge or rebase is in progress/);
});

test('initRepo turns a plain folder into a repo on main', () => {
  const d = tmp();
  initRepo(d, deps);
  const r = repoOf(d, git);
  assert.ok(r && r.root);
  assert.equal(git(d, ['symbolic-ref', '--short', 'HEAD']).stdout.trim(), 'main');
});
