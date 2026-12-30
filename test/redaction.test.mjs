import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactor, hide, hideStream, cleanClip, clean, cleanLines } from '../src/keys.mjs';

const two = (a, b) => { const r = redactor(); return r.push(a) + r.push(b) + r.flush(); };

const feed = (text, size) => {
  const r = redactor();
  let out = '';
  for (let i = 0; i < text.length; i += size) out += r.push(text.slice(i, i + size));
  return out + r.flush();
};

test('a secret stays hidden no matter where the stream is cut', () => {
  const key = 'sk-ABCDEFGHIJKLMNOPQRSTUVWX';
  const text = `before ${key} after\n`;
  for (let size = 1; size <= text.length; size += 1) {
    const out = feed(text, size);
    assert.ok(!out.includes(key), `leaked at chunk size ${size}: ${out}`);
    assert.ok(out.includes('[key hidden]'), `not redacted at size ${size}: ${out}`);
    assert.equal(out.replace('[key hidden]', key), text, `altered non-secret text at size ${size}`);
  }
});

test('a Bearer token split across chunks is still hidden (prefix + value kept together)', () => {
  const text = 'Authorization: Bearer abc123def456ghi789\n';
  for (let size = 1; size <= text.length; size += 1) {
    const out = feed(text, size);
    assert.ok(!out.includes('abc123def456ghi789'), `leaked at size ${size}: ${out}`);
    assert.ok(out.includes('[hidden]'), `not redacted at size ${size}`);
  }
});

// The streaming regression: a prompt or frame with no trailing newline must still appear.
test('a prompt that ends in a space is released on push, not held until flush', () => {
  const r = redactor();
  assert.equal(r.push('Trust this folder? '), 'Trust this folder? ');
});

test('an ANSI frame with no newline is released; only the trailing word is held, then drained', () => {
  const r = redactor();
  const out = r.push('\x1b[2J\x1b[Hmenu');
  assert.ok(out.includes('\x1b[2J'), 'the escape frame was held back');
  assert.ok(!out.includes('menu'), 'the growing trailing word was released early');
  const rest = r.drain();
  assert.ok(rest.includes('menu'), 'an idle drain did not release the non-secret tail');
  assert.equal(out + rest, '\x1b[2J\x1b[Hmenu', 'the frame was corrupted across the hold boundary');
});

test('a coloured key split right after its escape is still hidden', () => {
  const key = 'sk-ABCDEFGHIJKLMNOPQRSTUVWX';
  const r = redactor();
  const a = r.push('\x1b['); // the escape arrives on its own
  const b = r.push(`32m${key}\x1b[0m\n`);
  const out = a + b;
  assert.ok(!out.includes(key), `coloured key leaked when split at the escape: ${out}`);
  assert.ok(out.includes('[key hidden]'), 'key not hidden when the escape was split off');
});

test('a single keystroke echo is held then drained (never lost)', () => {
  const r = redactor();
  assert.equal(r.push('a'), '');
  assert.equal(r.drain(), 'a');
});

test('a colour code before a key does not defeat redaction', () => {
  const key = 'sk-ABCDEFGHIJKLMNOPQRSTUVWX';
  assert.ok(!hideStream(`\x1b[32m${key}\x1b[0m`).includes(key), 'coloured key leaked through hideStream');
  const r = redactor();
  const out = r.push(`\x1b[32m${key}\x1b[0m\n`);
  assert.ok(!out.includes(key), `coloured key leaked through the stream: ${out}`);
  assert.ok(out.includes('[key hidden]') && out.includes('\x1b[32m'), 'colour lost or key not hidden');
});

test('a suspicious tail is NOT drained while it could still be a secret', () => {
  const r = redactor();
  r.push('token=abc123def456');
  assert.equal(r.drain(), '', 'drained a tail that still looks like a secret');
  assert.ok(r.flush().includes('[hidden]'), 'the held secret was not hidden on flush');
});

test('a delimiter-free oversized run is suppressed, never buffered forever or leaked', () => {
  const huge = 'sk-' + 'A'.repeat(80_000); // one token, no newline, past the cap
  const out = feed(huge, 4096);
  assert.ok(!out.includes('A'.repeat(1000)), 'leaked a long raw run');
  assert.ok(out.includes('[hidden]') || out.includes('[key hidden]'), 'nothing suppressed');
});

test('cleanClip hides a secret straddling the clip boundary (handover before truncation)', () => {
  const key = 'sk-' + 'A'.repeat(40);
  // A naive tail-then-clean would start inside the key and leak its suffix; cleanClip cleans first.
  const text = 'x'.repeat(220) + key + 'z'.repeat(12000);
  const out = cleanClip(text, 12000);
  assert.ok(!out.includes(key), 'a straddling secret leaked when cleaned after the cut');
  assert.ok(!/A{16,}/.test(out), 'leaked a raw run of the key body');
  assert.ok(out.length <= 12000, 'clip did not bound the length');
});

test('clean and cleanLines hide a coloured key (not only the streaming path)', () => {
  const key = 'sk-ABCDEFGHIJKLMNOP1234';
  for (const coloured of [`\x1b[32m${key}\x1b[0m`, `\x1b[38:2:255:0:0m${key}\x1b[0m`]) { // plain and ITU-T colon SGR
    assert.ok(!clean(coloured).includes(key), `clean leaked a coloured key: ${clean(coloured)}`);
    assert.ok(!cleanLines(coloured).includes(key), `cleanLines leaked a coloured key: ${cleanLines(coloured)}`);
    assert.ok(!cleanClip(coloured, 1000).includes(key), 'cleanClip leaked a coloured key');
    assert.ok(!(() => { const r = redactor(); return r.push(coloured) + r.flush(); })().includes(key), 'the stream leaked a coloured key');
  }
});

test('a NAMED prefix is held across an ANSI code before its value', () => {
  assert.ok(!two('--api-key=\x1b[32mSECRETVALUE123', ' done\n').includes('SECRETVALUE123'), 'flag value leaked past a colour code');
  assert.ok(!two('Authorization: Bearer \x1b[33mabc123def456ghi', ' ok\n').includes('abc123def456ghi'), 'bearer value leaked past a colour code');
});

test('a keyword is held until its operator and value arrive, even split on a quote or space', () => {
  assert.ok(!two('"password"', ': "abcd1234efgh5678"\n').includes('abcd1234efgh5678'), 'password value leaked across a quote split');
  assert.ok(!two('token ', '= abcd1234efgh5678\n').includes('abcd1234efgh5678'), 'token value leaked across a space split');
});

test('drain holds a partial key scheme and a half-typed address authority', () => {
  const r = redactor();
  r.push('sk'); r.drain();
  assert.ok(!(r.push('-ABCDEFGHIJKLMNOP1234\n') + r.flush()).includes('sk-ABCDEFGHIJKLMNOP1234'), 'a split key scheme leaked after drain');
  const r2 = redactor();
  r2.push('postgres://admin:hunter'); r2.drain();
  assert.ok(!(r2.push('two@db.example.com\n') + r2.flush()).includes('huntertwo'), 'an address password leaked after drain');
});

test('an address password split on a comma is still hidden', () => {
  assert.ok(!two('https://user:pa,ss', 'word@host.com\n').includes('pa,ssword'), 'a comma-split URL password leaked');
});

test('a value that stalls mid-arrival after a keyword is held, not flushed by drain', () => {
  for (const [a, b] of [['token: abc', '123DEF456ghij\n'], ['OPENAI_API_KEY=sk-abc', 'defGHIJKLMNOP123456\n'], ['password: abc', 'def123GHI456jkl\n'], ['Authorization: Bearer abc', '123def456ghi789\n']]) {
    const r = redactor();
    const out = r.push(a) + r.drain() + r.push(b) + r.flush();
    assert.ok(!out.includes('abc123DEF456ghij') && !out.includes('abcdefGHIJKLMNOP123456') && !out.includes('abcdef123GHI456jkl') && !out.includes('abc123def456ghi789'), `drain flushed a held value: ${out}`);
  }
});

test('a keyword far from its value (aligned output) still holds them together', () => {
  assert.ok(!two('token:          abc123DEF456ghi789', '\n').includes('abc123DEF456ghi789'), 'a wide gap split token from its value');
  assert.ok(!two('--api-key            abc123DEF456ghi789', '\n').includes('abc123DEF456ghi789'), 'a wide gap split the flag from its value');
});

test('a long delimiter-free run is handled fast (no catastrophic backtracking)', () => {
  const t0 = Date.now();
  const r = redactor();
  r.push('A'.repeat(60000) + '\n');
  r.flush();
  const ms = Date.now() - t0;
  assert.ok(ms < 1000, `redactor took ${ms}ms on a 60k run (backtracking?)`);
});

test('plain text with no secret is passed through unchanged', () => {
  const text = 'the quick brown fox\njumps over 42 lazy dogs\n';
  assert.equal(feed(text, 1), text);
  assert.equal(feed(text, 7), hide(text));
});
