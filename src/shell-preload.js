'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('thecast', {
  getState: () => ipcRenderer.invoke('ui:getState'),
  newChat: () => ipcRenderer.invoke('ui:newChat'),
  closeTab: (id) => ipcRenderer.invoke('ui:closeTab', id),
  selectTab: (id) => ipcRenderer.invoke('ui:selectTab', id),
  sendChat: (payload) => ipcRenderer.invoke('chat:send', payload),
  saveSettings: (payload) => ipcRenderer.invoke('settings:save', payload),
  onTabs: (cb) => ipcRenderer.on('ui:tabs', (_e, state) => cb(state)),
  onChatDelta: (cb) => ipcRenderer.on('chat:delta', (_e, payload) => cb(payload)),
  onChatDone: (cb) => ipcRenderer.on('chat:done', (_e, payload) => cb(payload)),
  setMounted: () => ipcRenderer.send('ui:mounted')
});
