// Bullseye bank network layer for the standalone game.
// Gives the game the same window.claude.use('db' | 'user' | 'room') services it has on claude.ai,
// backed by the Bullseye bank game server over one WebSocket that reconnects by itself.
(function () {
  'use strict';
  // ---- this player's key: made once and kept on this computer; the server turns it into the player id
  // on a local test server, ?as=name gives a tab its own test player so two players can be tried on one computer
  const AS = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && new URLSearchParams(location.search).get('as');
  const KEY = 'bullseye-player-key' + (AS ? '-' + String(AS).replace(/[^a-z0-9]/gi, '').slice(0, 12) : '');
  let secret = null;
  try { secret = localStorage.getItem(KEY); } catch (e) { /* storage blocked */ }
  if (!secret || secret.length < 32) {
    const b = new Uint8Array(32); crypto.getRandomValues(b);
    secret = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
    try { localStorage.setItem(KEY, secret); } catch (e) { /* storage blocked */ }
  }

  const WS_URL = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
  let ws = null, up = false, uid = null, admin = false, seq = 0, tries = 0;
  const pending = new Map();     // request id -> {resolve, reject, msg}
  const waiting = [];            // requests made while offline
  const subs = new Map();        // sub id -> {q, cb, err}
  const rooms = new Map();       // room name -> room state
  const welcomeWait = [];
  const connWatch = new Set();
  let build = null, stop = false, passive = false;
  let helloArgs = null;

  function connect() {
    try { ws = new WebSocket(WS_URL); } catch (e) { return retry(); }
    ws.onopen = () => { ws.send(JSON.stringify({ t: 'hello', v: 2, secret, passive, again: !!uid })); };
    ws.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch (x) { return; } onMsg(m); };
    const me = ws;
    ws.onclose = e => {
      if (e.code === 4008 || me.byeCode === 4008) busy();
      const was = up; up = false;
      if (was) connWatch.forEach(f => { try { f(false); } catch (e) { /* page handler */ } });
      // requests in flight are failed so the game can retry them
      for (const [, p] of pending) p.reject(Object.assign(new Error('offline'), { code: 'offline' }));
      pending.clear();
      for (const r of rooms.values()) { r.peer = null; r.raw = null; }
      retry();
    };
  }
  // the server turned this connection away because too many came from the same network: say so, and try again slowly
  let busyBar = null;
  function busy() {
    tries = Math.max(tries, 6); if (busyBar || uid) return;
    busyBar = document.createElement('div'); busyBar.setAttribute('role', 'status');
    busyBar.style.cssText = 'position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:100000;padding:10px 16px;border-radius:12px;background:#120c26;color:#fff;border:1px solid #ff4d6d;font:600 14px system-ui';
    busyBar.textContent = 'The game server is limiting connections from your network. Trying again shortly.';
    (document.body || document.documentElement).appendChild(busyBar);
  }
  function retry() { if (stop) return; tries++; setTimeout(connect, Math.min(15000, 500 * 2 ** Math.min(tries, 5))); }

  function onMsg(m) {
    if (m.t === 'bye') { const w = ws; w.byeCode = m.code; w.close(); return; }   // the server is ending this connection
    if (m.t === 'welcome') {
      uid = m.uid; admin = !!m.admin; up = true; tries = 0; if (busyBar) { busyBar.remove(); busyBar = null; }
      // a newer build went live while this window was open: reload into it at the next quiet moment
      if (build && m.build && m.build !== build) updateReady();
      build = m.build;
      welcomeWait.splice(0).forEach(f => f());
      // after a reconnect the server is told this page's session again, before anything else
      if (helloArgs) raw('w', Object.assign({ op: 'hello' }, helloArgs));
      for (const [id, s] of subs) raw('sub', { sub: id, q: s.q });
      for (const [name, r] of rooms) rejoin(name, r);
      waiting.splice(0).forEach(w => sendReq(w));
      connWatch.forEach(f => { try { f(true); } catch (e) { /* page handler */ } });
      return;
    }
    // another computer on this account chose "sign out other computers"
    if (m.t === 'signedout') { up = false; stop = true; window.bbSignedOut = true; try { window.dispatchEvent(new Event('bb-signedout')); } catch (e) { /* page handler */ } return; }
    if (m.t === 'banned') { up = false; return; }
    // results the server decides on its own clock (a crash round ending, an auto cash-out)
    if (m.t === 'push') { try { window.dispatchEvent(new CustomEvent('bb-push', { detail: m })); } catch (e) { /* page handler */ } return; }
    if (m.t === 'res') {
      const p = pending.get(m.id); if (!p) return; pending.delete(m.id);
      if (m.ok) p.resolve(m.data); else p.reject(Object.assign(new Error(String(m.err)), { code: String(m.err).startsWith('invalid') ? 'invalid' : m.err }));
      return;
    }
    if (m.t === 'snap') {
      const s = subs.get(m.sub); if (!s) return;
      const docs = (m.docs || []).map(d => snap(d.id, d.data, true));
      try { s.cb({ docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false } }); } catch (e) { console.error(e); }
      return;
    }
    if (m.t === 'peers' || m.t === 'pd') {
      const r = rooms.get(m.room); if (!r) return;
      // 'peers' is the whole room; 'pd' only who changed (up) and who left (gone)
      if (m.t === 'pd') { if (!r.raw) return; for (const k of m.gone) r.raw.delete(k); for (const p of m.up) r.raw.set(p.peer, p); m.peers = [...r.raw.values()]; }
      else { r.peer = m.you; r.raw = new Map(m.peers.map(p => [p.peer, p])); }
      const prev = new Map(r.list.map(p => [p.peer, p]));
      r.list = Object.freeze(m.peers.map(p => Object.freeze({
        peer: p.peer, by: p.by, isMe: p.by === uid, sameTab: p.peer === r.peer, kind: 'viewer', guest: false,
        presence: Object.freeze({ ...(p.presence || {}) }), updatedAt: Date.now(),
      })));
      const now = new Map(r.list.map(p => [p.peer, p]));
      const change = {
        peers: r.list,
        joined: r.list.filter(p => !prev.has(p.peer)),
        left: [...prev.values()].filter(p => !now.has(p.peer)),
        updated: r.list.filter(p => prev.has(p.peer)),
      };
      r.peerFns.forEach(f => { try { f(change); } catch (e) { console.error(e); } });
      return;
    }
    if (m.t === 'ev') {
      const r = rooms.get(m.room); if (!r) return;
      const ev = { topic: m.topic, data: m.data, peer: m.peer, by: m.by, isMe: m.by === uid, sameTab: m.peer === r.peer, kind: 'viewer', guest: false };
      (r.evFns.get(m.topic) || []).forEach(f => { try { f(ev); } catch (e) { console.error(e); } });
    }
  }

  function raw(t, a) { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t, id: 'r' + (++seq), a })); }
  function sendReq(w) {
    const id = 'q' + (++seq);
    pending.set(id, w);
    try { ws.send(JSON.stringify({ t: w.t, id, a: w.a })); } catch (e) { pending.delete(id); waiting.push(w); }
  }
  function req(t, a) {
    return new Promise((resolve, reject) => {
      const w = { t, a, resolve, reject };
      if (up && ws && ws.readyState === 1) sendReq(w); else waiting.push(w);
    });
  }
  const ready = () => (up ? Promise.resolve() : new Promise(r => welcomeWait.push(r)));

  // ---- database (same shape as on claude.ai)
  const snap = (id, data, exists) => ({ id, exists: !!exists, data: () => (exists ? Object.freeze({ ...data }) : undefined), metadata: { fromCache: false } });
  const db = Object.freeze({
    doc(p) {
      const id = String(p).split('/').pop();
      return Object.freeze({
        id, path: p,
        get: async () => { const r = await req('get', { p }); return snap(id, r.data, r.exists); },
        set: async d => { await req('set', { p, d: JSON.parse(JSON.stringify(d)) }); },
        update: async d => { await req('update', { p, d: JSON.parse(JSON.stringify(d)) }); },
        delete: async () => { await req('del', { p }); },
      });
    },
    collection(c) {
      const q = { c };
      const api = {
        where(f, op, v) { if (op !== '==') throw new Error('only == is supported'); q.w = [f, v]; return api; },
        orderBy(f, dir) { q.o = [f, dir === 'asc' ? 'asc' : 'desc']; return api; },
        limit(n) { q.l = n; return api; },
        doc(id) { return db.doc(c + '/' + id); },
        onSnapshot(cb, err) {
          const sid = 's' + (++seq) + Math.random().toString(36).slice(2, 6);
          subs.set(sid, { q: { ...q }, cb, err });
          if (up) raw('sub', { sub: sid, q: { ...q } });
          return () => { subs.delete(sid); if (up) raw('unsub', { sub: sid }); };
        },
        get: () => new Promise((resolve, reject) => { const off = api.onSnapshot(s => { off(); resolve(s); }, reject); }),
      };
      return api;
    },
  });

  // ---- account
  const user = Object.freeze({
    id: async () => { await ready(); return uid; },
    isOwner: async () => { await ready(); return admin; },
    can: async () => true,
  });

  // ---- live rooms
  function rejoin(name, r) {
    req('join', { room: name }).then(x => {
      r.peer = x.peer;
      if (Object.keys(r.mine).length) req('presence', { room: name, patch: r.mine }).catch(() => {});
    }).catch(() => {});
  }
  function makeRoom(name) {
    const r = { peer: null, list: Object.freeze([]), mine: {}, peerFns: new Set(), evFns: new Map() };
    rooms.set(name, r);
    const api = {
      name,
      presence: async patch => {
        for (const k in patch) { if (patch[k] === null) delete r.mine[k]; else r.mine[k] = patch[k]; }
        if (up) await req('presence', { room: name, patch });
      },
      emit: async (topic, data) => { await req('emit', { room: name, topic, data }); },
      on(topic, fn) {
        if (!r.evFns.has(topic)) r.evFns.set(topic, new Set());
        r.evFns.get(topic).add(fn);
        return () => r.evFns.get(topic).delete(fn);
      },
      onPeers(fn) {
        r.peerFns.add(fn);
        if (r.list.length) setTimeout(() => fn({ peers: r.list, joined: r.list, left: [], updated: [] }), 0);
        return () => r.peerFns.delete(fn);
      },
      peers: () => r.list,
      connected: () => up,
      onConnection(fn) { connWatch.add(fn); setTimeout(() => fn(up), 0); return () => connWatch.delete(fn); },
      leave: async () => { rooms.delete(name); r.peerFns.clear(); r.evFns.clear(); if (up) await req('leave', { room: name }).catch(() => {}); },
    };
    return api;
  }
  let lobby = null;
  async function roomNS() {
    if (lobby) return lobby;
    const l = makeRoom('');
    await req('join', { room: '' }).then(x => { rooms.get('').peer = x.peer; });
    lobby = Object.freeze({
      ...l,
      join: async n => {
        const name = String(n);
        if (rooms.has(name) && name !== '') return roomApis.get(name);
        const room = makeRoom(name);
        roomApis.set(name, room);
        const x = await req('join', { room: name });
        rooms.get(name).peer = x.peer;
        return room;
      },
    });
    return lobby;
  }
  const roomApis = new Map();

  // ---- a new build is live: tell the player and reload when they are not mid-round
  let updT = null;
  function updateReady() {
    if (updT) return;
    const bar = document.createElement('div');
    bar.setAttribute('role', 'status');
    bar.style.cssText = 'position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:100000;padding:10px 16px;border-radius:12px;background:#120c26;color:#fff;border:1px solid #22f2ff;font:600 14px system-ui;box-shadow:0 10px 30px #000a;display:flex;gap:12px;align-items:center';
    bar.textContent = 'A new version of Bullseye bank is ready. ';
    const b = document.createElement('button');
    b.textContent = 'Update now';
    b.style.cssText = 'padding:6px 12px;border-radius:8px;border:0;background:#22f2ff;color:#05030c;font-weight:800;cursor:pointer';
    b.onclick = () => location.reload();
    bar.appendChild(b);
    (document.body || document.documentElement).appendChild(bar);
    updT = 1;
  }

  const api = Object.freeze({
    use: async name => {
      if (name === 'db') { await ready(); return db; }
      if (name === 'user') { await ready(); return user; }
      if (name === 'room') { await ready(); return roomNS(); }
      return null;
    },
  });
  Object.defineProperty(window, 'claude', { value: api, writable: false, configurable: false });
  window.BULLSEYE_STANDALONE = true;
  // the wallet: every coin the game wins or spends goes through the server
  // admin requests: the server refuses them for every account but the owner's
  // recovery codes: the key itself never leaves this file except to the game server
  const PREV = KEY + '-prev';
  const newKey = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), x => x.toString(16).padStart(2, '0')).join('');
  const lsGet = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
  Object.defineProperty(window, 'bbAcct', { value: Object.freeze({
    status: () => req('acct', { op: 'status' }),
    make: () => req('acct', { op: 'make' }),
    others: () => req('acct', { op: 'others' }),
    // links this computer to the code's account. keepOld remembers the account it was using, so the player can switch back
    restore: async (code, keepOld) => {
      try { localStorage.setItem(KEY + '-t', '1'); localStorage.removeItem(KEY + '-t'); } catch (e) { throw Object.assign(new Error('storage'), { code: 'no_storage' }); }
      const k = newKey(), r = await req('acct', { op: 'restore', code: String(code), key: k });
      if (keepOld) localStorage.setItem(PREV, secret);
      localStorage.setItem(KEY, k);
      return r;
    },
    hasPrev: () => (lsGet(PREV) || '').length >= 32,
    swap: () => { const p = lsGet(PREV); if (!p || p.length < 32) return false; localStorage.setItem(PREV, secret); localStorage.setItem(KEY, p); return true; },
    // signed out: this computer starts again with a key of its own
    fresh: () => { try { localStorage.setItem(KEY, newKey()); } catch (e) { /* storage blocked */ } },
    passive: () => { passive = true; },
  }), writable: false, configurable: false });
  Object.defineProperty(window, 'bbChat', { value: (op, a) => req('chat', Object.assign({}, a, { op })), writable: false, configurable: false });
  Object.defineProperty(window, 'bbSoc', { value: (op, a) => req('soc', Object.assign({}, a, { op })), writable: false, configurable: false });
  Object.defineProperty(window, 'bbTable', { value: (op, a) => req('tbl', Object.assign({}, a, { op })), writable: false, configurable: false });
  // crews ('crew'), the daily casino tournament ('tour') and watching duels ('dw')
  Object.defineProperty(window, 'bbLive', { value: (t, op, a) => (['crew', 'tour', 'dw'].includes(t) ? req(t, Object.assign({}, a, { op })) : Promise.reject(Object.assign(new Error('unknown'), { code: 'unknown' }))), writable: false, configurable: false });
  Object.defineProperty(window, 'bbAdmin', { value: (op, a) => req('adm', Object.assign({}, a, { op })), writable: false, configurable: false });
  Object.defineProperty(window, 'bbWallet', { value: (op, a) => { if (op === 'hello') helloArgs = { ...a }; return req('w', Object.assign({}, a, { op })); }, writable: false, configurable: false });
  // errors on this page go to the server so the owner can see and fix them: the message and where it happened, nothing else
  let oops = 0; const seen = new Set();
  function report(m, w) {
    m = String(m || '').slice(0, 300);
    if (!m || oops >= 5 || seen.has(m) || /ResizeObserver loop|^Script error|offline/i.test(m)) return;
    seen.add(m); oops++; req('oops', { m, w: String(w || '').replace(location.origin, '').slice(0, 300), b: build }).catch(() => {});
  }
  window.addEventListener('error', e => { if (e.message) report(e.message, (e.filename || '') + ':' + e.lineno + ':' + e.colno + ' on ' + location.hash.split('/')[0]); });
  window.addEventListener('unhandledrejection', e => { const r = e.reason; if (r && r.code) return; report(r && r.message || r, String(r && r.stack || '').split('\n')[1]); });
  connect();
})();
