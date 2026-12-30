import { contextBridge, ipcRenderer } from 'electron';

// Allow-listed, typed bridge. The renderer gets exactly these calls, nothing else.
contextBridge.exposeInMainWorld('dispatcher', {
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  audit: (folder) => ipcRenderer.invoke('audit', folder),
});
