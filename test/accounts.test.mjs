import './tmp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readingsOf } from '../src/accounts.mjs';
import { keepNew, own } from '../src/run.mjs';

function home() { const h = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-')); process.env.DISPATCHER_HOME = h; return h; }

test('two readings in the same hour both persist, and the live reading is the newest (not stale)', () => {
  home();
  const dir = path.join(own('limits'), 'work');
  const now = Date.now();
  // First reading: 40% used. Then a forced re-ask ~10 min later (same hour): 99% used. Both are kept as
  // their own append-only files (full-timestamp names), so the newer one wins — the old hourly write
  // dropped the second and left capacity reading a stale 40%.
  keepNew(dir, `${new Date(now - 600_000).toISOString()}.json`, JSON.stringify({ at: now - 600_000, plan: null, limits: [{ main: true, used: 40 }] }));
  keepNew(dir, `${new Date(now).toISOString()}.json`, JSON.stringify({ at: now, plan: null, limits: [{ main: true, used: 99 }] }));
  const readings = readingsOf('work', now);
  assert.equal(readings.length, 2, 'both readings are kept, not deduped away');
  assert.equal(readings.at(-1).limits[0].used, 99, 'the newest reading wins, so the gate sees the account is full');
});
