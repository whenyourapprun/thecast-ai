'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('thecast', {
  showBalances: balances => ipcRenderer.send('api:balances', balances),
  onBalanceEdit: callback => { ipcRenderer.on('api:edit', (_, provider) => callback(provider)); },
  getState: () => ipcRenderer.invoke('thecast:state'),
  connect: (id) => ipcRenderer.invoke('thecast:connect', id),
  setAutoConnect: (value) => ipcRenderer.invoke('thecast:set-auto-connect', value),
  showPicker: () => ipcRenderer.send('thecast:picker'),
  quit: () => ipcRenderer.send('thecast:quit'),
  onProgress: (callback) => ipcRenderer.on('thecast:progress', (_event, message) => callback(message)),
  onError: (callback) => ipcRenderer.on('thecast:error', (_event, message) => callback(message))
});
