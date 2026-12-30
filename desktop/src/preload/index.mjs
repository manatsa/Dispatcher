import { contextBridge, ipcRenderer } from 'electron';

// Allow-listed, typed bridge. The renderer gets exactly these calls, nothing else.
contextBridge.exposeInMainWorld('dispatcher', {
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  audit: (folder) => ipcRenderer.invoke('audit', folder),
  pace: (folder) => ipcRenderer.invoke('pace', folder),
  goals: (folder) => ipcRenderer.invoke('goals', folder),
  setupPlan: (folder) => ipcRenderer.invoke('setup-plan', folder),
  setupApply: (folder) => ipcRenderer.invoke('setup-apply', folder),
  accounts: () => ipcRenderer.invoke('accounts'),
  board: () => ipcRenderer.invoke('board'),
  jobLog: (id, offset) => ipcRenderer.invoke('job-log', id, offset),
  agents: (folder) => ipcRenderer.invoke('agents', folder),
  runStart: (folder, agentId) => ipcRenderer.invoke('run-start', folder, agentId),
  runInput: (id, data) => ipcRenderer.invoke('run-input', id, data),
  runResize: (id, cols, rows) => ipcRenderer.invoke('run-resize', id, cols, rows),
  runKill: (id) => ipcRenderer.invoke('run-kill', id),
  onRunData: (cb) => { const h = (_e, m) => cb(m); ipcRenderer.on('run-data', h); return () => ipcRenderer.removeListener('run-data', h); },
  onRunExit: (cb) => { const h = (_e, m) => cb(m); ipcRenderer.on('run-exit', h); return () => ipcRenderer.removeListener('run-exit', h); },
});
