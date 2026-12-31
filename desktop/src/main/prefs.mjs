// Desktop-only UI preferences (theme, card layout). Lives in the Dispatcher home, beside the
// engine's runs, and honours DISPATCHER_HOME. Renderer may read these and set only these keys,
// so a stored pref can never reach a gated, folder-scoped handler. Corrupt file reads as defaults.
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

const THEMES = ['green', 'pink', 'dark', 'ocean', 'sunset', 'violet', 'forest', 'mono'];
const VIEWS = ['list', 'grid'];
const DEFAULTS = { theme: 'green', view: 'grid', rail: true };

export function prefsFile(home = process.env.DISPATCHER_HOME || join(os.homedir(), '.dispatcher')) {
  return join(home, 'desktop-prefs.json');
}

export function readPrefs(file = prefsFile()) {
  try {
    const p = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      theme: THEMES.includes(p.theme) ? p.theme : DEFAULTS.theme,
      view: VIEWS.includes(p.view) ? p.view : DEFAULTS.view,
      rail: typeof p.rail === 'boolean' ? p.rail : DEFAULTS.rail,
    };
  } catch { return { ...DEFAULTS }; }
}

export function setPref(key, value, file = prefsFile()) {
  if (key === 'theme' && !THEMES.includes(value)) throw new Error('unknown theme');
  else if (key === 'view' && !VIEWS.includes(value)) throw new Error('unknown view');
  else if (key === 'rail' && typeof value !== 'boolean') throw new Error('rail must be a boolean');
  else if (key !== 'theme' && key !== 'view' && key !== 'rail') throw new Error('unknown preference');
  const next = { ...readPrefs(file), [key]: value };
  fs.mkdirSync(join(file, '..'), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2));
  return next;
}
