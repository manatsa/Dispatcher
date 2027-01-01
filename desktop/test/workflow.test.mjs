import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { git, place, readInside } from '../../src/read.mjs';
import { HOMES, KINDS, isFactory, readFactory } from '../../src/factory.mjs';
import { flowsOf } from '../../src/flow.mjs';
import { DEFAULT } from '../../src/standard.mjs';
import { audit } from '../../src/audit.mjs';
import { plan, planWorkflow, put } from '../../src/base.mjs';
import { addWorkflow, homeOf, listWorkflows, saveWorkflow, templateList } from '../src/main/workflow.mjs';

const eng = { readInside, git, place, HOMES, KINDS, isFactory, readFactory, flowsOf, DEFAULT, planWorkflow, put };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wf-'));
const write = (dir, f, t) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), t); };
const role = (more) => `---\nname: R\ndoes: works\n${more}---\n`;

// A sound custom factory: one editing + one reviewing role of its own, a runnable workflow, and NO
// design/check/hosting extensions — the shape where a careless add could break the whole factory.
function customFactory() {
  const d = tmp();
  write(d, 'factory/factory.json', '{"dispatcher":1,"name":"c"}');
  write(d, 'factory/roles/maker.md', role('edits: yes\n'));
  write(d, 'factory/roles/checker.md', role('reviews: yes\n'));
  write(d, 'factory/workflows/own.md', '---\nname: Own\ndoes: a\nstarts: b\ndone: c\n---\n## Make\n- By: maker\n## Check\n- By: checker\n');
  return d;
}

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

test('listWorkflows never follows a symlink out of the project (no external bytes to the renderer)', () => {
  const d = noWorkflow();
  write(d, 'factory/workflows/real.md', '---\nname: Real\n---\n## Think\n- By: lead\n');
  const secret = path.join(os.tmpdir(), `wf-secret-${Date.now()}.txt`);
  fs.writeFileSync(secret, 'API_KEY=sk-DEADBEEF01234567\n');
  fs.symlinkSync(secret, path.join(d, 'factory/workflows/leak.md')); // a .md symlink pointing outside the project
  const list = listWorkflows(d, 'factory', eng);
  assert.deepEqual(list.map((w) => w.file), ['real.md'], 'the external symlink is not listed');
  assert.ok(!JSON.stringify(list).includes('sk-DEADBEEF'), 'no external file contents leak into the result');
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
  assert.throws(() => saveWorkflow(d, 'factory', 'quick.md', '---\nname: Quick\n---\nno frontmatter does/starts/done', good, eng), /fault/);
  assert.equal(onDisk(), `${good}`, 'a refused save leaves the file as it was');
});

test('adding a workflow to a custom factory missing its extensions never breaks the factory', () => {
  const d = customFactory();
  assert.deepEqual(flowsOf(d).map((w) => w.id), ['own'], 'sound to begin with');
  // "bug" uses only some of the standard roles' reachable extensions; adding the roles must bring the
  // rest, or the added role pages would be faulty and the pre-existing "own" workflow would stop too.
  const r = addWorkflow(d, 'factory', 'bug', 'npx x', eng);
  assert.ok(r.done.some((f) => /workflows\/bug\.md$/.test(f)));
  const ids = flowsOf(d).map((w) => w.id).sort();
  assert.ok(ids.includes('own') && ids.includes('bug'), `factory stayed sound: ${ids}`);
});

test('a save cannot escape through a symlinked parent directory', () => {
  const d = customFactory();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-out-'));
  fs.writeFileSync(path.join(outside, 'victim.md'), 'keep me');
  fs.rmSync(path.join(d, 'factory/workflows'), { recursive: true });
  try { fs.symlinkSync(outside, path.join(d, 'factory/workflows')); } catch { return; } // skip where symlinks aren't allowed
  assert.throws(() => saveWorkflow(d, 'factory', 'victim.md', '---\nname: V\ndoes: a\nstarts: b\ndone: c\n---\n## Make\n- By: maker\n', null, eng), /out of the project/);
  assert.equal(fs.readFileSync(path.join(outside, 'victim.md'), 'utf8'), 'keep me', 'the outside file is untouched');
});

test('a long line round-trips through load and save without loss', () => {
  const d = customFactory();
  const longLine = 'x'.repeat(2500);
  const text = `---\nname: Big\ndoes: a\nstarts: b\ndone: c\n---\n## Make\n- By: maker\n\n${longLine}\n`;
  fs.writeFileSync(path.join(d, 'factory/workflows/big.md'), text);
  assert.ok(listWorkflows(d, 'factory', eng).find((w) => w.file === 'big.md').text.includes('x'.repeat(2500)), 'the editor sees the whole line');
  const loaded = listWorkflows(d, 'factory', eng).find((w) => w.file === 'big.md').text;
  const r = saveWorkflow(d, 'factory', 'big.md', loaded.replace('## Make', '## Build'), loaded, eng);
  assert.ok(fs.readFileSync(path.join(d, 'factory/workflows/big.md'), 'utf8').includes('x'.repeat(2500)), 'the long line survives the save');
  // The returned text matches disk, so a second save with it as prev is not a false "changed on disk".
  assert.doesNotThrow(() => saveWorkflow(d, 'factory', 'big.md', r.text, r.text, eng));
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
