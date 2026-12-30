import { app, BrowserWindow, ipcMain, dialog, shell, session } from 'electron';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import fs from 'node:fs';
import pty from 'node-pty';
import { asFolder, sanitizer } from './lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));

// Where the Dispatcher engine (src/ + its sibling asset folders) lives.
// Packaged: resources/engine. Dev: the repo root, three up from out/main.
function engineDir() {
  const packaged = join(process.resourcesPath ?? '', 'engine');
  if (fs.existsSync(join(packaged, 'src', 'audit.mjs'))) return packaged;
  return resolve(here, '..', '..', '..');
}

const mod = new Map();
async function engine(file) {
  if (!mod.has(file)) {
    const p = join(engineDir(), 'src', file);
    if (!fs.existsSync(p)) throw new Error(`engine module not found: ${file}`);
    mod.set(file, await import(pathToFileURL(p).href));
  }
  return mod.get(file);
}

// Folders the user picked this session: an operation only runs against one of these,
// never a raw path chosen by the renderer.
const allowed = new Set();

// Live interactive agent sessions, by id.
const runs = new Map();
let nextRun = 1;

function killRun(id) {
  const r = runs.get(id);
  if (!r) return;
  try { r.proc.kill(); } catch {}
  runs.delete(id);
}
function killAllRuns() { for (const id of [...runs.keys()]) killRun(id); }

function createWindow() {
  const win = new BrowserWindow({
    width: 1100,
    height: 760,
    show: false,
    backgroundColor: '#17171c',
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      preload: join(here, '..', 'preload', 'index.cjs'),
    },
  });

  win.once('ready-to-show', () => win.show());

  // Deny navigation, popups, permissions, and remote loads. External links open in the OS browser.
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL()) e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else win.loadFile(join(here, '..', 'renderer', 'index.html'));

  win.on('closed', killAllRuns);
  mainWindow = win;
  return win;
}

let mainWindow = null;

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
    cb({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': ["default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'"],
      },
    });
  });

  ipcMain.handle('pick-folder', async () => {
    const r = await dialog.showOpenDialog({ properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    const folder = asFolder(r.filePaths[0]);
    allowed.add(folder);
    return folder;
  });

  const gated = (fn) => async (_e, folder, ...rest) => {
    const f = asFolder(folder);
    if (!allowed.has(f)) throw new Error('folder not picked in this session');
    return fn(f, _e, ...rest);
  };

  const runUrl = () => {
    const pkg = JSON.parse(fs.readFileSync(join(engineDir(), 'package.json'), 'utf8'));
    return `npx --yes github:manatsa/Dispatcher#v${pkg.version}`;
  };

  // Re-audit, then plan the missing files from fresh facts. Shared by preview and apply,
  // so apply never trusts a stale list from the renderer.
  async function planFor(f) {
    const a = await engine('audit.mjs');
    const b = await engine('base.mjs');
    const r = a.audit(f);
    const facts = { ...r.facts, departments: (r.departments ?? []).map((d) => d.facts.factory) };
    const files = b.plan(f, facts, runUrl(), null);
    return { a, b, r, files };
  }

  ipcMain.handle('audit', gated(async (f) => (await engine('audit.mjs')).audit(f)));
  ipcMain.handle('pace', gated(async (f) => (await engine('pace.mjs')).pace(f)));
  ipcMain.handle('goals', gated(async (f) => (await engine('goals.mjs')).goals(f)));

  ipcMain.handle('setup-plan', gated(async (f) => {
    const { r, files } = await planFor(f);
    return { start: r.facts.start, before: r.met, total: r.rows.length, files: files.map((x) => ({ file: x.file, why: x.why })) };
  }));

  // Create-only write: base.put never overwrites an existing file. Confirmed in the UI first.
  ipcMain.handle('setup-apply', gated(async (f) => {
    const { a, b, r, files } = await planFor(f);
    const { done, refused } = b.put(f, files);
    const now = a.audit(f);
    return { done, refused, before: r.met, after: now.met, total: now.rows.length };
  }));

  // Agents installed for this folder: what the user can start here.
  ipcMain.handle('agents', gated(async (f) => {
    const { AGENTS } = await engine('agents.mjs');
    const { whereIs } = await engine('run.mjs');
    return AGENTS.map((a) => ({ id: a.id, name: a.name, command: a.command, installed: !!whereIs(a, f) }))
      .filter((a) => a.command);
  }));

  // Start an interactive agent session in a PTY. Explicit user action only (a click in the UI).
  ipcMain.handle('run-start', gated(async (f, _unused, agentId) => {
    if (typeof agentId !== 'string') throw new Error('agentId must be a string');
    const { AGENTS } = await engine('agents.mjs');
    const { whereIs, apart } = await engine('run.mjs');
    const { clean } = await engine('keys.mjs');
    const agent = AGENTS.find((a) => a.id === agentId);
    if (!agent) throw new Error('unknown agent');
    const command = whereIs(agent, f);
    if (!command) throw new Error(`${agent.command} is not installed`);
    const env = apart(process.env);
    const proc = pty.spawn(command, [], { name: 'xterm-256color', cols: 100, rows: 30, cwd: f, env });
    const id = nextRun++;
    const san = sanitizer(clean);
    runs.set(id, { proc, san });
    proc.onData((d) => { const out = san.push(d); if (out && mainWindow) mainWindow.webContents.send('run-data', { id, text: out }); });
    proc.onExit(({ exitCode }) => {
      const tail = san.flush();
      if (mainWindow) { if (tail) mainWindow.webContents.send('run-data', { id, text: tail }); mainWindow.webContents.send('run-exit', { id, code: exitCode }); }
      runs.delete(id);
    });
    return { id, command };
  }));

  // Accounts the person added (read-only; lives in the Dispatcher home, not a project).
  ipcMain.handle('accounts', async () => {
    const m = await engine('accounts.mjs');
    return m.accounts().map((a) => ({ name: a.name, agent: a.agent, state: a.state, plan: a.plan ?? null, limits: a.limits ?? [] }));
  });

  ipcMain.handle('run-input', (_e, id, data) => { if (typeof data !== 'string') return; runs.get(id)?.proc.write(data); });
  ipcMain.handle('run-resize', (_e, id, cols, rows) => { if (Number.isInteger(cols) && Number.isInteger(rows)) { try { runs.get(id)?.proc.resize(cols, rows); } catch {} } });
  ipcMain.handle('run-kill', (_e, id) => killRun(id));

  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
