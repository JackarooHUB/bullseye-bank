'use strict';
// The connecting screen gets ping/play/version. The game page gets only the Discord status
// calls and the full screen, minimise and exit buttons,
// and the main process checks the page really is the game server before using them.
const { contextBridge, ipcRenderer } = require('electron');
const screenCalls = {
  get: () => ipcRenderer.invoke('bb:screen-get'),
  full: on => ipcRenderer.invoke('bb:screen-full', on === true),
  openIn: how => ipcRenderer.invoke('bb:screen-open', String(how)),
  tell: () => ipcRenderer.invoke('bb:screen-told'),
  minimise: () => ipcRenderer.send('bb:screen-min'),
  exit: () => ipcRenderer.send('bb:screen-exit'),
  onChange: fn => { ipcRenderer.on('bb:screen', (e, s) => fn({ full: !!s.full, open: String(s.open) })); },
};
if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('bb', {
    ping: () => ipcRenderer.invoke('bb:ping'),
    play: () => ipcRenderer.invoke('bb:play'),
    version: () => ipcRenderer.invoke('bb:version'),
    screen: screenCalls,
  });
} else if (location.protocol === 'https:' || location.protocol === 'http:') {
  contextBridge.exposeInMainWorld('bbDesktop', {
    presence: a => ipcRenderer.send('bb:presence', a && typeof a === 'object' ? { details: a.details, state: a.state, icon: a.icon, iconText: a.iconText, start: a.start } : null),
    presenceOff: () => ipcRenderer.send('bb:presence-off'),
    presenceAvailable: () => ipcRenderer.invoke('bb:presence-on'),
    screen: screenCalls,
  });
}
