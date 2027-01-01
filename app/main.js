'use strict';
// Bullseye bank for Windows.
// The game itself comes from the game server every time it opens, so players always have the newest build.
// The program around it updates itself from GitHub Releases when a new installer is published.
const { app, BrowserWindow, shell, Menu, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const CONFIG = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch { return {}; } })();
const SERVER = (process.env.BULLSEYE_SERVER || CONFIG.server || 'http://localhost:8080').replace(/\/+$/, '');
const ORIGIN = new URL(SERVER).origin;
// The Steam build (npm run steam) is installed and updated by Steam, so it never updates itself. It carries the whole
// game inside (steam-game/) and uses the server only for accounts, saves, tables and duels.
const STEAM = !!require('./package.json').steam;

// a separate profile folder for testing a build next to the installed program (never set in the installed program)
if (process.env.BULLSEYE_USERDATA) app.setPath('userData', process.env.BULLSEYE_USERDATA);
if (!app.requestSingleInstanceLock()) app.quit();
let win = null;

// on laptops with two graphics chips, run the game on the faster one
app.commandLine.appendSwitch('force_high_performance_gpu');

// the game needs the mouse locked for aiming, full screen, the Esc key while full screen (so Esc pauses the
// aim trainer instead of leaving full screen) and copying a link; nothing else (camera, microphone,
// location, notifications...) is ever granted, whatever a page asks for
const ALLOWED = new Set(['pointerLock', 'fullscreen', 'keyboardLock', 'clipboard-sanitized-write']);

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 960, minHeight: 640,
    backgroundColor: '#05030c', title: 'Bullseye bank', show: false,
    icon: path.join(__dirname, 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false,
      // keep compiled code for three.js between launches, so the game starts faster
      v8CacheOptions: 'bypassHeatCheck' },
  });
  const ses = win.webContents.session;
  ses.setPermissionRequestHandler((wc, perm, cb) => cb(ALLOWED.has(perm)));
  ses.setPermissionCheckHandler((wc, perm) => ALLOWED.has(perm));
  // open the connection to the game server while the connecting screen is still up
  if (STEAM) serveGame(ses);
  try { ses.preconnect({ url: SERVER, numSockets: 2 }); } catch { /* older Electron */ }
  Menu.setApplicationMenu(null);
  win.once('ready-to-show', () => win.show());

  // links to other sites open in the normal browser, never inside the game window
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => {
    const ok = url.startsWith(ORIGIN + '/') || url === ORIGIN || url.startsWith(require('node:url').pathToFileURL(path.join(__dirname, 'connecting.html')).href);
    if (!ok) { e.preventDefault(); if (/^https:\/\//.test(url)) shell.openExternal(url); }
  });
  // F11 full screen, F5 / Ctrl+R reload, Ctrl+Shift+I developer tools
  win.webContents.on('before-input-event', (e, i) => {
    if (i.type !== 'keyDown') return;
    if (i.key === 'F11') { win.setFullScreen(!win.isFullScreen()); e.preventDefault(); }
    else if (i.key === 'F5' || (i.control && i.key.toLowerCase() === 'r')) { win.webContents.reload(); e.preventDefault(); }
    else if (i.control && i.shift && i.key.toLowerCase() === 'i') { win.webContents.toggleDevTools(); e.preventDefault(); }
  });
  // the game page failed to load (no internet, server asleep): back to the connecting screen
  win.webContents.on('did-fail-load', (e, code, desc, url, isMain) => {
    if (isMain && url.startsWith(ORIGIN)) showConnecting('Could not reach the game server.');
  });
  showConnecting();
}

// Steam build: the page and its files come from inside the program, at the same address as on the server, so sign-in and
// saves work the same. Anything that isn't one of the packed files goes to the server as usual.
function serveGame(ses) {
  const dir = path.join(__dirname, 'steam-game'), list = JSON.parse(fs.readFileSync(path.join(dir, 'files.json'), 'utf8'));
  ses.protocol.handle(ORIGIN.split(':')[0], async req => {
    const u = new URL(req.url), f = u.origin === ORIGIN && req.method === 'GET' && Object.hasOwn(list, u.pathname) ? list[u.pathname] : null;
    if (!f) return ses.fetch(req, { bypassCustomProtocolHandlers: true });
    return new Response(await fs.promises.readFile(path.join(dir, f[0])), { headers: { 'Content-Type': f[1], 'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "frame-ancestors 'none'" } });
  });
}

function showConnecting(msg) {
  win.loadFile(path.join(__dirname, 'connecting.html'), { query: { server: SERVER, msg: msg || '' } });
}

// the connecting screen asks the server if it's awake (free hosts sleep and take up to a minute to wake)
ipcMain.handle('bb:ping', async () => {
  try {
    const r = await fetch(SERVER + '/health', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    return r.ok;
  } catch { return false; }
});
ipcMain.handle('bb:play', () => { if (win) win.loadURL(SERVER + '/'); });
ipcMain.handle('bb:version', () => app.getVersion());

// Discord "now playing": only the game server's own page may set it, and only through the fixed fields in discord.js.
// It stays off until config.json has the Discord application's id (a public id, not a secret).
const { createPresence } = require('./discord');
const presence = createPresence({ clientId: process.env.BULLSEYE_DISCORD_ID || CONFIG.discordClientId || '', site: SERVER + '/',
  pipe: process.env.BULLSEYE_DISCORD_PIPE || '', log: (...a) => console.log(...a) });
const fromGame = e => { try { return new URL(e.senderFrame.url).origin === ORIGIN; } catch { return false; } };
ipcMain.on('bb:presence', (e, a) => { if (fromGame(e)) presence.set(a); });
ipcMain.on('bb:presence-off', e => { if (fromGame(e)) presence.clear(); });
ipcMain.handle('bb:presence-on', e => fromGame(e) && !!(process.env.BULLSEYE_DISCORD_ID || CONFIG.discordClientId));
app.on('before-quit', () => presence.stop());

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.whenReady().then(() => {
  createWindow();
  // program updates from GitHub Releases (only in the installed program, not in the Steam build)
  if (app.isPackaged && !STEAM) {
    try {
      const { autoUpdater } = require('electron-updater');
      autoUpdater.checkForUpdatesAndNotify().catch(() => {});
    } catch { /* updater missing */ }
  }
});
app.on('window-all-closed', () => app.quit());
