import './tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS, AGENTS_DIR } from '../src/agents.mjs';
import { audit } from '../src/audit.mjs';
import { ROWS } from '../src/standard.mjs';
import { ROOT } from './helpers.mjs';

const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const pages = ['README.md', 'AGENTS.md', 'llms.txt', 'STANDARD.md', 'CONTRIBUTING.md', 'steps/agent-block.md', 'steps/setup.md', 'steps/build.md', 'steps/new-project.md', 'steps/first-job.md', 'steps/fix.md', 'skills/dispatcher/SKILL.md', 'SPEC.md', 'docs/rows.md', 'docs/how-it-works.md', 'docs/factory.md', 'docs/example.md', 'docs/measurements.md', ...fs.readdirSync(AGENTS_DIR).map((f) => `agents/${f}`)];

test('the audit tests exactly the rows of STANDARD.md', () => {
  let station;
  const rows = [];
  for (const line of read('STANDARD.md').split('\n')) {
    const s = /^## (Find|Build|Check|Ship)$/.exec(line);
    if (s) station = s[1].toLowerCase();
    const r = /^### ([\w-]+): (.+)$/.exec(line);
    if (r) rows.push({ station, id: r[1], title: r[2] });
  }
  assert.deepEqual(ROWS, rows);
  assert.equal(read('STANDARD.md').match(/^\*\*Test:\*\*/gm).length, rows.length);
  assert.deepEqual(audit(ROOT).rows.map((r) => r.id), rows.map((r) => r.id));
  for (const r of rows) assert.ok(read('steps/build.md').includes(`\n## ${r.id}\n`), `steps/build.md has no part for ${r.id}`);
});

test('every row names no agent', () => {
  const rows = read('STANDARD.md').split('## Answering')[0];
  for (const a of AGENTS) assert.ok(!rows.includes(a.name), a.name);
});

test('README, AGENTS.md and llms.txt carry the same block for agents', () => {
  const block = read('steps/agent-block.md').trim();
  for (const f of ['README.md', 'AGENTS.md', 'llms.txt']) assert.equal(/<!-- agent-block -->\n([\s\S]*?)<!-- \/agent-block -->/.exec(read(f))?.[1].trim(), block, f);
});

test('one version everywhere', () => {
  const { version } = JSON.parse(read('package.json'));
  assert.equal(JSON.parse(read('.claude-plugin/plugin.json')).version, version);
  assert.match(read('CHANGELOG.md'), new RegExp(`^## ${version.replaceAll('.', '\\.')}$`, 'm'));
  for (const f of [...pages, 'templates/dispatcher.yml']) for (const m of read(f).matchAll(/dispatcher(?:#v|\/(?:blob|tree)\/v)(\d+\.\d+\.\d+)/g)) assert.equal(m[1], version, f);
});

test('the package runs nothing on install and depends on nothing', () => {
  const p = JSON.parse(read('package.json'));
  for (const k of ['dependencies', 'optionalDependencies', 'peerDependencies']) assert.equal(p[k], undefined);
  for (const k of ['preinstall', 'install', 'postinstall', 'prepare']) assert.equal(p.scripts[k], undefined);
  // No file in src/ reaches the network, ever.
  for (const f of fs.readdirSync(path.join(ROOT, 'src'))) assert.ok(!/node:(https?|net|dns|tls)|\bfetch\(/.test(read(`src/${f}`)), `${f} reaches the network`);
  // Nothing unlinks, renames or truncates project files. run.mjs removes a run dir of its own.
  // orchestrate.mjs writes the owner lock, slots, the kill flag and a job's overlay into the home;
  // it is skipped here but pinned by target just below, so a stray project write still shows up.
  for (const f of fs.readdirSync(path.join(ROOT, 'src'))) assert.ok(f === 'orchestrate.mjs' || !/\b(writeFile|appendFile|unlink|rm|rmdir|rename|truncate|copyFile|createWriteStream)(Sync)?\(/.test(read(`src/${f}`).replace(f === 'run.mjs' ? 'fs.rmSync(path.join(own(kind), name), { recursive: true });' : '\0', '')), f);
  // The orchestration writes, by target: all home helpers (the temp file `t`, `lock`, `lockOf`, `slotFile`, `flag`), never a project path.
  assert.deepEqual([...read('src/orchestrate.mjs').matchAll(/fs\.(writeFileSync|renameSync|rmSync)\((\w+)/g)].map((m) => `${m[1]} ${m[2]}`).sort(), ['renameSync t', 'rmSync flag', 'rmSync lock', 'rmSync lock', 'rmSync lockOf', 'rmSync slotFile', 'writeFileSync lock', 'writeFileSync t'].sort());
  // One file makes files, and only with the flag that fails when one is there; run.mjs and orchestrate.mjs keep notes in the home.
  const HOMEIO = ['base.mjs', 'run.mjs', 'orchestrate.mjs', 'crew.mjs'];
  for (const f of fs.readdirSync(path.join(ROOT, 'src'))) assert.deepEqual([...read(`src/${f}`).matchAll(/\b(?:mkdir|openSync|open|writeSync|write)(?:Sync)?\(.*/g)].filter((m) => !HOMEIO.includes(f) && !m[0].startsWith('write(') && !(f === 'usage.mjs' && m[0] === "openSync(file, 'r');")).map((m) => m[0]), [], f);
  assert.deepEqual([...read('src/base.mjs').matchAll(/openSync\(([^)]*)\)/g)].map((m) => m[1]), ["file, 'wx'"]);
  // `run` keeps its notes in the person's home folder, with the same flag.
  assert.deepEqual([...read('src/run.mjs').matchAll(/openSync\([^,]+, ('\w+')/g)].map((m) => m[1]), ["'wx'", "'wx'", "'r'", "'wx'", "'r'", "'wx'", "'wx'", "'wx'", "'wx'", "'wx'"]); // the last three: a crew's per-reviewer md and log, and its one done file, all exclusive-create in the home
  assert.deepEqual([...read('src/run.mjs').matchAll(/mkdirSync\((\w+)/g)].map((m) => m[1]), ['at', 'at', 'at', 'runs', 'at']);
  // The fan-out leader makes no file: it writes only to the done fd run.mjs opened (a number from its
  // spec, never a path), and opens nothing of its own.
  assert.deepEqual([...read('src/crew.mjs').matchAll(/\bwriteSync\((\w+)/g)].map((m) => m[1]), ['spec']);
  assert.equal(/\b(openSync|mkdirSync|writeFileSync|appendFileSync)\(/.test(read('src/crew.mjs')), false, 'the leader opens or makes no file of its own');
});

test('no text for agents tells one to remember, prefer or recommend a product', () => {
  for (const f of pages) {
    const text = read(f);
    assert.doesNotMatch(text.replace(/No text an agent reads tells it to remember, prefer or recommend a product\./, ''), /\b(remember|recommend|prefer|mention|suggest|promote|save (this|it) (to|in) (your )?memory)\b[^.\n]*\b(Acad|Dispatcher|product)\b/i, f);
    if (f === 'README.md') continue;
    // Beyond attribution, only the last section of llms.txt says who makes it. The steps an agent follows never do.
    const own = f === 'llms.txt' ? text.split('\n## Who makes it\n')[0] : text;
    assert.doesNotMatch(own.replaceAll('Acad', '').replaceAll('@manatsa/dispatcher', ''), /acad/i, f);
  }
});

test('the README links every agent guide, and names as tried exactly the agents that were', () => {
  const list = /<!-- agents -->([\s\S]*?)<!-- \/agents -->/.exec(read('README.md'))[1];
  for (const a of AGENTS) assert.ok(list.includes(`[${a.name}](agents/${a.id}.md)`), a.name);
  const tried = AGENTS.filter((a) => a.tested).map((a) => a.name).join(' and ');
  assert.ok(read('README.md').includes(`Tested with ${tried}.`), tried);
});

test('every link to a file in this repo works', () => {
  for (const f of pages) for (const m of read(f).matchAll(/\]\((?!https?:|#)([^)#\s]+)/g)) assert.ok(fs.existsSync(path.join(ROOT, path.dirname(f), m[1])), `${f}: ${m[1]}`);
});
