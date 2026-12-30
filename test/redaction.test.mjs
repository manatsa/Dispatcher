import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactor, hide } from '../src/keys.mjs';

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

test('a secret with no trailing delimiter is hidden on flush', () => {
  const key = 'sk-ABCDEFGHIJKLMNOPQRSTUVWX';
  const out = feed(`tail ${key}`, 3); // no newline, no trailing space
  assert.ok(!out.includes(key), out);
  assert.ok(out.includes('[key hidden]'), out);
});

test('a delimiter-free oversized run is suppressed, never buffered forever or leaked', () => {
  const huge = 'sk-' + 'A'.repeat(80_000); // one token, no newline, past the cap
  const out = feed(huge, 4096);
  assert.ok(!out.includes('A'.repeat(1000)), 'leaked a long raw run');
  assert.ok(out.includes('[hidden]') || out.includes('[key hidden]'), 'nothing suppressed');
});

test('plain text with no secret is passed through unchanged', () => {
  const text = 'the quick brown fox\njumps over 42 lazy dogs\n';
  assert.equal(feed(text, 1), text);
  assert.equal(feed(text, 7), hide(text));
});
