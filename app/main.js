'use strict';
// Bullseye bank for Windows.
// The game itself comes from the game server every time it opens, so players always have the newest build.
// The program around it updates itself from GitHub Releases when a new installer is published.
const { app, BrowserWindow, shell, Menu, ipcMain, screen } = require('electron');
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

// ---------- full screen, and where the window was ----------
// The game opens in full screen at the desktop's own resolution (the monitor's mode is never changed), on the monitor it
// was last used on. window.json keeps how to open (full, window or last), whether it was full screen when it closed, the
// window's own size and place, and the monitor. Anything odd in the file, or a monitor that's gone, falls back safely.
const MIN = [960, 640], SIZE = [1440, 900], HOW = ['full', 'window', 'last'];
const stateFile = () => path.join(app.getPath('userData'), 'window.json');
const rect = r => r && typeof r === 'object' && ['x', 'y', 'width', 'height'].every(k => Number.isFinite(r[k]) && Math.abs(r[k]) < 1e5) && r.width > 0 && r.height > 0
  ? { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) } : null;
let place = { open: 'full', full: true, bounds: null, max: false, display: null, told: false }, htmlFull = false, saveT = 0;
function readPlace() {
  try {
    const p = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    if (!p || typeof p !== 'object') return;
    place = { open: HOW.includes(p.open) ? p.open : 'full', full: p.full !== false, bounds: rect(p.bounds), max: p.max === true,
      display: p.display && rect(p.display.bounds) ? { id: p.display.id, bounds: rect(p.display.bounds) } : null, told: p.told === true };
  } catch { /* first start, or an unreadable file */ }
}
function savePlace() {
  clearTimeout(saveT);
  if (!win || win.isDestroyed()) return;
  // the trainer's own full screen doesn't count: only the player's choice does
  if (!htmlFull) place.full = win.isFullScreen();
  if (!win.isMinimized()) {
    const d = screen.getDisplayMatching(win.getBounds());
    place.display = { id: d.id, bounds: d.bounds };
  }
  if (!win.isFullScreen()) { place.max = win.isMaximized(); place.bounds = win.getNormalBounds(); }
  try { fs.writeFileSync(stateFile() + '.tmp', JSON.stringify(place)); fs.renameSync(stateFile() + '.tmp', stateFile()); } catch { /* not worth stopping for */ }
}
const saveSoon = () => { clearTimeout(saveT); saveT = setTimeout(savePlace, 500); };
// the monitor the game belongs on: the saved one if it's still there, else the one holding most of the saved window, else the main one
const reach = (b, d) => { const a = d.workArea, w = Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x), top = b.y >= a.y - 10 && b.y < a.y + a.height - 60; return top && w > 200 ? w : 0; };
function homeDisplay() {
  const all = screen.getAllDisplays(), s = place.display, same = (a, b) => ['x', 'y', 'width', 'height'].every(k => a[k] === b[k]);
  return (s && (all.find(d => d.id === s.id) || all.find(d => same(d.bounds, s.bounds)))) || (place.bounds && all.find(d => reach(place.bounds, d))) || screen.getPrimaryDisplay();
}
// the window's size and place on that monitor: as it was if its title bar can still be reached, else centred
function windowBounds(d) {
  const a = d.workArea, b = place.bounds, w = Math.min(a.width, Math.max(MIN[0], b ? b.width : SIZE[0])), h = Math.min(a.height, Math.max(MIN[1], b ? b.height : SIZE[1]));
  if (b && reach(b, d)) return { x: b.x, y: b.y, width: w, height: h };
  return { x: Math.round(a.x + (a.width - w) / 2), y: Math.round(a.y + (a.height - h) / 2), width: w, height: h };
}
function setFull(on) {
  if (!win) return;
  place.full = on; // the player's own choice, also in the middle of a round (see savePlace)
  win.setFullScreen(on);
  if (!on) { const d = screen.getDisplayMatching(win.getBounds()); if (!win.isMaximized() && !reach(win.getBounds(), d)) win.setBounds(windowBounds(d)); }
  saveSoon();
}
// a monitor was unplugged or changed resolution: full screen must cover the one it's on now, and a window must be reachable
let refitT = 0;
function refit() {
  clearTimeout(refitT);
  refitT = setTimeout(() => {
    if (!win || win.isDestroyed() || win.isMinimized()) return;
    const b = win.getBounds(), d = screen.getDisplayMatching(b);
    if (win.isFullScreen()) { if (['x', 'y', 'width', 'height'].some(k => Math.abs(b[k] - d.bounds[k]) > 2)) { win.setFullScreen(false); win.setBounds(windowBounds(d)); win.setFullScreen(true); } }
    else if (!win.isMaximized() && !reach(b, d)) { place.bounds = b; win.setBounds(windowBounds(d)); }
  }, 400);
}
const screenState = () => ({ full: !!win && win.isFullScreen(), open: place.open });
const tellScreen = () => { if (win && !win.isDestroyed()) win.webContents.send('bb:screen', screenState()); };

function createWindow() {
  readPlace();
  const home = homeDisplay(), startFull = place.open === 'full' || (place.open === 'last' && place.full);
  win = new BrowserWindow({
    ...windowBounds(home), minWidth: MIN[0], minHeight: MIN[1],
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
  // full screen (or maximised) before the window is first shown, so no small window flashes up
  win.once('ready-to-show', () => {
    if (startFull) win.setFullScreen(true); else if (place.max) win.maximize();
    win.show();
  });
  win.webContents.on('enter-html-full-screen', () => { htmlFull = true; });
  win.webContents.on('leave-html-full-screen', () => { htmlFull = false; saveSoon(); });
  for (const ev of ['enter-full-screen', 'leave-full-screen']) win.on(ev, () => { setTimeout(tellScreen, 60); saveSoon(); }); // the event comes just before isFullScreen() changes
  for (const ev of ['moved', 'resized', 'maximize', 'unmaximize']) win.on(ev, saveSoon);
  win.on('close', savePlace);
  for (const ev of ['display-metrics-changed', 'display-removed', 'display-added']) screen.on(ev, refit);

  // links to other sites open in the normal browser, never inside the game window
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => {
    const ok = url.startsWith(ORIGIN + '/') || url === ORIGIN || url.startsWith(require('node:url').pathToFileURL(path.join(__dirname, 'connecting.html')).href);
    if (!ok) { e.preventDefault(); if (/^https:\/\//.test(url)) shell.openExternal(url); }
  });
  // F11 full screen, F5 / Ctrl+R reload, Ctrl+Shift+I developer tools
  win.webContents.on('before-input-event', (e, i) => {
    if (i.type !== 'keyDown') return;
    if (i.key === 'F11') { if (!i.isAutoRepeat) setFull(!win.isFullScreen()); e.preventDefault(); }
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
// full screen, minimise and exit buttons: only for the game's own page and the connecting screen
const fromApp = e => { try { return !e.senderFrame.parent && (fromGame(e) || e.senderFrame.url.startsWith(require('node:url').pathToFileURL(path.join(__dirname, 'connecting.html')).href)); } catch { return false; } };
ipcMain.handle('bb:screen-get', e => (fromApp(e) ? screenState() : null));
ipcMain.handle('bb:screen-full', (e, on) => { if (!fromApp(e)) return null; setFull(on === true); return screenState(); });
ipcMain.handle('bb:screen-open', (e, how) => { if (!fromApp(e) || !HOW.includes(how)) return null; place.open = how; savePlace(); return screenState(); });
ipcMain.handle('bb:screen-told', e => { if (!fromApp(e) || place.told || !win.isFullScreen()) return false; place.told = true; savePlace(); return true; });
ipcMain.on('bb:screen-min', e => { if (fromApp(e) && win) win.minimize(); });
ipcMain.on('bb:screen-exit', e => { if (fromApp(e) && win) win.close(); });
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
