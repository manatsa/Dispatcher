import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

test('the core stays dependency-free', () => {
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  assert.deepEqual(Object.keys(deps), [], `core must have no dependencies, found: ${Object.keys(deps).join(', ')}`);
});

test('the desktop app never ships inside the core package', () => {
  // The whitelist is files to publish; desktop/ must not be among them, so npm pack leaves it out.
  assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0, 'package.json needs a files whitelist');
  assert.ok(!pkg.files.some((f) => f === 'desktop' || f.startsWith('desktop/')), 'desktop/ must not be in files');
});

test('nothing in src/ imports from the desktop app', () => {
  const srcDir = path.join(root, 'src');
  for (const name of fs.readdirSync(srcDir).filter((f) => f.endsWith('.mjs'))) {
    const text = fs.readFileSync(path.join(srcDir, name), 'utf8');
    assert.ok(!/from\s+['"][^'"]*desktop\//.test(text) && !/import\(['"][^'"]*desktop\//.test(text), `src/${name} must not import from desktop/`);
  }
});
