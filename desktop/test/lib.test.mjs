import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { asFolder, sanitizer } from '../src/main/lib.mjs';

test('asFolder rejects junk and resolves a real directory', () => {
  assert.throws(() => asFolder(''), /non-empty/);
  assert.throws(() => asFolder(42), /string/);
  assert.throws(() => asFolder('/no/such/place/xyzzy'), /not a folder/);
  const f = fs.mkdtempSync(path.join(os.tmpdir(), 'af-'));
  assert.equal(asFolder(f), fs.realpathSync.native(f).replace(/\/$/, '') === f ? f : path.resolve(f));
  const file = path.join(f, 'x.txt');
  fs.writeFileSync(file, 'hi');
  assert.throws(() => asFolder(file), /not a folder/);
  fs.rmSync(f, { recursive: true, force: true });
});

test('sanitizer hides a secret split across two chunks', () => {
  const clean = (s) => s.replaceAll('SECRETKEY', '***');
  const san = sanitizer(clean, 4);
  let out = '';
  out += san.push('aaaaSECR'); // key starts here
  out += san.push('ETKEYbbbb'); // ...and finishes in the next chunk
  out += san.flush();
  assert.ok(!out.includes('SECRETKEY'), `secret leaked: ${out}`);
  assert.ok(out.includes('***'), 'secret was not redacted');
  assert.equal(out.replaceAll('***', 'SECRETKEY'), 'aaaaSECRETKEYbbbb');
});

test('the terminal cleaner keeps ANSI escapes; the audit cleaner strips them', async () => {
  const { hide, clean } = await import('../../src/keys.mjs');
  const ansi = '\x1b[38;2;166;160;155mhello\x1b[0m';
  assert.ok(hide(ansi).includes('\x1b['), 'hide must preserve ESC so the terminal renders colour, not literal [38;2..m');
  assert.ok(!clean(ansi).includes('\x1b['), 'clean strips control chars — why the PTY stream uses hide, not clean');
});

test('sanitizer flushes everything it held', () => {
  const san = sanitizer((s) => s, 256);
  const parts = ['hello ', 'world', '!'];
  let out = '';
  for (const p of parts) out += san.push(p);
  out += san.flush();
  assert.equal(out, 'hello world!');
});
