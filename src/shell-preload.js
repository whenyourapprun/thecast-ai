'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('thecast', {
  getState: () => ipcRenderer.invoke('ui:getState'),
  closeTab: (id) => ipcRenderer.invoke('ui:closeTab', id),
  selectTab: (id) => ipcRenderer.invoke('ui:selectTab', id),
  onTabs: (cb) => ipcRenderer.on('ui:tabs', (_e, state) => cb(state)),
  setMounted: () => ipcRenderer.send('ui:mounted')
});
