import { contextBridge, ipcRenderer } from 'electron';

// Allow-listed, typed bridge. The renderer gets exactly these calls, nothing else.
contextBridge.exposeInMainWorld('dispatcher', {
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  audit: (folder) => ipcRenderer.invoke('audit', folder),
  pace: (folder) => ipcRenderer.invoke('pace', folder),
  goals: (folder) => ipcRenderer.invoke('goals', folder),
  setupPlan: (folder) => ipcRenderer.invoke('setup-plan', folder),
  setupApply: (folder) => ipcRenderer.invoke('setup-apply', folder),
});
