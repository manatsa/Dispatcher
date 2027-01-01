import './tmp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readingsOf } from '../src/accounts.mjs';
import { keepLatest, keepNew, own } from '../src/run.mjs';

function home() { const h = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-')); process.env.DISPATCHER_HOME = h; return h; }
const hourFile = `${new Date().toISOString().slice(0, 13)}.json`;

test('a second reading in the same hour replaces the first, so the live reading is the newest (not stale)', () => {
  home();
  const dir = path.join(own('limits'), 'work');
  const now = Date.now();
  // First reading this hour: 40% used. Then a forced re-ask after spending quota: 99% used, same hour.
  keepLatest(dir, hourFile, JSON.stringify({ at: now - 600_000, plan: null, limits: [{ main: true, used: 40 }] }));
  keepLatest(dir, hourFile, JSON.stringify({ at: now, plan: null, limits: [{ main: true, used: 99 }] }));
  const last = readingsOf('work', now).at(-1);
  assert.equal(last.limits[0].used, 99, 'the hour file holds the newest reading, so capacity sees the account is full');
});

test('keepLatest overwrites where keepNew refuses (the old create-only write dropped a same-hour refresh)', () => {
  home();
  const dir = path.join(own('limits'), 'work');
  keepNew(dir, hourFile, 'first');
  assert.throws(() => keepNew(dir, hourFile, 'second'), /EEXIST|exist/i, 'keepNew is create-only (this is why a same-hour refresh was dropped)');
  keepLatest(dir, hourFile, 'third');
  assert.equal(fs.readFileSync(path.join(dir, hourFile), 'utf8'), 'third', 'keepLatest replaces the file');
});
