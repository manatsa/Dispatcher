import { app, BrowserWindow, ipcMain, dialog, shell, session, protocol, Menu } from 'electron';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve, sep } from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import pty from 'node-pty';
import { asFolder } from './lib.mjs';
import { readPrefs, setPref } from './prefs.mjs';
import { classify, commit, commitPlan, initRepo, jobFolder, repoOf } from './readiness.mjs';
import { addWorkflow, homeOf, listWorkflows, saveWorkflow, templateList } from './workflow.mjs';
import { gateFor } from './gate.mjs';
import { takeOver } from './handoff.mjs';

const here = dirname(fileURLToPath(import.meta.url));

// A Finder/Dock launch gives a GUI app a minimal PATH (no homebrew, nvm or ~/.local), so the agent
// CLIs the user installed through their shell profile read "not installed" and nothing can run. Ask
// the login shell for its PATH once and merge it in. Packaged only — a dev run already inherits the
// launching shell's PATH. Best-effort: on any failure keep the PATH we were given. Called after the
// window is up (see whenReady), so a slow shell profile can't delay first paint; the agent list is
// read lazily (only when the Run tab opens), well after this returns.
function inheritShellPath() {
  if (process.platform === 'win32' || !app.isPackaged) return;
  try {
    const sh = process.env.SHELL || '/bin/zsh';
    const out = spawnSync(sh, ['-ilc', 'echo __DP_PATH__:"$PATH"'], { encoding: 'utf8', timeout: 3000 });
    const m = /__DP_PATH__:(.+)/.exec(out.stdout || '');
    if (m) process.env.PATH = [...new Set((m[1].trim() + ':' + (process.env.PATH || '')).split(':').filter(Boolean))].join(':');
  } catch { /* keep the PATH we were launched with */ }
}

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

// Signal a run's PTY leader AND its process group: the pty child is its own session/group leader, so
// `-pid` also reaps a child the agent backgrounded, which could otherwise outlive the leader and keep
// writing to `work`. onExit releases the lock and deletes the entry. `hard` (used on quit) goes straight
// to SIGKILL and skips the delayed escalation, since the app won't be alive to fire the timer.
function killRun(id, hard = false) {
  const r = runs.get(id);
  if (!r) return;
  clearTimeout(r.timer);
  clearInterval(r.lease);
  const sig = (s) => { try { r.proc.kill(s); } catch {} if (r.proc.pid) { try { process.kill(-r.proc.pid, s); } catch {} } };
  sig(hard ? 'SIGKILL' : 'SIGHUP');
  // Escalate to SIGKILL if the first signal is ignored, so an agent can't hold the lock — and the job —
  // forever. Gate on the exit flag onExit sets, not on the pid, to avoid signalling a reused pid.
  if (!hard) { try { setTimeout(() => { if (!r.exited) sig('SIGKILL'); }, 2500).unref?.(); } catch {} }
}
function killAllRuns(hard = false) { for (const id of [...runs.keys()]) killRun(id, hard); }
// A job id's live interactive sessions (run ids), and the main-enforced block the Run handoff needs:
// while a session holds a job, the driver can't drive it (it owns the lock), so revive/retry/resume/
// re-budget must wait too, or they would queue work the held checkout can't safely take.
const sessionsOf = (jid) => [...runs.entries()].filter(([, r]) => r.jobId === jid).map(([rid]) => rid);
const refuseIfSession = (jid) => { if (sessionsOf(jid).length) throw new Error('This job has an open interactive session. Close it before you drive, revive or re-budget the job.'); };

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

  // End interactive sessions (only those — the driver and its managed workers run on) when the window
  // closes, when the renderer reloads (dev Cmd+R), or when it crashes, so no PTY is left holding a job's
  // lock with no terminal attached. Null mainWindow on close so a late onExit doesn't send to a destroyed
  // window and wedge the run entry.
  win.on('closed', () => { killAllRuns(); mainWindow = null; });
  win.webContents.on('did-start-loading', () => killAllRuns()); // first load: runs is empty, a no-op; a reload clears orphans
  win.webContents.on('render-process-gone', () => killAllRuns());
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

  // Open an interactive agent session inside a job's own `work` checkout, under the exclusive handoff
  // (see handoff.mjs). Takes the job id — not a folder — and holds the job's owner lock for the whole
  // session, so the driver runs no worker in the same checkout. Explicit user action only (a UI click).
  ipcMain.handle('run-job', async (_e, jid, agentId) => {
    if (typeof jid !== 'string' || !/^[\w.-]{1,120}$/.test(jid)) throw new Error('bad job id');
    if (typeof agentId !== 'string') throw new Error('agentId must be a string');
    const { AGENTS } = await engine('agents.mjs');
    const { whereIs, apart, pushless, load } = await engine('run.mjs');
    const orch = await engine('orchestrate.mjs');
    const { redactor } = await engine('keys.mjs');
    const agent = AGENTS.find((a) => a.id === agentId);
    if (!agent) throw new Error('unknown agent');
    // Only a self-driving (managed) job's checkout is lock-protected: the engine's step() enforces the
    // owner lock only when a job has manage.json. A plain CLI `run` job would ignore the lock this
    // session holds, so a terminal `dispatcher run` could write to `work` alongside the PTY — refuse it.
    if (!orch.manageOf(jid)) throw new Error('Only a self-driving job can host a session. This job runs from the command line; drive it there.');
    const { work, handle } = takeOver(jid, { acquire: orch.acquire, release: orch.release, load });
    try {
      const command = whereIs(agent, work);
      if (!command) throw new Error(`${agent.command} is not installed`);
      const env = pushless(apart(process.env), work);
      const proc = pty.spawn(command, [], { name: 'xterm-256color', cols: 100, rows: 30, cwd: work, env });
      const id = nextRun++;
      const san = redactor();
      const lease = setInterval(() => { try { orch.renew(handle); } catch {} }, 10_000);
      const entry = { proc, san, timer: null, jobId: jid, lock: handle, lease, exited: false };
      runs.set(id, entry);
      const send = (text) => { if (text && mainWindow) mainWindow.webContents.send('run-data', { id, text }); };
      const kickDrain = () => { clearTimeout(entry.timer); entry.timer = setTimeout(() => send(san.drain()), 30); };
      proc.onData((d) => { send(san.push(d)); kickDrain(); });
      proc.onExit(({ exitCode }) => {
        // Critical cleanup first and unconditionally — a send to a destroyed window must not leave the
        // lock held or the entry in `runs` (which would wedge the job's controls via refuseIfSession).
        entry.exited = true;
        clearTimeout(entry.timer); clearInterval(lease);
        // The leader has exited, but the agent may have backgrounded a child still writing to `work`.
        // Reap its process group before the lock frees, so the driver can't seat a worker in the same
        // checkout alongside a survivor. (killRun does this on an explicit stop; a natural exit must too.)
        if (proc.pid) { try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* group already gone */ } }
        try { orch.release(handle); } catch { /* a reclaimer already took it */ }
        runs.delete(id);
        try { send(san.flush()); if (mainWindow) mainWindow.webContents.send('run-exit', { id, code: exitCode }); } catch { /* window went away */ }
        driveTick(); // the job is free again — let the driver pick it up
      });
      return { id, command };
    } catch (e) { try { orch.release(handle); } catch { /* */ } throw e; } // never leave the lock held on a failed start
  });

  // Accounts the person added (read-only; lives in the Dispatcher home, not a project).
  ipcMain.handle('accounts', async () => {
    const m = await engine('accounts.mjs');
    return m.accounts().map((a) => ({ name: a.name, agent: a.agent, state: a.state, plan: a.plan ?? null, limits: a.limits ?? [] }));
  });

  // Every coding CLI Dispatcher knows, whether it is installed and can work here, plus any custom workers.
  // Read-only, not folder-scoped — binaries are found on the PATH, never inside a project.
  ipcMain.handle('cli-list', async () => {
    const { AGENTS } = await engine('agents.mjs');
    const { cliList } = await engine('run.mjs');
    return cliList(AGENTS);
  });
  // Register a custom CLI as a worker. The engine validates every field and builds the full "workers" list
  // (seeded with the detected agents so they don't vanish); this side writes it under the Dispatcher home,
  // the same way the workflow editor writes its page there. No secrets are accepted. Explicit user action only.
  ipcMain.handle('cli-add', async (_e, w) => {
    if (!w || typeof w !== 'object') throw new Error('bad worker');
    const { AGENTS } = await engine('agents.mjs');
    const { withWorker, workersFile, own } = await engine('run.mjs');
    const split = (s) => String(s ?? '').trim().split(/\s+/).filter(Boolean);
    const obj = withWorker(AGENTS, { name: String(w.name ?? '').trim(), command: String(w.command ?? '').trim(), run: { builder: split(w.builder), reviewer: split(w.reviewer) } });
    own('.'); // make the home (with its first-start marker) the engine's own way, before writing into it
    const file = workersFile();
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return { name: obj.workers.at(-1).name };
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
  ipcMain.handle('job-log', async (_e, id, offset, step, member) => {
    if (typeof id !== 'string' || !/^[\w.-]{1,120}$/.test(id)) throw new Error('bad job id');
    const at = Number.isInteger(offset) && offset >= 0 ? offset : 0;
    // step and member become file paths in the engine, so admit only non-negative integers; anything else is "newest step".
    const s = Number.isInteger(step) && step >= 0 ? step : undefined;
    const k = Number.isInteger(member) && member >= 0 ? member : undefined;
    try { return (await engine('board.mjs')).jobLog(id, at, s, k); }
    catch (e) { return { text: '', next: at, done: true, running: false, error: String(e.message || e) }; }
  });

  // ---- managed-job writers: control, answering, and starting a self-driving job ----
  const jobId = (id) => { if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(id)) throw new Error('bad job id'); return id; }; // same shape as the engine's run id; no '.', so no path traversal
  const orch = () => engine('orchestrate.mjs');
  ipcMain.handle('job-pause', async (_e, id) => { (await orch()).pauseJob(jobId(id)); return { ok: true }; });
  ipcMain.handle('job-resume', async (_e, id) => { const jid = jobId(id); refuseIfSession(jid); (await orch()).resumeJob(jid); driveTick(); return { ok: true }; });
  // Stopping the job also ends any interactive session on it (which frees its owner lock on exit).
  ipcMain.handle('job-kill', async (_e, id) => { const jid = jobId(id); for (const rid of sessionsOf(jid)) killRun(rid); (await orch()).killJob(jid); return { ok: true }; });
  // Close a finished (or stopped) job: end any session, archive it, and it drops off the board.
  ipcMain.handle('job-close', async (_e, id) => { const jid = jobId(id); for (const rid of sessionsOf(jid)) killRun(rid); (await orch()).archiveJob(jid); return { ok: true }; });
  // The Prompt tab: read the task + any queued prompt, queue an edit, or send it to the current worker.
  ipcMain.handle('job-prompt', async (_e, id) => { const jid = jobId(id); const run = (await engine('run.mjs')).load(jid); return { task: run.task, queued: (await orch()).queuedPrompt(jid) }; });
  ipcMain.handle('job-prompt-queue', async (_e, id, text) => (await orch()).queuePrompt(jobId(id), typeof text === 'string' ? text : ''));
  ipcMain.handle('job-prompt-send', async (_e, id, text) => { const jid = jobId(id); refuseIfSession(jid); const r = await (await orch()).sendPrompt(jid, typeof text === 'string' ? text : ''); driveTick(); return r; });
  ipcMain.handle('job-revive', async (_e, id) => { const jid = jobId(id); refuseIfSession(jid); (await orch()).reviveJob(jid); driveTick(); return { ok: true }; });
  ipcMain.handle('job-retry', async (_e, id) => { const jid = jobId(id); refuseIfSession(jid); (await orch()).retryJob(jid); driveTick(); return { ok: true }; });
  ipcMain.handle('job-rebudget', async (_e, id, budget) => { const jid = jobId(id); refuseIfSession(jid); (await orch()).reBudget(jid, budget); driveTick(); return { ok: true }; });
  ipcMain.handle('job-handover', async (_e, id, worker) => { const jid = jobId(id); refuseIfSession(jid); const o = await orch(); const moved = o.handover(jid, worker); if (moved) { try { o.retryJob(jid); } catch { /* a held (not failed) job has no step to retry; the next tick picks the new seat up */ } } driveTick(); return { ok: !!moved, moved }; });
  // The kill switch stops every job, interactive sessions included (each frees its job's lock on exit).
  ipcMain.handle('stop-all', async () => { killAllRuns(); (await orch()).latch('stopped from the dashboard'); return { ok: true }; });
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
  // A self-driving job parked at a person step (no worker to wait on, no request raised): the step and
  // the routes the person can send it down, so the drawer can offer them. null when it is not at a gate.
  ipcMain.handle('job-gate', async (_e, id) => {
    jobId(id);
    const { whereTo } = await engine('flow.mjs');
    const run = (await engine('run.mjs')).load(id);
    return gateFor(run, whereTo);
  });
  ipcMain.handle('job-adopt', async (_e, id, goal, budget) => {
    const jid = jobId(id); refuseIfSession(jid);
    const m = (await orch()).adopt(jid, { goal: typeof goal === 'string' ? goal.slice(0, 2000) : '', budget: budget && typeof budget === 'object' ? budget : {} });
    driveTick();
    return m;
  });
  ipcMain.handle('workflows', gated(async (f) => (await engine('flow.mjs')).workflowsOf(f)));

  // Add a standard workflow to a project's factory, or edit one in place, from the New-job dialog.
  // The engine pieces workflow.mjs needs, resolved once per call: a project root (repo top) and its home.
  const wfEng = async () => {
    const { readInside, git, place } = await engine('read.mjs');
    const { HOMES, KINDS, isFactory, readFactory } = await engine('factory.mjs');
    const { flowsOf } = await engine('flow.mjs');
    const { DEFAULT } = await engine('standard.mjs');
    const { planWorkflow, put } = await engine('base.mjs');
    return { readInside, git, place, HOMES, KINDS, isFactory, readFactory, flowsOf, DEFAULT, planWorkflow, put };
  };
  const wfRoot = (f, eng) => { const repo = repoOf(f, eng.git); if (!repo) throw new Error('This folder is not a Git repository yet.'); return repo.root; };
  ipcMain.handle('workflow-templates', async () => templateList(await wfEng()));
  ipcMain.handle('workflow-list', gated(async (f) => { const eng = await wfEng(); const root = wfRoot(f, eng); return { home: homeOf(root, eng), workflows: listWorkflows(root, homeOf(root, eng), eng) }; }));
  ipcMain.handle('workflow-add', gated(async (f, _e, id) => { const eng = await wfEng(); const root = wfRoot(f, eng); const r = addWorkflow(root, homeOf(root, eng), id, runUrl(), eng); return { ...r, state: await ready(f) }; }));
  ipcMain.handle('workflow-save', gated(async (f, _e, file, text, prev) => { const eng = await wfEng(); const root = wfRoot(f, eng); const r = saveWorkflow(root, homeOf(root, eng), file, text, prev, eng); return { ...r, state: await ready(f) }; }));
  ipcMain.handle('start-managed', gated(async (f, _e, opts) => {
    const { task, workflow, does, goal, name, budget, guard, capacityOptIn, standins } = opts ?? {};
    if (typeof task !== 'string' || typeof workflow !== 'string' || !does || typeof does !== 'object') throw new Error('task, workflow and does are required');
    const classes = (v) => { const a = Array.isArray(v) ? v : []; if (a.length > 12 || a.some((c) => typeof c !== 'string' || !/^[a-z][a-z-]{0,20}$/.test(c))) throw new Error('a guardrail class must be 1–21 lowercase letters or hyphens'); return a; };
    const guardrails = guard && typeof guard === 'object' ? { deny: classes(guard.deny), ask: classes(guard.ask) } : null;
    const stand = (Array.isArray(standins) ? standins : []).filter((n) => typeof n === 'string').slice(0, 24);
    const r = (await orch()).startManaged(f, task.slice(0, 4000), { workflow, does, goal: typeof goal === 'string' ? goal : undefined, name: typeof name === 'string' ? name : undefined, budget: budget && typeof budget === 'object' ? budget : {}, guard: guardrails, capacityOptIn: !!capacityOptIn, standins: stand });
    driveTick();
    return r;
  }));

  // A native context menu for a job card: the renderer sends [{id,label}] (or {id:'-'} for a
  // separator), the OS menu handles keyboard/Esc/edges, and the chosen id (or null) comes back.
  ipcMain.handle('context-menu', async (_e, items) => new Promise((resolve) => {
    const safe = (Array.isArray(items) ? items : []).filter((i) => i && typeof i.id === 'string').slice(0, 20);
    if (!safe.length) { resolve(null); return; }
    let done = false; const pick = (v) => { if (!done) { done = true; resolve(v); } };
    const menu = Menu.buildFromTemplate(safe.map((i) => (i.id === '-' ? { type: 'separator' } : { label: String(i.label ?? i.id).slice(0, 80), click: () => pick(i.id) })));
    menu.popup({ window: BrowserWindow.fromWebContents(_e.sender), callback: () => pick(null) });
  }));

  ipcMain.handle('run-input', (_e, id, data) => { if (typeof data !== 'string') return; runs.get(id)?.proc.write(data); });
  ipcMain.handle('run-resize', (_e, id, cols, rows) => { if (Number.isInteger(cols) && Number.isInteger(rows)) { try { runs.get(id)?.proc.resize(cols, rows); } catch {} } });
  ipcMain.handle('run-kill', (_e, id) => killRun(id));

  createWindow();
  inheritShellPath(); // after first paint: a slow shell profile mustn't delay the window; agents are read later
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
  killAllRuns(true); // hard-kill interactive sessions (group SIGKILL): the app may exit before a delayed escalation could fire, and a HUP-immune survivor could outlive its lock into a reclaim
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
