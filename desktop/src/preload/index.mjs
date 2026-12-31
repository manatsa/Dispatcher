import { contextBridge, ipcRenderer } from 'electron';

// Strip Electron's "Error invoking remote method 'x': Error: " wrapper so the dialog shows the plain
// engine message (e.g. a factory fault) instead of the IPC plumbing around it.
const clean = (p) => p.catch((e) => { throw new Error(String(e?.message ?? e).replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '')); });

// Allow-listed, typed bridge. The renderer gets exactly these calls, nothing else.
contextBridge.exposeInMainWorld('dispatcher', {
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  prefsGet: () => ipcRenderer.invoke('prefs-get'),
  prefsSet: (key, value) => ipcRenderer.invoke('prefs-set', key, value),
  audit: (folder) => ipcRenderer.invoke('audit', folder),
  pace: (folder) => ipcRenderer.invoke('pace', folder),
  goals: (folder) => ipcRenderer.invoke('goals', folder),
  setupPlan: (folder) => clean(ipcRenderer.invoke('setup-plan', folder)),
  setupApply: (folder) => clean(ipcRenderer.invoke('setup-apply', folder)),
  readiness: (folder) => clean(ipcRenderer.invoke('readiness', folder)),
  setupInit: (folder) => clean(ipcRenderer.invoke('setup-init', folder)),
  commitPlan: (folder) => clean(ipcRenderer.invoke('commit-plan', folder)),
  setupCommit: (folder) => clean(ipcRenderer.invoke('setup-commit', folder)),
  accounts: () => ipcRenderer.invoke('accounts'),
  board: () => ipcRenderer.invoke('board'),
  jobLog: (id, offset) => ipcRenderer.invoke('job-log', id, offset),
  jobFolder: (id) => clean(ipcRenderer.invoke('job-folder', id)),
  jobPause: (id) => ipcRenderer.invoke('job-pause', id),
  jobResume: (id) => ipcRenderer.invoke('job-resume', id),
  jobKill: (id) => ipcRenderer.invoke('job-kill', id),
  jobRevive: (id) => ipcRenderer.invoke('job-revive', id),
  jobRetry: (id) => ipcRenderer.invoke('job-retry', id),
  jobRebudget: (id, budget) => ipcRenderer.invoke('job-rebudget', id, budget),
  jobHandover: (id, worker) => ipcRenderer.invoke('job-handover', id, worker),
  stopAll: () => ipcRenderer.invoke('stop-all'),
  resumeAll: () => ipcRenderer.invoke('resume-all'),
  jobAnswer: (id, reqId, decision, revision) => ipcRenderer.invoke('job-answer', id, reqId, decision, revision),
  jobSay: (id, answer, next) => ipcRenderer.invoke('job-say', id, answer, next),
  jobAdopt: (id, goal, budget) => ipcRenderer.invoke('job-adopt', id, goal, budget),
  workflows: (folder) => ipcRenderer.invoke('workflows', folder),
  startManaged: (folder, opts) => ipcRenderer.invoke('start-managed', folder, opts),
  agents: (folder) => ipcRenderer.invoke('agents', folder),
  seatable: (folder) => ipcRenderer.invoke('workers', folder),
  runJob: (jobId, agentId) => clean(ipcRenderer.invoke('run-job', jobId, agentId)),
  runInput: (id, data) => ipcRenderer.invoke('run-input', id, data),
  runResize: (id, cols, rows) => ipcRenderer.invoke('run-resize', id, cols, rows),
  runKill: (id) => ipcRenderer.invoke('run-kill', id),
  onRunData: (cb) => { const h = (_e, m) => cb(m); ipcRenderer.on('run-data', h); return () => ipcRenderer.removeListener('run-data', h); },
  onRunExit: (cb) => { const h = (_e, m) => cb(m); ipcRenderer.on('run-exit', h); return () => ipcRenderer.removeListener('run-exit', h); },
});
