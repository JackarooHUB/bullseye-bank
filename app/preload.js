'use strict';
// Only the connecting screen uses these. The game page gets nothing from the computer.
const { contextBridge, ipcRenderer } = require('electron');
if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('bb', {
    ping: () => ipcRenderer.invoke('bb:ping'),
    play: () => ipcRenderer.invoke('bb:play'),
    version: () => ipcRenderer.invoke('bb:version'),
  });
}
