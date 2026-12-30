import fs from 'node:fs';
import { resolve } from 'node:path';

// Resolve and validate a folder path from the renderer. Never trusts the string blindly.
export function asFolder(v) {
  if (typeof v !== 'string' || v.trim() === '') throw new Error('folder must be a non-empty string');
  const abs = resolve(v);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error('not a folder');
  return abs;
}
