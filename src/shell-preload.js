'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('thecast', {
  onBalances: callback => { ipcRenderer.on('api:balances', (_, values) => callback(values)); },
  editBalance: provider => ipcRenderer.send('api:edit', provider),
  getState: () => ipcRenderer.invoke('ui:getState')
});
