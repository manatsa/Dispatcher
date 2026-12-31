import { app, BrowserWindow, ipcMain, dialog, shell, session, protocol } from 'electron';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve, sep } from 'node:path';
import fs from 'node:fs';
import pty from 'node-pty';
import { asFolder } from './lib.mjs';
import { readPrefs, setPref } from './prefs.mjs';
import { classify, commit, commitPlan, initRepo, jobFolder } from './readiness.mjs';

const here = dirname(fileURLToPath(import.meta.url));

// The swarm icon. Packaged, electron-builder bakes build/icon.* into the app bundle; running
// unpackaged (dev), nothing sets the Dock or window icon, so point at the source PNG ourselves.
const ICON = resolve(here, '..', '..', 'build', 'icon.png');

// Serve the packaged renderer over app://, not file://: Chromium blocks ES-module
// <script> over file://, which is what left the window blank once packaged.
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true } }]);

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
  clearTimeout(r.timer);
  try { r.proc.kill(); } catch {}
  runs.delete(id);
}
function killAllRuns() { for (const id of [...runs.keys()]) killRun(id); }

// The background driver: every few seconds, advance each self-driving (managed) job that nothing
// is holding. drive() owns the job while it runs and stops at a block, so this never double-drives.
const driving = new Set();
let driveTimer = null;
async function driveTick() {
  if (!mainWindow) return;
  let orch; let cards;
  try { orch = await engine('orchestrate.mjs'); cards = (await engine('board.mjs')).cards(); } catch { return; }
  if (orch.latched()) { try { orch.stopWorkers(); } catch { /* */ } return; } // kill switch: dispatch nothing, and re-sweep any worker that slipped in during the latch race
  for (const c of cards) {
    if (!c.managed || driving.has(c.id)) continue;
    if (c.driving || c.blocked) continue; // the board decides what is blocked, so a revived/resumed job is driven again
    driving.add(c.id);
    Promise.resolve().then(() => orch.drive(c.id)).catch(() => {}).finally(() => driving.delete(c.id));
  }
}

function createWindow() {
  if (process.platform === 'darwin' && app.dock && fs.existsSync(ICON)) app.dock.setIcon(ICON);
  const win = new BrowserWindow({
    width: 1100,
    height: 760,
    show: false,
    backgroundColor: '#0f1511',
    ...(fs.existsSync(ICON) ? { icon: ICON } : {}),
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
  else win.loadURL('app://bundle/index.html');

  // Headless smoke: prove the renderer mounted (non-blank), then quit. Off unless asked.
  if (process.env.DISPATCHER_SELFCHECK) {
    win.webContents.on('console-message', (_e, _l, m) => console.log('RENDERER ' + m));
    win.webContents.on('did-fail-load', (_e, code, desc, url) => console.log(`SELFCHECK fail ${code} ${desc} ${url}`));
    win.webContents.on('did-finish-load', async () => {
      try { console.log('SELFCHECK rootChildren=' + await win.webContents.executeJavaScript("document.getElementById('root')?.children.length ?? -1")); }
      catch (e) { console.log('SELFCHECK error ' + e.message); }
      app.quit();
    });
  }

  win.on('closed', killAllRuns); // closing the window does not quit the app on macOS, and the driver keeps running, so managed workers must NOT be stopped here — only interactive sessions
  mainWindow = win;
  return win;
}

let mainWindow = null;

app.whenReady().then(() => {
  // app://bundle/<path> maps to a file under the renderer folder; refuse anything outside it.
  const rendererDir = resolve(here, '..', 'renderer');
  const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff': 'font/woff', '.woff2': 'font/woff2' };
  protocol.handle('app', async (req) => {
    const rel = decodeURIComponent(new URL(req.url).pathname);
    const file = resolve(rendererDir, '.' + (rel === '/' ? '/index.html' : rel));
    if (file !== rendererDir && !file.startsWith(rendererDir + sep)) return new Response('forbidden', { status: 403 });
    if (!fs.existsSync(file)) return new Response('not found', { status: 404 });
    const type = MIME[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream';
    return new Response(await fs.promises.readFile(file), { headers: { 'Content-Type': type } });
  });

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

  ipcMain.handle('prefs-get', async () => readPrefs());
  ipcMain.handle('prefs-set', async (_e, key, value) => setPref(key, value));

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

  // Where a picked folder stands on the way to running a job: git, a commit, a factory, workflows.
  // Returns a named state, never the engine's raw "no factory" throw, so the dialog can guide setup.
  const readyDeps = async () => ({ git: (await engine('read.mjs')).git, flowsOf: (await engine('flow.mjs')).flowsOf });
  // The readiness state the dialog drives off. Carries `windows` so the Simple tab caps a review crew
  // there — every handler that returns readiness uses this, or the cap vanishes after setup/commit.
  const ready = async (f) => ({ ...classify(f, await readyDeps()), windows: process.platform === 'win32' });
  ipcMain.handle('readiness', gated(async (f) => ready(f)));
  ipcMain.handle('setup-init', gated(async (f) => { initRepo(f, await readyDeps()); return ready(f); }));
  // What a "commit everything" would add (changed + untracked, secrets held back). Reads only.
  ipcMain.handle('commit-plan', gated(async (f) => commitPlan(f, await readyDeps())));
  // Commit the app + setup so the job's checkout (which runs from HEAD) has them. Fixed message.
  ipcMain.handle('setup-commit', gated(async (f) => { const r = commit(f, await readyDeps(), 'Set up Dispatcher'); return { ...r, state: await ready(f) }; }));

  // Agents installed for this folder: what the user can start here.
  ipcMain.handle('agents', gated(async (f) => {
    const { AGENTS } = await engine('agents.mjs');
    const { whereIs } = await engine('run.mjs');
    return AGENTS.map((a) => ({ id: a.id, name: a.name, command: a.command, installed: !!whereIs(a, f) }))
      .filter((a) => a.command);
  }));
  // The workers that can actually be seated here — exactly what pickerFor resolves — so a role or stand-in
  // picked in the form always resolves (configless agents go by id, a workers.json by its own names).
  ipcMain.handle('workers', gated(async (f) => {
    const { AGENTS } = await engine('agents.mjs');
    const { workers } = await engine('run.mjs');
    const { withPresets } = await engine('who.mjs');
    const pretty = Object.fromEntries(AGENTS.map((a) => [a.id, a.name]));
    return withPresets(workers(AGENTS, f)).map((w) => ({ name: w.name, label: w.name === w.agent ? pretty[w.agent] ?? w.name : w.name }));
  }));

  // Start an interactive agent session in a PTY. Explicit user action only (a click in the UI).
  ipcMain.handle('run-start', gated(async (f, _unused, agentId) => {
    if (typeof agentId !== 'string') throw new Error('agentId must be a string');
    const { AGENTS } = await engine('agents.mjs');
    const { whereIs, apart } = await engine('run.mjs');
    const { redactor } = await engine('keys.mjs');
    const agent = AGENTS.find((a) => a.id === agentId);
    if (!agent) throw new Error('unknown agent');
    const command = whereIs(agent, f);
    if (!command) throw new Error(`${agent.command} is not installed`);
    const env = apart(process.env);
    const proc = pty.spawn(command, [], { name: 'xterm-256color', cols: 100, rows: 30, cwd: f, env });
    const id = nextRun++;
    const san = redactor();
    const entry = { proc, san, timer: null };
    runs.set(id, entry);
    const send = (text) => { if (text && mainWindow) mainWindow.webContents.send('run-data', { id, text }); };
    // A prompt with no trailing newline is held by the redactor; drain it once the stream goes quiet.
    const kickDrain = () => { clearTimeout(entry.timer); entry.timer = setTimeout(() => send(san.drain()), 30); };
    proc.onData((d) => { send(san.push(d)); kickDrain(); });
    proc.onExit(({ exitCode }) => {
      clearTimeout(entry.timer);
      send(san.flush());
      if (mainWindow) mainWindow.webContents.send('run-exit', { id, code: exitCode });
      runs.delete(id);
    });
    return { id, command };
  }));

  // Accounts the person added (read-only; lives in the Dispatcher home, not a project).
  ipcMain.handle('accounts', async () => {
    const m = await engine('accounts.mjs');
    return m.accounts().map((a) => ({ name: a.name, agent: a.agent, state: a.state, plan: a.plan ?? null, limits: a.limits ?? [] }));
  });

  // The job board: every `run` task across every project (read-only). Not folder-scoped.
  ipcMain.handle('board', async () => {
    try { const o = await engine('orchestrate.mjs'); return { jobs: (await engine('board.mjs')).cards(), stopped: o.latched(), survivors: o.latched() ? o.survivors().length : 0 }; }
    catch { return { jobs: [], stopped: false, survivors: 0 }; }
  });
  // Authorize a job's own project folder, by job id (never a renderer-supplied path), so the Look/Run/
  // Pace/Goals tabs can inspect the selected job. This is how a job folder enters `allowed`, which also
  // gates setup and commit — so it happens only on an explicit card selection, not the board poll.
  ipcMain.handle('job-folder', async (_e, id) => {
    if (typeof id !== 'string' || !/^[\w.-]{1,120}$/.test(id)) throw new Error('bad job id');
    const f = asFolder(jobFolder(id, { load: (await engine('run.mjs')).load }));
    allowed.add(f);
    return f;
  });
  ipcMain.handle('job-log', async (_e, id, offset) => {
    if (typeof id !== 'string' || !/^[\w.-]{1,120}$/.test(id)) throw new Error('bad job id');
    const at = Number.isInteger(offset) && offset >= 0 ? offset : 0;
    try { return (await engine('board.mjs')).jobLog(id, at); }
    catch (e) { return { text: '', next: at, done: true, running: false, error: String(e.message || e) }; }
  });

  // ---- managed-job writers: control, answering, and starting a self-driving job ----
  const jobId = (id) => { if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(id)) throw new Error('bad job id'); return id; }; // same shape as the engine's run id; no '.', so no path traversal
  const orch = () => engine('orchestrate.mjs');
  ipcMain.handle('job-pause', async (_e, id) => { (await orch()).pauseJob(jobId(id)); return { ok: true }; });
  ipcMain.handle('job-resume', async (_e, id) => { (await orch()).resumeJob(jobId(id)); driveTick(); return { ok: true }; });
  ipcMain.handle('job-kill', async (_e, id) => { (await orch()).killJob(jobId(id)); return { ok: true }; });
  ipcMain.handle('job-revive', async (_e, id) => { (await orch()).reviveJob(jobId(id)); driveTick(); return { ok: true }; });
  ipcMain.handle('job-retry', async (_e, id) => { (await orch()).retryJob(jobId(id)); driveTick(); return { ok: true }; });
  ipcMain.handle('job-rebudget', async (_e, id, budget) => { (await orch()).reBudget(jobId(id), budget); driveTick(); return { ok: true }; });
  ipcMain.handle('job-handover', async (_e, id, worker) => { const o = await orch(); const moved = o.handover(jobId(id), worker); if (moved) { try { o.retryJob(jobId(id)); } catch { /* a held (not failed) job has no step to retry; the next tick picks the new seat up */ } } driveTick(); return { ok: !!moved, moved }; });
  ipcMain.handle('stop-all', async () => { (await orch()).latch('stopped from the dashboard'); return { ok: true }; });
  ipcMain.handle('resume-all', async () => { (await orch()).clearStop(); driveTick(); return { ok: true }; });
  ipcMain.handle('job-answer', async (_e, id, reqId, decision, revision) => {
    jobId(id);
    if (typeof reqId !== 'string' || !/^[\w.-]{1,80}$/.test(reqId)) throw new Error('bad request id');
    const r = (await orch()).resolve(id, reqId, typeof decision === 'string' ? decision.slice(0, 4000) : decision, Number.isInteger(revision) ? revision : undefined);
    driveTick();
    return r;
  });
  ipcMain.handle('job-say', async (_e, id, answer, next) => {
    jobId(id);
    const { byPerson } = await engine('flow.mjs');
    const run = (await engine('run.mjs')).load(id);
    if (run.steps.some((s) => s.running)) throw new Error('a step is running; wait for it');
    byPerson(run, { answer: typeof answer === 'string' ? answer.slice(0, 4000) : undefined, next: typeof next === 'string' ? next : undefined });
    driveTick();
    return { ok: true };
  });
  ipcMain.handle('job-adopt', async (_e, id, goal, budget) => {
    const m = (await orch()).adopt(jobId(id), { goal: typeof goal === 'string' ? goal.slice(0, 2000) : '', budget: budget && typeof budget === 'object' ? budget : {} });
    driveTick();
    return m;
  });
  ipcMain.handle('workflows', gated(async (f) => (await engine('flow.mjs')).workflowsOf(f)));
  ipcMain.handle('start-managed', gated(async (f, _e, opts) => {
    const { task, workflow, does, goal, budget, guard, capacityOptIn, standins } = opts ?? {};
    if (typeof task !== 'string' || typeof workflow !== 'string' || !does || typeof does !== 'object') throw new Error('task, workflow and does are required');
    const classes = (v) => { const a = Array.isArray(v) ? v : []; if (a.length > 12 || a.some((c) => typeof c !== 'string' || !/^[a-z][a-z-]{0,20}$/.test(c))) throw new Error('a guardrail class must be 1–21 lowercase letters or hyphens'); return a; };
    const guardrails = guard && typeof guard === 'object' ? { deny: classes(guard.deny), ask: classes(guard.ask) } : null;
    const stand = (Array.isArray(standins) ? standins : []).filter((n) => typeof n === 'string').slice(0, 24);
    const r = (await orch()).startManaged(f, task.slice(0, 4000), { workflow, does, goal: typeof goal === 'string' ? goal : undefined, budget: budget && typeof budget === 'object' ? budget : {}, guard: guardrails, capacityOptIn: !!capacityOptIn, standins: stand });
    driveTick();
    return r;
  }));

  ipcMain.handle('run-input', (_e, id, data) => { if (typeof data !== 'string') return; runs.get(id)?.proc.write(data); });
  ipcMain.handle('run-resize', (_e, id, cols, rows) => { if (Number.isInteger(cols) && Number.isInteger(rows)) { try { runs.get(id)?.proc.resize(cols, rows); } catch {} } });
  ipcMain.handle('run-kill', (_e, id) => killRun(id));

  createWindow();
  driveTimer = setInterval(driveTick, 4000);
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

// Managed workers run detached and their wall-clock cap lives in this process, so a worker must not
// outlive the app. On quit, SIGTERM them and HOLD the quit until they have gone (stopRun's own
// SIGTERM→SIGKILL escalation only fires while this process stays alive), up to a bounded wait.
let quitting = false;
let mayQuit = false; // set once the workers are gone (or the wait ran out): then the poll's own app.quit() is let through
app.on('before-quit', (e) => {
  clearInterval(driveTimer);
  const o = mod.get('orchestrate.mjs'); // already loaded if any managed worker ever started
  if (!o || mayQuit) return;
  if (quitting) { e.preventDefault(); return; } // a second Cmd+Q DURING the hold must not quit early — keep holding so the escalation timer lives
  // Only stop workers THIS app owns. A terminal `dispatcher run --goal` shares the home but holds its
  // own owner lock, and its wall-clock cap lives in that still-running process — so leave its jobs alone.
  const mineNow = () => { try { return o.quitScope(process.pid); } catch { return []; } };
  const stop = (ids) => { for (const id of ids) { try { o.stopWorkers(id); } catch { /* keep stopping the rest */ } } };
  const ids = mineNow();
  stop(ids);
  if (!ids.length) return;
  e.preventDefault(); quitting = true;
  const deadline = Date.now() + 4000;
  const t = setInterval(() => { const live = mineNow(); stop(live); if (live.length === 0 || Date.now() > deadline) { clearInterval(t); mayQuit = true; app.quit(); } }, 300);
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
