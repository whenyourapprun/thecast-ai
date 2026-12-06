'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('thecast', {
  getState: () => ipcRenderer.invoke('thecast:state'),
  connect: (id) => ipcRenderer.invoke('thecast:connect', id),
  save: (connection) => ipcRenderer.invoke('thecast:save', connection),
  remove: (id) => ipcRenderer.invoke('thecast:delete', id),
  setAutoConnect: (value) => ipcRenderer.invoke('thecast:set-auto-connect', value),
  showPicker: () => ipcRenderer.send('thecast:picker'),
  quit: () => ipcRenderer.send('thecast:quit'),
  openSettings: () => ipcRenderer.send('thecast:open-settings'),
  onProgress: (callback) => ipcRenderer.on('thecast:progress', (_event, message) => callback(message)),
  onError: (callback) => ipcRenderer.on('thecast:error', (_event, message) => callback(message))
});
