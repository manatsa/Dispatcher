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

  const readOnly = (file, fn) => async (_e, folder) => {
    const f = asFolder(folder);
    if (!allowed.has(f)) throw new Error('folder not picked in this session');
    const m = await engine(file);
    return fn(m, f);
  };

  ipcMain.handle('audit', readOnly('audit.mjs', (m, f) => m.audit(f)));

  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
