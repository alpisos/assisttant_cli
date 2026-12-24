const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('assistttant', {
  call: async (name, ...args) => {
    const reply = await ipcRenderer.invoke('api', name, ...args);
    if (reply.error !== undefined) throw new Error(reply.error);
    return reply.ok;
  },
  onEvent: (listener) => { ipcRenderer.on('event', (_e, event) => listener(event)); },
  titlebar: (colors) => ipcRenderer.send('titlebar', colors),
  pathOf: (file) => webUtils.getPathForFile(file),
});
