'use strict';
// The connecting screen gets ping/play/version. The game page gets only the Discord status calls,
// and the main process checks the page really is the game server before using them.
const { contextBridge, ipcRenderer } = require('electron');
if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('bb', {
    ping: () => ipcRenderer.invoke('bb:ping'),
    play: () => ipcRenderer.invoke('bb:play'),
    version: () => ipcRenderer.invoke('bb:version'),
  });
} else if (location.protocol === 'https:' || location.protocol === 'http:') {
  contextBridge.exposeInMainWorld('bbDesktop', {
    presence: a => ipcRenderer.send('bb:presence', a && typeof a === 'object' ? { details: a.details, state: a.state, icon: a.icon, iconText: a.iconText, start: a.start } : null),
    presenceOff: () => ipcRenderer.send('bb:presence-off'),
    presenceAvailable: () => ipcRenderer.invoke('bb:presence-on'),
  });
}
