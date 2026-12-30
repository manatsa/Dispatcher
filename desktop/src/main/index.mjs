import { app, BrowserWindow, ipcMain, dialog, shell, session } from 'electron';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import fs from 'node:fs';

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

const asFolder = (v) => {
  if (typeof v !== 'string' || v.trim() === '') throw new Error('folder must be a non-empty string');
  const abs = resolve(v);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error('not a folder');
  return abs;
};

// Folders the user picked this session: an operation only runs against one of these,
// never a raw path chosen by the renderer.
const allowed = new Set();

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

  return win;
}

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

  const gated = (fn) => async (_e, folder) => {
    const f = asFolder(folder);
    if (!allowed.has(f)) throw new Error('folder not picked in this session');
    return fn(f);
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

  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
