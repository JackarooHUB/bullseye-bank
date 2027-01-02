'use strict';
// Bullseye bank game server.
// - Serves the game itself at "/", so the desktop program and browsers always get the latest build.
// - Gives the game the same database / account / live-room services it uses on claude.ai, over one WebSocket.
// - Every write is checked here: players can only write their own records, names go through the
//   name filter, scores come from rounds the server replays (rounds.js), and connections, messages and
//   requests are limited (limits.js).
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { WebSocketServer } = require('ws');
const { openStore } = require('./store');
const { createWallets } = require('./wallet');
const { createTables } = require('./table');
const { createWheel } = require('./wheel');
const { createRocket } = require('./rocket');
const { createNine } = require('./nine');
const { createCrews } = require('./crews');
const { createTourney } = require('./tourney');
const { createWatch } = require('./watch');
const { createAccounts, okSecret } = require('./account');
const { createAlerts } = require('./alerts');
const { createLimits } = require('./limits');
const limits = createLimits();
let alerts = null;
const alertSoon = (k, m, w) => { if (alerts) alerts.add(k, m, w); };

const PORT = Number(process.env.PORT) || 8080;
const GAME_FILE = path.resolve(process.env.GAME_FILE || path.join(__dirname, '..', 'game', 'index.html'));
// The admin panel is only for the owner's own account(s). An account ID is a one-way hash of a random key that
// never leaves the owner's device, so listing it here doesn't let anyone else sign in as it.
const OWNER_IDS = ['u_09ef90b20cc39746dd8790b1'];
const ADMINS = new Set([...OWNER_IDS, ...(process.env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean)]);
const BANNED = new Set((process.env.BANNED_IDS || '').split(',').map(s => s.trim()).filter(Boolean));
const MAX_MSG = 600 * 1024;   // biggest single message (a full save)
const MAX_SAVE = 500 * 1024;  // biggest save
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- the game page ----------
let GAME = { html: '', etag: '', version: '' };
let wallets = null, accounts = null;
let NF = null;
function loadGame() {
  let html = fs.readFileSync(GAME_FILE, 'utf8');
  // the game's own name filter, so the server applies exactly the same rules
  const a = html.indexOf('const NF=(()=>{');
  const endMark = "tidy:v=>String(v||'').replace(/\\s+/g,' ').trim()}})();";
  const b = html.indexOf(endMark, a);
  if (a < 0 || b < 0) throw new Error('name filter not found in the game file');
  NF = vm.runInNewContext(html.slice(a, b + endMark.length) + ';NF', { atob: s => Buffer.from(s, 'base64').toString('binary') });
  // three.js from this server instead of a CDN, and the network layer before the game's own script
  html = html.replace(/src="https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/three\.js\/r128\/three\.min\.js"/, 'src="/three.min.js"');
  // the game's fonts from this server too
  html = html.replace(/<link[^>]+fonts\.(?:googleapis|gstatic)\.com[^>]*>\s*/g, '').replace(/<head>/i, '<head>\n<link rel="preload" href="/fonts/orbitron-700.woff2" as="font" type="font/woff2" crossorigin>\n<link rel="stylesheet" href="/fonts/fonts.css">');
  html = html.replace(/<head>/i, '<head>\n<script src="/net.js"></script>');
  // wording written for claude.ai, reworded for the standalone game
  html = html.split('your Claude account').join('your Bullseye account')
    .split('a Claude account').join('a Bullseye account')
    .split('Tell Claude what this says').join('Send this to the person who runs the game server')
    .split(' (check for a permission prompt from Claude)').join('');
  const version = crypto.createHash('sha256').update(html).digest('hex').slice(0, 12);
  GAME = { html, etag: '"' + version + '"', version, raw: fs.readFileSync(GAME_FILE, 'utf8') };
  if (wallets) try { wallets.reload(GAME.raw); } catch (e) { log('[wallet] rules reload failed:', e.message); }
  log('[game] loaded build', version, '(' + Math.round(html.length / 1024) + ' KB)');
}
// Text is compressed here, once per version, so hosting that counts traffic counts the small size.
const zlib = require('zlib');
const packed = new Map();
function pack(tag, text) {   // the compressed copy, or null until it's ready (then the plain one is sent)
  if (!packed.has(tag)) {
    packed.set(tag, null);
    const q = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_LGWIN]: 22 } };
    zlib.brotliCompress(text, q, (e, b) => { if (!e) packed.set(tag, b); if (packed.size > 12) packed.delete(packed.keys().next().value); });
  }
  return packed.get(tag);
}
function sendTextFile(req, res, text, tag, head) {
  if (req.headers['if-none-match'] === tag || req.headers['if-none-match'] === 'W/' + tag) { res.writeHead(304, { ETag: tag, ...head }); return res.end(); }
  const small = /\bbr\b/.test(req.headers['accept-encoding'] || '') && pack(tag, text);
  res.writeHead(200, { ...head, ETag: tag, Vary: 'Accept-Encoding', ...(small ? { 'Content-Encoding': 'br', 'Content-Length': small.length } : {}) });
  res.end(req.method === 'HEAD' ? undefined : small || text);
}
loadGame();
pack(GAME.etag, GAME.html);
fs.watchFile(GAME_FILE, { interval: 2000 }, () => { try { loadGame(); } catch (e) { log('[game] reload failed:', e.message); } });

const STATIC = {
  '/net.js': { file: path.join(__dirname, 'public', 'net.js'), type: 'text/javascript; charset=utf-8' },
  '/three.min.js': { file: path.join(__dirname, 'public', 'three.min.js'), type: 'text/javascript; charset=utf-8', cache: 'public, max-age=604800' },
  '/fonts/fonts.css': { file: path.join(__dirname, 'public', 'fonts', 'fonts.css'), type: 'text/css; charset=utf-8', cache: 'public, max-age=86400' },
  ...Object.fromEntries(['orbitron-700', 'orbitron-900', 'chakra-petch-400', 'chakra-petch-600', 'chakra-petch-700', 'chakra-petch-400-ext', 'chakra-petch-600-ext', 'chakra-petch-700-ext']
    .map(n => ['/fonts/' + n + '.woff2', { file: path.join(__dirname, 'public', 'fonts', n + '.woff2'), type: 'font/woff2', cache: 'public, max-age=31536000, immutable' }])),
  ...Object.fromEntries(fs.readdirSync(path.join(__dirname, 'public', 'snd')).filter(f => f.endsWith('.ogg'))
    .map(f => ['/snd/' + f, { file: path.join(__dirname, 'public', 'snd', f), type: 'audio/ogg', cache: 'public, max-age=31536000, immutable' }])),
  '/favicon.ico': { file: path.join(__dirname, 'public', 'icon.png'), type: 'image/png', cache: 'public, max-age=86400' },   // browsers ask for it by this name
  '/icon.png': { file: path.join(__dirname, 'public', 'icon.png'), type: 'image/png', cache: 'public, max-age=86400' },
};

for (const st of Object.values(STATIC)) if (/^text/.test(st.type)) { st.text = fs.readFileSync(st.file); st.tag = '"' + crypto.createHash('sha256').update(st.text).digest('hex').slice(0, 12) + '"'; pack(st.tag, st.text); }

// Ends a connection. Render's proxy doesn't pass a close from this side on to the player, so the page is told in a normal
// message first and hangs up itself; whatever is still open a few seconds later is cut.
function hangUp(ws, code, why) {
  if (ws.bye) return; ws.bye = 1;
  try { ws.send(JSON.stringify({ t: 'bye', code, why })); } catch { /* closed */ }
  setTimeout(() => { try { ws.close(code, why); } catch { /* closed */ } }, 1500).unref();
  setTimeout(() => ws.terminate(), 5000).unref();
}
// how visitor addresses reach this server (the kind of header only, never the address)
const addrKind = r => [process.env.RENDER ? 'render' : 'own', ...['cf-connecting-ip', 'true-client-ip'].filter(h => r.headers[h]), 'xff' + String(r.headers['x-forwarded-for'] || '').split(',').filter(Boolean).length].join(' ');
let wsKind = '';
const server = http.createServer((req, res) => {
  let url; try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400); return res.end(); }
  const sec = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "frame-ancestors 'none'" };
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  if (url.pathname !== '/health' && !limits.http(limits.ipOf(req))) { res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '60' }); return res.end('Too many requests. Try again in a minute.'); }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    return sendTextFile(req, res, GAME.html, GAME.etag, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ...sec });
  }
  if (url.pathname === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, build: GAME.version, players: conns.size, addr: addrKind(req), ws: wsKind, v: 4 })); }
  if (url.pathname === '/version') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' }); return res.end(JSON.stringify({ build: GAME.version })); }
  const st = STATIC[url.pathname];
  if (st && fs.existsSync(st.file)) {
    if (/^text/.test(st.type)) {
      return sendTextFile(req, res, st.text, st.tag, { 'Content-Type': st.type, 'Cache-Control': st.cache || 'no-cache', ...sec });
    }
    res.writeHead(200, { 'Content-Type': st.type, 'Cache-Control': st.cache || 'no-cache', ...sec });
    return fs.createReadStream(st.file).pipe(res);
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});
// a visitor that opens a request and never finishes it is dropped
server.headersTimeout = 15000; server.requestTimeout = 20000; server.maxHeadersCount = 60;

// ---------- checks on what players write ----------
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
const isNum = (v, max) => { const n = num(v); return n >= 0 && n <= max; };
const shortStr = (v, max = 40) => v == null || (typeof v === 'string' && v.length <= max);
const jsonSize = v => Buffer.byteLength(JSON.stringify(v));
const cleanName = v => { const s = String(v || '').replace(/[\p{C}]/gu, '').trim().slice(0, 16); return !s || NF.bad(s) ? 'Operator' : s; };

// The page chooses only how its row looks: name, avatar and title (ones the player really has) and pinned achievements.
// Every number on a board comes from the server's own records of rounds it replayed (wallet.js, rounds.js).
function look(d, uid) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return 'bad_record';
  if (jsonSize(d) > 4096) return 'too_big';
  if (typeof d.name !== 'string' || d.name.length > 16) return 'bad_name';
  if (d.name !== 'Operator' && NF.check(d.name)) return 'name_not_allowed';
  for (const k of ['av', 'title']) if (!shortStr(d[k])) return 'bad_text:' + k;
  if (d.pins != null && (!Array.isArray(d.pins) || d.pins.length > 3 || d.pins.some(p => !shortStr(p, 30)))) return 'bad_pins';
  const o = { name: d.name }; if (d.pins != null) o.pins = d.pins;
  for (const k of ['av', 'title']) o[k] = wallets.wears(uid, k, d[k]);
  // the profile banner is newer than the other two, so pages that don't send one are fine
  if (shortStr(d.bn)) o.bn = wallets.wears(uid, 'bn', d.bn);
  return o;
}
const rowLB = (uid, d) => { const o = look(d, uid); return typeof o === 'string' ? o : Object.assign(o, wallets.lbOf(uid, d.xp), { v: 2, ts: Date.now() }); };
function rowDC(uid, d) {
  const o = look(d, uid), q = wallets.dcOf(uid); if (typeof o === 'string') return o;
  if (!q || !(q.best > 0) || d.day !== q.day) return 'no_checked_score';
  const n = wallets.lbOf(uid, 0);
  return Object.assign(o, { day: q.day, score: q.best, mode: shortStr(d.mode) ? d.mode : '', rr: n.rr, peak: n.peak, games: n.games, ts: Date.now() });
}
// a better daily score goes on the board at once, with the look of the player's leaderboard row
function dailyBest(uid) {
  const lb = store.get('lb/' + uid), d = lb ? lb.data : { name: nameOf(uid) || 'Operator' }, q = wallets.dcOf(uid), r = rowDC(uid, Object.assign({}, d, { day: q && q.day }));
  if (typeof r !== 'string') { store.set('dc/' + uid, r); touched('dc'); }
}
// Boards from before rounds were replayed: ranks and totals carry over, the drill bests nobody could check are cleared
// (a copy is kept in sys/lb-old), and so are daily scores from before.
function cleanBoards() {
  if (store.get('sys/boards-v2')) return;
  const old = {};
  for (const x of store.list('lb')) { old[x.id] = x.data; wallets.lbOf(x.id, x.data.xp); store.set('lb/' + x.id, Object.assign(look(x.data, x.id).name ? look(x.data, x.id) : { name: 'Operator' }, wallets.lbOf(x.id, x.data.xp), { v: 2, ts: x.data.ts || 0 })); }
  for (const x of store.list('dc')) store.delete('dc/' + x.id);
  store.set('sys/lb-old', { at: Date.now(), rows: old }); store.set('sys/boards-v2', { at: Date.now() });
  log('[boards] moved', Object.keys(old).length, 'players to checked scores');
}
function checkSave(d, uid) {
  if (!d || typeof d !== 'object' || typeof d.json !== 'string') return 'bad_save';
  if (Buffer.byteLength(d.json) > MAX_SAVE) return 'save_too_big';
  let s;
  try { s = JSON.parse(d.json); } catch { return 'bad_save'; }
  if (!s || typeof s !== 'object') return 'bad_save';
  if (s.coins != null && !isNum(s.coins, 1e12)) return 'impossible_coins';
  if (s.cos && s.cos.name && s.cos.name !== 'Operator' && NF.bad(String(s.cos.name))) return 'name_not_allowed';
  return '';
}

// paths players may read and write: their own private save, and their own row on each board
function access(p, uid) {
  if (typeof p !== 'string' || p.length > 200 || /\/\/|^\/|\/$/.test(p)) return null;
  const s = p.split('/');
  // one save per player: other names under a player's folder would let anyone fill the database
  if (s[0] === 'data' && s[1] === 'users' && s.length === 4 && (s[3] === 'save' || s[3] === 'wallet')) return { read: s[2] === uid, write: s[2] === uid && s[3] === 'save', kind: 'save' };
  if ((s[0] === 'lb' || s[0] === 'dc') && s.length === 2) return { read: true, write: s[1] === uid, kind: s[0] };
  return null;
}
const COLLS = new Set(['lb', 'dc']);

// ---------- live subscriptions to a board ----------
const subs = new Map(); // collection -> Set of {conn, id, q}
function runQuery(q) {
  let docs = store.list(q.c);
  if (q.w) docs = docs.filter(d => d.data[q.w[0]] === q.w[1]);
  if (q.o) { const f = q.o[0], dir = q.o[1] === 'asc' ? 1 : -1; docs.sort((a, b) => ((Number(a.data[f]) || 0) - (Number(b.data[f]) || 0)) * dir); }
  return docs.slice(0, Math.min(500, q.l || 500));
}
const dirty = new Set();
let flushT = null;
function touched(coll) {
  dirty.add(coll);
  if (!flushT) flushT = setTimeout(() => {
    flushT = null;
    for (const c of dirty) {
      const made = new Map();
      for (const s of subs.get(c) || []) {
        const k = JSON.stringify(s.q); if (!made.has(k)) made.set(k, JSON.stringify(runQuery(s.q)));
        const text = made.get(k); if (s.sent === text) continue;   // nothing this page shows has changed
        s.sent = text; sendText(s.conn, '{"t":"snap","sub":' + JSON.stringify(s.id) + ',"docs":' + text + '}');
      }
    }
    dirty.clear();
  }, Math.min(15000, 250 + conns.size * 50));   // the more people watching, the less often a board is resent
}

// ---------- live rooms (who's online, duel invites, duel scores) ----------
const rooms = new Map(); // name -> Map(peerId -> conn)
const roomOk = n => n === '' || /^duel-[A-Za-z0-9_-]{4,48}$/.test(n);
function peersOf(name) {
  const r = rooms.get(name);
  return r ? [...r.entries()].map(([peer, c]) => ({ peer, by: c.uid, presence: c.rooms.get(name).presence })) : [];
}
const peerT = new Map();
function peersChanged(name) {
  if (peerT.has(name)) return;
  peerT.set(name, setTimeout(() => {
    peerT.delete(name);
    const r = rooms.get(name);
    if (!r) return;
    // someone new to the room gets the whole list; everyone else only hears who changed or left
    const nm = JSON.stringify(name), was = r.sent || new Map(), is = new Map(peersOf(name).map(p => [p.peer, JSON.stringify(p)]));
    const up = [...is].filter(([k, v]) => was.get(k) !== v).map(x => x[1]), gone = [...was.keys()].filter(k => !is.has(k));
    r.sent = is;
    const full = '"peers":[' + [...is.values()].join(',') + ']}', part = '"up":[' + up.join(',') + '],"gone":' + JSON.stringify(gone) + '}';
    for (const [peer, c] of r) {
      const mine = c.rooms.get(name); if (!mine) continue;
      if (mine.synced && c.v >= 2) { if (up.length || gone.length) sendText(c, '{"t":"pd","room":' + nm + ',' + part); }
      else { mine.synced = 1; sendText(c, '{"t":"peers","room":' + nm + ',"you":"' + peer + '",' + full); }
    }
  }, Math.min(3000, 60 + Math.max(0, (rooms.get(name)?.size || 0) - 4) * 15)));   // duels stay instant; a busy lobby is sent less often
}
function leaveRoom(c, name) {
  const mine = c.rooms.get(name);
  if (!mine) return;
  c.rooms.delete(name);
  const r = rooms.get(name);
  if (r) { r.delete(mine.peer); if (!r.size) rooms.delete(name); else peersChanged(name); }
}
function cleanPresence(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p) || jsonSize(p) > 2048) return null;
  const o = {};
  for (const [k, v] of Object.entries(p)) {
    if (k.length > 20) continue;
    if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) o[k] = v;
    else if (typeof v === 'string') o[k] = v.slice(0, 40);
  }
  if ('name' in o) o.name = cleanName(o.name);
  return o;
}

// ---------- connections ----------
const conns = new Set();
function sendText(c, x) {
  if (c.ws.readyState !== 1) return;
  // a page that stopped reading would pile messages up in memory until the server ran out
  if (c.ws.bufferedAmount > 6e6) { c.ws.terminate(); return; }
  c.ws.send(x);
}
const send = (c, m) => sendText(c, JSON.stringify(m));
const reply = (c, id, ok, data) => send(c, ok ? { t: 'res', id, ok: true, data } : { t: 'res', id, ok: false, err: data });

function handle(c, m) {
  if (!m || typeof m !== 'object') return;
  if (m.t === 'hello') {
    if (c.uid) return;
    if (!okSecret(m.secret)) return hangUp(c.ws, 4001, 'bad key');
    const who = accounts.resolve(m.secret);
    if (who.out) { send(c, { t: 'signedout' }); return hangUp(c.ws, 4005, 'signed out'); }
    c.uid = who.uid; c.kh = who.kh; c.v = Number(m.v) || 1;
    if (BANNED.has(c.uid) || bans().includes(c.uid)) { send(c, { t: 'banned' }); return hangUp(c.ws, 4003, 'banned'); }
    if (!store.get('data/users/' + c.uid + '/wallet') && !limits.newAccount(c.ip)) { c.uid = null; return hangUp(c.ws, 4008, 'too many new accounts'); }
    clearTimeout(c.helloT);
    c.admin = ADMINS.has(c.uid);
    log('[join]', c.uid, c.admin ? '(admin)' : '', 'online:', conns.size);
    // One account open on two computers: the page opened last keeps saving, the other stops so it can't overwrite it.
    // A page that only reconnected never takes over from one that is in use.
    c.passive = !!m.passive;
    if (!c.passive) for (const x of conns) if (x !== c && x.uid === c.uid && x.kh !== c.kh && !x.passive) {
      const y = m.again ? c : x; y.passive = true;
      if (y === c) break;
      send(y, { t: 'push', k: 'elsewhere' });
    }
    send(c, { t: 'welcome', uid: c.uid, admin: c.admin, build: GAME.version });
    if (c.passive && !m.passive) send(c, { t: 'push', k: 'elsewhere' });
    return;
  }
  if (!c.uid) return;
  const id = m.id;
  const a = m.a || {};
  switch (m.t) {
    case 'get': {
      const r = access(a.p, c.uid);
      if (!r || !r.read) return reply(c, id, false, 'not_permitted');
      const v = store.get(a.p);
      return reply(c, id, true, v ? { exists: true, data: v.data } : { exists: false });
    }
    case 'set': case 'update': case 'del': {
      const r = access(a.p, c.uid);
      const adminDel = m.t === 'del' && c.admin && r && r.kind !== 'save';
      if (!r || !(r.write || adminDel)) return reply(c, id, false, 'not_permitted');
      if (m.t === 'del') { store.delete(a.p); if (r.kind !== 'save') touched(r.kind); return reply(c, id, true); }
      if (r.kind === 'save' && c.passive) return reply(c, id, false, 'elsewhere');
      const prev = store.get(a.p);
      let d = m.t === 'update' ? { ...(prev ? prev.data : {}), ...(a.d || {}) } : a.d, why;
      if (r.kind === 'save') why = checkSave(d, c.uid);
      else {
        const row = (r.kind === 'lb' ? rowLB : rowDC)(c.uid, d);
        if (typeof row === 'string') why = row;
        else { if (prev && JSON.stringify({ ...prev.data, ts: 0 }) === JSON.stringify({ ...row, ts: 0 })) return reply(c, id, true); d = row; }   // the same row again: nothing to save or send
      }
      if (why) { log('[refused]', c.uid, a.p, why); return reply(c, id, false, 'invalid:' + why); }
      // a save's coins, upgrades and jackpot always come from the server wallet, whatever the page sent
      if (r.kind === 'save' && a.p.endsWith('/save')) d.json = wallets.patchSave(c.uid, d.json);
      store.set(a.p, d);
      if (r.kind !== 'save') touched(r.kind);
      return reply(c, id, true);
    }
    case 'sub': {
      const q = a.q || {};
      if (!COLLS.has(q.c) || typeof a.sub !== 'string' || a.sub.length > 40) return reply(c, id, false, 'not_permitted');
      // subscribing again under the same name replaces the old one (it used to pile up and get every update twice)
      const old = c.subs.get(a.sub);
      if (old) { c.subs.delete(a.sub); subs.get(old.q.c)?.delete(old); }
      if (c.subs.size >= 20) return reply(c, id, false, 'not_permitted');
      const qq = { c: q.c, l: Math.min(500, Math.max(1, Number(q.l) || 500)) };
      if (Array.isArray(q.w) && typeof q.w[0] === 'string' && q.w[0].length < 30) qq.w = [q.w[0], q.w[1]];
      if (Array.isArray(q.o) && typeof q.o[0] === 'string' && q.o[0].length < 30) qq.o = [q.o[0], q.o[1] === 'asc' ? 'asc' : 'desc'];
      const s = { conn: c, id: a.sub, q: qq };
      c.subs.set(a.sub, s);
      if (!subs.has(qq.c)) subs.set(qq.c, new Set());
      subs.get(qq.c).add(s);
      reply(c, id, true);
      return send(c, { t: 'snap', sub: a.sub, docs: runQuery(qq) });
    }
    case 'unsub': {
      const s = c.subs.get(a.sub);
      if (s) { c.subs.delete(a.sub); subs.get(s.q.c)?.delete(s); }
      return reply(c, id, true);
    }
    case 'join': {
      const n = a.room;
      if (typeof n !== 'string' || !roomOk(n)) return reply(c, id, false, 'bad_room');
      if (!c.rooms.has(n)) {
        if (c.rooms.size >= 4) return reply(c, id, false, 'too_many_rooms');
        // one tag per connection in every room, so a player who invites you from the lobby is the same player in the duel room
        const peer = c.peer || (c.peer = 'p' + crypto.randomBytes(6).toString('hex'));
        c.rooms.set(n, { peer, presence: {} });
        if (!rooms.has(n)) rooms.set(n, new Map());
        rooms.get(n).set(peer, c);
      }
      c.rooms.get(n).synced = 0;
      peersChanged(n);
      return reply(c, id, true, { peer: c.rooms.get(n).peer });
    }
    case 'w': {
      // wallet: casino bets, round payouts, rewards, purchases. Each player's requests run one at a time.
      c.wq = (c.wq || Promise.resolve()).then(() => {
        try { reply(c, id, true, wallets.handle(c, String(a.op || ''), a)); }
        catch (e) { if (e.code) reply(c, id, false, e.code); else { log('[wallet error]', e.stack || e.message); alertSoon('Casino or wallet error', e.message, String(e.stack || '').split('\n')[1]); reply(c, id, false, 'server_error'); } }
      });
      return;
    }
    case 'acct': {
      // recovery codes and linked computers
      const op = String(a.op || '');
      accounts.handle(c, op, a).then(r => { if (op !== 'status') log('[account]', op, c.uid, op === 'restore' ? '-> ' + r.uid : ''); reply(c, id, true, r); },
        e => { if (!e.code || !/^[a-z_]+$/.test(e.code)) { log('[account error]', e.stack || e.message); alertSoon('Account error', e.message, String(e.stack || '').split('\n')[1]); return reply(c, id, false, 'server_error'); } if (op === 'restore') log('[account refused]', c.uid, e.code); reply(c, id, false, e.code); });
      return;
    }
    case 'leave': leaveRoom(c, a.room); return reply(c, id, true);
    case 'presence': {
      const mine = c.rooms.get(a.room);
      const p = cleanPresence(a.patch);
      if (!mine || !p) return reply(c, id, false, 'bad_presence');
      for (const [k, v] of Object.entries(p)) { if (v === null) delete mine.presence[k]; else mine.presence[k] = v; }
      peersChanged(a.room);
      return reply(c, id, true);
    }
    case 'emit': {
      const mine = c.rooms.get(a.room);
      if (!mine || typeof a.topic !== 'string' || a.topic.length > 20) return reply(c, id, false, 'not_permitted');
      if (jsonSize(a.data ?? null) > 2048) return reply(c, id, false, 'too_big');
      const now = Date.now();
      c.emits = c.emits.filter(t => now - t < 5000);
      if (c.emits.length >= 25) return reply(c, id, false, 'slow_down');
      c.emits.push(now);
      const r = rooms.get(a.room);
      const ev = { t: 'ev', room: a.room, topic: a.topic, data: a.data ?? null, peer: mine.peer, by: c.uid };
      // a message addressed to one player goes only to them; one addressed to a list (party chat, up to 8) only to those
      const dto = a.data && typeof a.data === 'object' ? a.data.to : null;
      if (typeof dto === 'string') { const to = r.get(dto); if (to) send(to, ev); }
      else if (Array.isArray(dto)) { if (dto.length > 8) return reply(c, id, false, 'too_many'); for (const p of new Set(dto)) { const o = typeof p === 'string' && r.get(p); if (o && o !== c) send(o, ev); } }
      else for (const [, o] of r) if (o !== c) send(o, ev);
      return reply(c, id, true);
    }
    case 'oops': {
      // an error on a player's page: at most 5 from one connection
      if ((c.oops = (c.oops || 0) + 1) <= 5) alertSoon('Page error', a.m, String(a.w || '').slice(0, 300) + ' · build ' + String(a.b || '').slice(0, 12));
      return reply(c, id, true);
    }
    case 'chat': {
      try { return reply(c, id, true, chatPublic(c, a)); }
      catch (e) { if (e.code) return reply(c, id, false, e.code); log('[chat error]', e.stack || e.message); alertSoon('Chat error', e.message, String(e.stack || '').split('\n')[1]); return reply(c, id, false, 'server_error'); }
    }
    case 'soc': {
      // profiles and the activity feed: read-only, open to every signed-in player
      if (a.op === 'feed') return reply(c, id, true, { list: FEED });
      if (a.op === 'prof') { const u = String(a.uid || ''); if (!UIDRE.test(u)) return reply(c, id, false, 'bad_id'); const p = profileOf(u); return p ? reply(c, id, true, p) : reply(c, id, false, 'no_player'); }
      return reply(c, id, false, 'unknown');
    }
    case 'tbl': {
      // public blackjack tables: the server deals, the page only sends choices
      // live roulette ('wheel') and live Crash ('rocket') share the tables channel; the lobby lists all of them
      try {
        if (a.op === 'list') return reply(c, id, true, Object.assign(tables.handle(c, a), { wheel: wheel.lobby(), rocket: rocket.lobby(), nine: nine.lobby(), tour: tour.lobby() }));
        return reply(c, id, true, (a.id === 'wheel' ? wheel : a.id === 'rocket' ? rocket : a.id === 'nine' ? nine : tables).handle(c, a));
      }
      catch (e) { if (e.code) return reply(c, id, false, e.code); log('[table error]', e.stack || e.message); alertSoon('Live table error', e.message, String(e.stack || '').split('\n')[1]); return reply(c, id, false, 'server_error'); }
    }
    // crews, the daily casino tournament, and watching duels
    case 'crew': case 'tour': case 'dw': {
      try { return reply(c, id, true, (m.t === 'crew' ? crews : m.t === 'tour' ? tour : watch).handle(c, a)); }
      catch (e) { if (e.code) return reply(c, id, false, e.code); log('[' + m.t + ' error]', e.stack || e.message); alertSoon('Server error', e.message, String(e.stack || '').split('\n')[1]); return reply(c, id, false, 'server_error'); }
    }
    case 'adm': {
      // every admin request is checked here against the owner list, whatever the page shows
      if (!c.admin) { log('[admin refused]', c.uid, String(a.op || '').slice(0, 20)); return reply(c, id, false, 'not_permitted'); }
      try { const r = admin(c, String(a.op || ''), a); log('[admin]', c.uid, a.op, a.uid || ''); return reply(c, id, true, r); }
      catch (e) { return reply(c, id, false, e.code || 'server_error'); }
    }
    default: return reply(c, id, false, 'unknown');
  }
}

// ---------- activity feed: big wins from everyone, newest first (kept in memory; a restart starts it fresh) ----------
const FEED = [];
function feedAdd(uid, e) {
  const x = { u: uid, n: nameOf(uid) || 'Operator', g: e.g, b: e.b, r: e.r, t: e.t }; if (e.jp) x.jp = 1;
  FEED.unshift(x); FEED.length = Math.min(FEED.length, 30);
  for (const c of conns) if (c.uid) send(c, { t: 'push', k: 'feed', e: x });
}
// a player's public profile: their leaderboard record plus what the wallet shows anyone (never coins or anything private)
function profileOf(u) {
  const lb = store.get('lb/' + u), d = lb ? lb.data : {}, pub = wallets.publicOf(u);
  if (!lb && !pub) return null;
  const keep = ['rr', 'peak', 'games', 'flick', 'track', 'grid', 'car', 'micro', 'multi', 'reflex', 'drift', 'orbit', 'sides', 'dart', 'fade', 'sweep', 'split', 'turn', 'achN', 'rounds', 'dw', 'dl', 'dr', 'drg', 'drw', 'drl', 'av', 'title', 'bn', 'pins', 'tr'];
  const o = { uid: u, name: nameOf(u) || 'Operator' };
  for (const k of keep) if (d[k] != null) o[k] = d[k];
  return Object.assign(o, pub || {});
}

// ---------- admin (owner only) ----------
const STARTED = Date.now();
const UIDRE = /^u_[0-9a-f]{24}$/;
const bans = () => { const d = store && store.get('sys/bans'); return d && Array.isArray(d.data.ids) ? d.data.ids : []; };
// the leaderboard name, or else the name in the player's save (pages show it escaped)
function nameOf(u) {
  const d = store.get('lb/' + u); if (d && typeof d.data.name === 'string') return cleanName(d.data.name);
  try { const sv = store.get('data/users/' + u + '/save'), n = sv && JSON.parse(sv.data.json).cos.name; if (typeof n === 'string') return cleanName(n); } catch { /* no save yet */ }
  return '';
}
// what a player is wearing: their save says which, and it only counts if they really have it
function worn(u) {
  let e = {}; try { const sv = store.get('data/users/' + u + '/save'); e = JSON.parse(sv.data.json).cos.eq || {}; } catch { /* no save yet */ }
  return e;
}
const avOf = u => wallets.wears(u, 'av', worn(u).av);
const clOf = u => wallets.wears(u, 'cl', worn(u).cl); // the win celebration the whole table sees
function admin(c, op, a) {
  const bad = code => { const e = new Error(code); e.code = code; throw e; };
  const who = () => { const u = String(a.uid || ''); if (!UIDRE.test(u)) bad('bad_id'); return u; };
  const name = nameOf;
  const online = new Set([...conns].map(x => x.uid).filter(Boolean));
  const kick = (u, code, why) => { for (const x of conns) if (x.uid === u) { try { x.ws.close(code, why); } catch { /* closed */ } } };
  switch (op) {
    case 'overview': {
      const ids = store.paths('data/users/').filter(p => p.endsWith('/wallet'));
      return { problems: alerts.list().length, online: online.size, players: ids.length, bans: bans().length, up: Date.now() - STARTED, build: GAME.version, store: store.kind };
    }
    case 'players': {
      const q = String(a.q || '').toLowerCase().slice(0, 40), bl = new Set(bans());
      const out = [];
      for (const p of store.paths('data/users/')) {
        if (!p.endsWith('/wallet')) continue;
        const u = p.split('/')[2], w = store.get(p).data, n = name(u);
        if (q && !u.includes(q) && !n.toLowerCase().includes(q)) continue;
        out.push({ uid: u, name: n, coins: w.coins, made: w.made || 0, on: online.has(u), ban: bl.has(u), me: u === c.uid });
      }
      out.sort((x, y) => (y.on - x.on) || (y.coins - x.coins));
      return { list: out.slice(0, 300), total: out.length };
    }
    case 'player': { const u = who(), v = wallets.adminView(u); if (!v) bad('no_player'); return Object.assign(v, { uid: u, name: name(u), on: online.has(u), ban: bans().includes(u), admin: ADMINS.has(u) }); }
    // chat moderation: remove a message everywhere, or mute a player for some minutes (0 lifts it)
    case 'chat.del': {
      const k = Math.floor(Number(a.mid)), i = CHAT.list.findIndex(m => m.id === k);
      if (i >= 0) CHAT.list.splice(i, 1);
      for (const x of conns) if (x.uid) send(x, { t: 'push', k: 'chatdel', id: k });
      return { removed: i >= 0 };
    }
    case 'chat.mute': {
      const u = who(), mins = Math.max(0, Math.min(10080, Math.floor(Number(a.mins) || 0))), m = { ...chatMutes() };
      if (mins) m[u] = Date.now() + mins * 60000; else delete m[u];
      for (const k of Object.keys(m)) if (m[k] < Date.now()) delete m[k];
      store.set('sys/mutes', { m });
      if (mins) { const gone = CHAT.list.filter(x => x.u === u).map(x => x.id); CHAT.list = CHAT.list.filter(x => x.u !== u); for (const k of gone) for (const x of conns) if (x.uid) send(x, { t: 'push', k: 'chatdel', id: k }); }
      return { muted: mins };
    }
    case 'coins': {
      const u = who(), add = Math.trunc(Number(a.add));
      if (!Number.isFinite(add) || add === 0 || Math.abs(add) > 1e6) bad('bad_amount');
      return { coins: wallets.adminCoins(u, add) };
    }
    case 'ban': {
      const u = who();
      if (ADMINS.has(u)) bad('cannot_ban_admin');
      const ids = bans(); if (!ids.includes(u)) store.set('sys/bans', { ids: ids.concat(u).slice(-5000) });
      wallets.week.resort(); tour.resort(); kick(u, 4003, 'banned'); return { ok: 1 };
    }
    case 'unban': { const u = who(); store.set('sys/bans', { ids: bans().filter(x => x !== u) }); wallets.week.resort(); tour.resort(); return { ok: 1 }; }
    case 'kick': { const u = who(); if (u === c.uid) bad('cannot_kick_self'); kick(u, 4004, 'kicked'); return { ok: 1 }; }
    case 'lbdel': { const u = who(); for (const k of ['lb', 'dc']) if (store.get(k + '/' + u)) { store.delete(k + '/' + u); touched(k); } wallets.week.drop(u); return { ok: 1 }; }
    case 'crew.del': { const ok = crews.remove(String(a.crew || '')); return { removed: ok }; }
    case 'problems': return { list: alerts.list(), discord: alerts.discord };
    case 'problems.clear': alerts.clear(); return { ok: 1 };
    case 'problems.test': alerts.add('Test alert', 'If you can read this, alerts work. Sent ' + new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC'); return { discord: alerts.discord };
    case 'announce': {
      const text = String(a.text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (!text) bad('empty');
      for (const x of conns) if (x.uid) send(x, { t: 'push', k: 'ann', text });
      return { sent: [...conns].filter(x => x.uid).length };
    }
    default: bad('unknown');
  }
}

let store, tables, wheel, rocket, nine, crews, tour, watch;
// ---------- chat: one public room for everyone online, and a room at each live table ----------
// Messages go through the same word filter as player names. Everyone gets 1 message every 1.5 s and 6 every 20 s;
// public chat needs level 2 (so a brand-new account can't spam it). The owner can delete a message or mute a player.
const QUICK = ['Nice!', 'Unlucky', 'GG', 'Good luck!', 'Wow!', 'Thanks!'];
const CHAT = { list: [], seq: 0 };
const chatMutes = () => { const d = store && store.get('sys/mutes'); return d && d.data && typeof d.data.m === 'object' ? d.data.m : {}; };
const chatClean = x => { let s = String(x || '').replace(/[\p{C}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 200); if (NF) s = NF.tidy(s).split(' ').map(w => (NF.bad(w) ? '✱'.repeat(Math.min(8, w.length)) : w)).join(' '); return s.trim(); };
const chat = {
  make(c, a, where) {
    const bad = code => { const e = new Error(code); e.code = code; throw e; };
    const now = Date.now(), until = chatMutes()[c.uid];
    if (until && until > now) bad('muted');
    c.said = (c.said || []).filter(t => now - t < 20000);
    if (c.said.length >= 6 || (c.said.length && now - c.said[c.said.length - 1] < 1500)) bad('slow_down');
    let x = '', e = -1;
    if (a.e != null) { e = Math.floor(Number(a.e)); if (!(e >= 0 && e < QUICK.length)) bad('bad_emote'); x = QUICK[e]; }
    else { x = chatClean(a.x); if (!x) bad('empty'); if (x === c.lastSaid && now - (c.said[c.said.length - 1] || 0) < 30000) bad('repeat'); }
    c.said.push(now); c.lastSaid = x;
    const m = { id: ++CHAT.seq, u: c.uid, n: nameOf(c.uid) || 'Operator', lv: wallets.levelOf(c.uid), x, t: now };
    if (e >= 0) m.e = e;
    return m;
  },
};
function chatPublic(c, a) {
  const op = String(a.op || '');
  if (op === 'hist') return { list: CHAT.list, quick: QUICK };
  if (op === 'say') {
    if (wallets.levelOf(c.uid) < 2) { const e = new Error('level_too_low'); e.code = 'level_too_low'; throw e; }
    const m = chat.make(c, a, 'pub');
    CHAT.list.push(m); if (CHAT.list.length > 60) CHAT.list.shift();
    for (const x of conns) if (x.uid) send(x, { t: 'push', k: 'chat', m });
    return { m };
  }
  const e = new Error('unknown'); e.code = 'unknown'; throw e;
}
// the last thing a crashing server does is save what it can and report itself; Render then starts it again
let dying = false;
async function crash(e) {
  if (dying) return; dying = true;
  log('[crash]', e && e.stack || e);
  setTimeout(() => process.exit(1), 9000).unref();
  try { if (alerts) await alerts.add('Server crashed', e && e.message || e, String(e && e.stack || '').split('\n')[1], true); await store?.flush(); await store?.sure('sys/run', { up: 0, at: Date.now() }); } catch { /* going down */ }
  process.exit(1);
}
process.on('uncaughtException', crash); process.on('unhandledRejection', crash);
(async () => {
  store = await openStore({ log });
  log('[store]', store.kind, '-', store.count(), 'records');
  alerts = createAlerts({ store, log, onNew: () => { for (const c of conns) if (c.admin) send(c, { t: 'push', k: 'problem' }); } });
  store.onTrouble((m, back) => alertSoon(back ? 'Database is back' : 'Database trouble', m));
  // a server that stopped properly says so on its way out; if this note is still here, it didn't
  const was = store.get('sys/run');
  if (was && was.data.up) alertSoon('Server stopped without warning', 'It was not shut down properly (crash, out of memory or a forced stop) and has started again.');
  store.set('sys/run', { up: 1, at: Date.now() });
  // the shared jackpot: everyone online sees the pot grow (every 3 s if it changed) and hears at once when someone wins it
  let jpSent = -1;
  function jpSend(st, won) { jpSent = st.v; for (const c of conns) if (c.uid) send(c, { t: 'push', k: 'jp', v: st.v, last: st.last, won: won ? { n: won.n, v: won.v } : undefined, mine: won && won.u === c.uid ? 1 : 0 }); }
  setInterval(() => { if (!wallets) return; const st = wallets.jpState(); if (st.v !== jpSent) jpSend(st); }, 3000).unref();
  wallets = createWallets({ store, html: GAME.raw, log, nameOf, onFeed: feedAdd, onDaily: dailyBest, onJp: jpSend, banned: u => BANNED.has(u) || bans().includes(u), onRank: () => touched('lb'), onPoints: (u, n) => crews && crews.points(u, n), crewOf: u => (crews ? crews.tagOf(u) : null), onDuel: (ev, ...x) => watch && watch[ev](...x), onLook: ok => { for (const c of conns) if (c.uid && ok(c.uid)) send(c, { t: 'push', k: 'rkq' }); }, onWeek: () => { touched('lb'); for (const c of conns) if (c.uid) send(c, { t: 'push', k: 'week' }); }, pushTo: (uid, m) => { for (const c of conns) if (c.uid === uid) send(c, m); } });
  const out = u => BANNED.has(u) || bans().includes(u);
  crews = createCrews({ store, wallets, send, conns, nameOf, chat, log, banned: out, card: wallets.card, bad: n => (NF ? NF.bad(n) : false) });
  tour = createTourney({ store, wallets, log, banned: out, card: wallets.card });
  watch = createWatch({ send, log, card: wallets.card });
  crews.week(); tour.cur();
  setInterval(() => { try { crews.week(); tour.cur(); watch.sweep(); } catch (e) { log('[clock]', e.stack || e.message); alertSoon('Crew or tournament trouble', e.message); } }, 15000).unref();
  cleanBoards(); wallets.shopMove(); wallets.jpPast();
  // closes the tournament week on time, even when nobody is playing it
  wallets.week.cur(); setInterval(() => { try { wallets.week.cur(); } catch (e) { log('[week]', e.stack || e.message); alertSoon('Tournament trouble', e.message); } }, 15000).unref();
  accounts = createAccounts({
    store,
    banned: u => BANNED.has(u) || bans().includes(u),
    onLinked: u => { for (const x of conns) if (x.uid === u) send(x, { t: 'push', k: 'newdev', at: Date.now() }); },
    onSignedOut: (u, hit) => { for (const x of conns) if (x.uid === u && hit(x.kh)) { send(x, { t: 'signedout' }); hangUp(x.ws, 4005, 'signed out'); } },
  });
  tables = createTables({ wallets, send, conns, nameOf, avOf, clOf, log, chat });
  wheel = createWheel({ wallets, send, conns, nameOf, log, chat });
  rocket = createRocket({ wallets, send, conns, nameOf, log, chat });
  nine = createNine({ wallets, send, nameOf, log, chat });
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_MSG });
  wss.on('connection', (ws, req) => {
    const ip = limits.ipOf(req), no = limits.enter(ip, conns.size); wsKind = addrKind(req) + ' ' + (limits.openOf(ip) || no);
    ws.on('error', () => {});
    if (no) return hangUp(ws, 4008, no);
    const c = { ws, uid: null, admin: false, subs: new Map(), rooms: new Map(), emits: [], bucket: 60, bytes: 3e6, drops: 0, ip, last: Date.now(), alive: true };
    conns.add(c);
    c.helloT = setTimeout(() => { if (!c.uid) hangUp(ws, 4008, 'no hello'); }, 15000);
    ws.on('pong', () => { c.alive = true; });
    ws.on('message', buf => {
      if (ws.bye) return;
      // at most ~30 messages a second, with short bursts allowed
      const now = Date.now();
      c.bucket = Math.min(120, c.bucket + (now - c.last) * 0.03);
      c.last = now;
      c.bytes = Math.min(3e6, c.bytes + (now - c.lastB || 0) * 200); c.lastB = now;   // about 200 KB a second
      // a page that keeps sending far too much is disconnected
      if (c.bucket < 1 || c.bytes < buf.length) { if (++c.drops === 400) hangUp(ws, 4008, 'too many messages'); return; }
      c.bucket -= 1; c.bytes -= buf.length;
      let m;
      try { m = JSON.parse(buf); } catch { return; }
      try { handle(c, m); } catch (e) { log('[error]', e.stack || e.message); alertSoon('Server error', e.message, String(e.stack || '').split('\n')[1]); if (m && m.id) reply(c, m.id, false, 'server_error'); }
    });
    ws.on('close', () => {
      conns.delete(c); limits.leave(ip); clearTimeout(c.helloT);
      for (const s of c.subs.values()) subs.get(s.q.c)?.delete(s);
      for (const n of [...c.rooms.keys()]) leaveRoom(c, n);
      if (tables) tables.drop(c);
      if (wheel) wheel.drop(c);
      if (rocket) rocket.drop(c);
      if (nine) nine.drop(c);
      if (watch) watch.drop(c);
    });
  });
  // drop connections that stopped answering
  setInterval(() => { for (const c of conns) { if (!c.alive) { c.ws.terminate(); continue; } c.alive = false; try { c.ws.ping(); } catch { /* closed */ } } }, 30000);
  server.listen(PORT, () => log('[ready] http://localhost:' + PORT));
})().catch(e => { console.error(e); process.exit(1); });

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { log('[stop]', sig); try { store?.set('sys/run', { up: 0, at: Date.now() }); await store?.flush(); await store?.close(); } catch { /* closing */ } process.exit(0); });
