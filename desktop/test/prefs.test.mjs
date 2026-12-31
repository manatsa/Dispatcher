import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { readPrefs, setPref } from '../src/main/prefs.mjs';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prefs-')), 'desktop-prefs.json');

test('defaults are green + list + rail on when no file exists', () => {
  assert.deepEqual(readPrefs(tmp()), { theme: 'green', view: 'list', rail: true });
});

test('a corrupt file reads as defaults, never throws', () => {
  const f = tmp();
  fs.writeFileSync(f, '{not json');
  assert.deepEqual(readPrefs(f), { theme: 'green', view: 'list', rail: true });
});

test('setPref writes a valid value and readPrefs returns it; other key is kept', () => {
  const f = tmp();
  setPref('theme', 'dark', f);
  setPref('view', 'grid', f);
  setPref('rail', false, f);
  assert.deepEqual(readPrefs(f), { theme: 'dark', view: 'grid', rail: false });
});

test('setPref rejects an unknown key or bad value, and writes nothing', () => {
  const f = tmp();
  assert.throws(() => setPref('folder', '/etc', f), /unknown preference/);
  assert.throws(() => setPref('theme', 'neon', f), /unknown theme/);
  assert.throws(() => setPref('view', 'spiral', f), /unknown view/);
  assert.throws(() => setPref('rail', 'yes', f), /rail must be a boolean/);
  assert.equal(fs.existsSync(f), false);
});

test('an unknown stored value falls back to the default for that key', () => {
  const f = tmp();
  fs.writeFileSync(f, JSON.stringify({ theme: 'neon', view: 'grid', rail: 'nope' }));
  assert.deepEqual(readPrefs(f), { theme: 'green', view: 'grid', rail: true });
});
