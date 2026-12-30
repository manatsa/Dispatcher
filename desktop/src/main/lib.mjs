import fs from 'node:fs';
import { resolve } from 'node:path';

// Resolve and validate a folder path from the renderer. Never trusts the string blindly.
export function asFolder(v) {
  if (typeof v !== 'string' || v.trim() === '') throw new Error('folder must be a non-empty string');
  const abs = resolve(v);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error('not a folder');
  return abs;
}

// Boundary-safe secret hiding for a stream: hold back a tail so a key split across two
// chunks is still caught, then sanitize with the engine's key cleaner before it leaves main.
export function sanitizer(clean, tail = 256) {
  let held = '';
  return {
    push(chunk) {
      held += chunk;
      if (held.length <= tail) return '';
      const out = held.slice(0, held.length - tail);
      held = held.slice(held.length - tail);
      return clean(out);
    },
    flush() { const out = held; held = ''; return clean(out); },
  };
}
