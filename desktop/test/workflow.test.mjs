import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { git, readInside } from '../../src/read.mjs';
import { HOMES, KINDS, isFactory, readFactory } from '../../src/factory.mjs';
import { flowsOf } from '../../src/flow.mjs';
import { DEFAULT } from '../../src/standard.mjs';
import { audit } from '../../src/audit.mjs';
import { plan, planWorkflow, put } from '../../src/base.mjs';
import { addWorkflow, homeOf, listWorkflows, saveWorkflow, templateList } from '../src/main/workflow.mjs';

const eng = { readInside, git, HOMES, KINDS, isFactory, readFactory, flowsOf, DEFAULT, planWorkflow, put };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wf-'));
const write = (dir, f, t) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), t); };

// A real factory (standard roles and extensions), but with its workflows removed — the state a
// "guided" setup leaves, where the roles reach the extensions but no workflow a job can run exists.
function noWorkflow() {
  const d = tmp();
  git(d, ['init', '-b', 'main']);
  write(d, 'app.js', 'console.log(1)\n');
  git(d, ['add', '-A']); git(d, ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-m', 'first']);
  const r = audit(d);
  put(d, plan(d, { ...r.facts, departments: (r.departments ?? []).map((x) => x.facts.factory) }, 'npx dispatcher', null));
  for (const f of fs.readdirSync(path.join(d, 'factory/workflows'))) fs.rmSync(path.join(d, 'factory/workflows', f));
  return d;
}

test('homeOf finds the on-disk factory home, else the default', () => {
  const d = noWorkflow();
  assert.equal(homeOf(d, eng), 'factory');
  assert.equal(homeOf(tmp(), eng), 'factory');
});

test('adding a standard workflow renders {{run}}, makes a job runnable, and never replaces a file', () => {
  const d = noWorkflow();
  assert.equal(flowsOf(d).length, 0, 'nothing to run yet'); // a valid factory, but no workflow
  const r = addWorkflow(d, 'factory', 'feature', 'npx the-run', eng);
  assert.ok(r.runs, 'feature can run after adding it');
  assert.ok(r.done.includes('factory/workflows/feature.md'));
  const text = fs.readFileSync(path.join(d, 'factory/workflows/feature.md'), 'utf8');
  assert.doesNotMatch(text, /\{\{/, 'templates are rendered, no placeholder left');
  assert.match(text, /npx the-run/, 'the run command is filled in');
  assert.deepEqual(flowsOf(d).map((w) => w.id), ['feature']);
  // Adding it again writes nothing: create-only keeps the files that are there.
  const again = addWorkflow(d, 'factory', 'feature', 'npx the-run', eng);
  assert.equal(again.done.length, 0);
});

test('listWorkflows shows pages on disk, runnable or not', () => {
  const d = noWorkflow();
  write(d, 'factory/workflows/draft.md', '---\nname: Draft\n---\n## Think\n- By: lead\n'); // no worked step
  const list = listWorkflows(d, 'factory', eng);
  assert.deepEqual(list.map((w) => w.file), ['draft.md']);
  assert.match(list[0].text, /## Think/);
});

test('saving a workflow writes it and reports whether a job can run it', () => {
  const d = noWorkflow();
  const text = '---\nname: Quick\ndoes: a\nstarts: b\ndone: c\n---\n## Build\n- By: builder\n## Read\n- By: reviewer\n';
  const r = saveWorkflow(d, 'factory', 'quick.md', text, null, eng);
  assert.ok(r.runs, 'a step by an editing role makes it runnable');
  assert.equal(fs.readFileSync(path.join(d, 'factory/workflows/quick.md'), 'utf8'), `${text}`);
  // Editing it in place is allowed (the one write-over), and reports when it is no longer runnable.
  const personOnly = '---\nname: Quick\ndoes: a\nstarts: b\ndone: c\n---\n## Decide\n- By: lead\n';
  const r2 = saveWorkflow(d, 'factory', 'quick.md', personOnly, text, eng);
  assert.equal(r2.runs, false);
  assert.match(fs.readFileSync(path.join(d, 'factory/workflows/quick.md'), 'utf8'), /## Decide/);
});

test('a save is refused for a bad name, a stale edit, and faulty text — leaving the file untouched', () => {
  const d = noWorkflow();
  const good = '---\nname: Quick\ndoes: a\nstarts: b\ndone: c\n---\n## Build\n- By: builder\n';
  saveWorkflow(d, 'factory', 'quick.md', good, null, eng);
  const onDisk = () => fs.readFileSync(path.join(d, 'factory/workflows/quick.md'), 'utf8');
  assert.throws(() => saveWorkflow(d, 'factory', '../escape.md', good, null, eng), /file name/);
  assert.throws(() => saveWorkflow(d, 'factory', 'Quick.md', good, null, eng), /file name/);
  assert.throws(() => saveWorkflow(d, 'factory', 'quick.md', good, 'a different text it was opened with', eng), /changed on disk/);
  assert.equal(onDisk(), `${good}`, 'a refused save leaves the file as it was');
});

test('a save refuses a symbolic link', () => {
  const d = noWorkflow();
  fs.mkdirSync(path.join(d, 'factory/workflows'), { recursive: true });
  fs.writeFileSync(path.join(d, 'elsewhere.md'), 'x');
  try { fs.symlinkSync(path.join(d, 'elsewhere.md'), path.join(d, 'factory/workflows/link.md')); } catch { return; } // skip where symlinks aren't allowed
  assert.throws(() => saveWorkflow(d, 'factory', 'link.md', '---\nname: L\n---\n## Build\n- By: builder\n', null, eng), /symbolic link/);
  assert.equal(fs.readFileSync(path.join(d, 'elsewhere.md'), 'utf8'), 'x', 'the link target is untouched');
});

test('templateList offers the standard workflows', () => {
  const t = templateList(eng);
  assert.ok(t.find((x) => x.id === 'feature'));
  assert.ok(t.every((x) => x.name));
});
