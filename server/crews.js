'use strict';
// Crews: small teams. Everything a member earns on the season path (server-checked training, never bets) also counts for
// the crew. The crews with the most points each week (Monday to Monday, UTC) win coins for the members who took part.
const crypto = require('node:crypto');
const { startOf, idOf, WEEK } = require('./weekly');
const MAX = 12, COST = 1000, LEVEL = 3, PRIZES = [2000, 1000, 500], SHARE = 50, COLORS = 8, EMBLEMS = 12;

function createCrews({ store, wallets, send, conns, nameOf, chat = null, bad = () => false, banned = () => false, card = () => ({}), log = () => {}, now = () => Date.now() }) {
  const fail = code => { const e = new Error(code); e.code = code; throw e; };
  const C = new Map(), chats = new Map(); let W = null;
  const save = k => store.set('crew/' + k.id, k);
  const of = u => { const id = wallets.get(u).cr, k = id && C.get(id); return k && k.m[u] ? k : null; };
  const sum = k => Object.values(k.m).reduce((s, x) => s + x.p, 0);
  const code = () => { let s; do s = Array.from({ length: 6 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[crypto.randomInt(32)]).join(''); while ([...C.values()].some(k => k.code === s)); return s; };
  const board = () => [...C.values()].map(k => ({ k, p: sum(k) })).sort((a, b) => b.p - a.p || (a.k.pt || 0) - (b.k.pt || 0) || a.k.at - b.k.at);
  function week() {
    if (!W) { const d = store.get('sys/crewweek'); W = d ? d.data : null; for (const x of store.list('crew')) C.set(x.id, x.data); }
    const s = startOf(now()); if (W && W.start >= s) return W;
    if (W) {
      let place = 0; const top = [];
      for (const { k, p } of board()) {
        const who = Object.keys(k.m).filter(u => k.m[u].p >= SHARE && !banned(u));
        k.last = null;
        // at least two people have to take part, so a crew of one can't collect the prize
        if (p > 0 && who.length >= 2) {
          place++; k.last = { place, p }; if (place <= 3) k.won = (k.won || 0) + (place === 1 ? 1 : 0);
          if (place <= 10) top.push({ n: k.n, tag: k.tag, c: k.c, e: k.e, p });
          if (PRIZES[place - 1]) for (const u of who) { const w = wallets.get(u); if (w.crd === W.id) continue; w.crd = W.id; w.coins += PRIZES[place - 1]; w.crp = { id: W.id, place, c: PRIZES[place - 1], n: k.n }; wallets.put(u, w); wallets.tell(u); }
        }
        for (const x of Object.values(k.m)) x.p = 0; k.pt = 0; save(k);
      }
      store.set('sys/crewweek-last', { id: W.id, top }); log('[crews] week over', W.id, top.length, 'placed');
    }
    W = { start: s, id: idOf(s) }; store.set('sys/crewweek', W); return W;
  }
  const brief = (k, i, p) => ({ id: k.id, n: k.n, tag: k.tag, c: k.c, e: k.e, p, m: Object.keys(k.m).length, open: k.open ? 1 : 0, pl: p > 0 ? i + 1 : 0, won: k.won || 0 });
  const online = () => { const s = new Set(); for (const c of conns) if (c.uid) s.add(c.uid); return s; };
  function full(k, u) {
    const b = board(), i = b.findIndex(x => x.k === k), on = online(), mine = !!k.m[u];
    const o = Object.assign(brief(k, i, b[i].p), { max: MAX, last: k.last || null, tot: k.tot || 0, boss: k.o === u ? 1 : 0, in: mine ? 1 : 0,
      mem: Object.entries(k.m).sort((x, y) => y[1].p - x[1].p || x[1].at - y[1].at).map(([id, x]) => { const c = card(id) || {}; return { u: id, n: c.name || nameOf(id) || 'Operator', av: c.av, p: x.p, t: x.t, o: k.o === id ? 1 : 0, on: on.has(id) ? 1 : 0, me: id === u ? 1 : 0 }; }) });
    if (mine) { o.code = k.code; o.chat = chats.get(k.id) || []; }
    return o;
  }
  function push(k, m) { for (const c of conns) if (c.uid && k.m[c.uid]) send(c, Object.assign({ t: 'push', k: 'crew' }, m)); }
  const look = a => ({ c: Math.max(0, Math.min(COLORS - 1, Math.floor(Number(a.c)) || 0)), e: Math.max(0, Math.min(EMBLEMS - 1, Math.floor(Number(a.e)) || 0)), open: a.open ? 1 : 0 });
  function names(a, self) {
    const n = String(a.n || '').replace(/[\p{C}]/gu, '').replace(/\s+/g, ' ').trim(), tag = String(a.tag || '').toUpperCase();
    if (n.length < 3 || n.length > 20) fail('bad_crew_name'); if (!/^[A-Z0-9]{2,4}$/.test(tag)) fail('bad_tag');
    if (bad(n) || bad(tag)) fail('name_not_allowed');
    for (const k of C.values()) if (k !== self) { if (k.n.toLowerCase() === n.toLowerCase()) fail('name_taken'); if (k.tag === tag) fail('tag_taken'); }
    return { n, tag };
  }
  function add(k, u) {
    if (of(u)) fail('in_crew'); if (Object.keys(k.m).length >= MAX) fail('crew_full'); if (k.ban && k.ban.includes(u)) fail('not_invited');
    const w = wallets.get(u); w.cr = k.id; wallets.put(u, w); k.m[u] = { at: now(), p: 0, t: 0 }; save(k); push(k, { ch: 1 });
  }
  function out(k, u) {
    const w = wallets.get(u); delete w.cr; wallets.put(u, w); delete k.m[u];
    const left = Object.entries(k.m).sort((a, b) => a[1].at - b[1].at);
    if (!left.length) { C.delete(k.id); chats.delete(k.id); store.delete('crew/' + k.id); return; }
    if (k.o === u) k.o = left[0][0];   // the longest-serving member takes over
    save(k); push(k, { ch: 1 });
  }
  function handle(c, a) {
    week(); const u = c.uid, k = of(u);
    switch (String(a.op || '')) {
      case 'list': { const b = board(), last = store.get('sys/crewweek-last'), w = wallets.get(u), o = { list: b.slice(0, 50).map((x, i) => brief(x.k, i, x.p)), n: b.length, me: k ? full(k, u) : null, ends: W.start + WEEK, now: now(), cost: COST, lvl: LEVEL, max: MAX, pz: PRIZES, share: SHARE, last: last ? last.data : null };
        if (w.crp) { o.got = w.crp; delete w.crp; wallets.put(u, w); } return o; }
      case 'see': { const x = C.get(String(a.crew || '')); if (!x) fail('no_crew'); return full(x, u); }
      case 'make': {
        if (k) fail('in_crew'); if (wallets.levelOf(u) < LEVEL) fail('level_too_low');
        const nm = names(a), w = wallets.get(u); if (w.coins < COST) fail('not_enough_coins');
        const x = Object.assign({ id: 'c' + crypto.randomBytes(8).toString('hex'), o: u, at: now(), m: {}, code: code(), tot: 0 }, nm, look(a));
        w.coins -= COST; wallets.put(u, w); wallets.tell(u); C.set(x.id, x); add(x, u); log('[crews] new', x.id, x.tag, u); return full(x, u);
      }
      case 'join': {
        const s = String(a.code || '').toUpperCase(), x = a.crew ? C.get(String(a.crew)) : [...C.values()].find(q => q.code === s);
        if (!x) { c.cwt = (c.cwt || []).filter(t => now() - t < 60000); if (c.cwt.length >= 10) fail('slow_down'); c.cwt.push(now()); fail('no_crew'); }
        if (a.crew && !x.open) fail('crew_closed');
        add(x, u); return full(x, u);
      }
      case 'leave': if (!k) fail('no_crew'); out(k, u); return {};
      case 'kick': { const t = String(a.uid || ''); if (!k) fail('no_crew'); if (k.o !== u || t === u || !k.m[t]) fail('not_permitted'); k.ban = (k.ban || []).concat(t).slice(-50); out(k, t); wallets.push(t, { t: 'push', k: 'crew', ch: 1, kicked: k.n }); return full(k, u); }
      case 'boss': { const t = String(a.uid || ''); if (!k) fail('no_crew'); if (k.o !== u || !k.m[t]) fail('not_permitted'); k.o = t; save(k); push(k, { ch: 1 }); return full(k, u); }
      case 'edit': { if (!k) fail('no_crew'); if (k.o !== u) fail('not_permitted'); Object.assign(k, names(a, k), look(a)); if (a.code) k.code = code(); save(k); push(k, { ch: 1 }); return full(k, u); }
      case 'say': {
        if (!k) fail('no_crew'); if (!chat) fail('unknown');
        const m = chat.make(c, a, 'tbl'), L = chats.get(k.id) || []; L.push(m); if (L.length > 40) L.shift(); chats.set(k.id, L); push(k, { m }); return { m };
      }
      default: fail('unknown');
    }
  }
  return {
    handle, week, tagOf: u => { const k = of(u); return k ? { id: k.id, n: k.n, tag: k.tag, c: k.c, e: k.e } : null; },
    points(u, n) { week(); const k = of(u); if (!k) return; const x = k.m[u]; x.p += n; x.t += n; k.tot = (k.tot || 0) + n; k.pt = now(); save(k); },
    remove(id) { const k = C.get(id); if (!k) return false; for (const u of Object.keys(k.m)) { const w = wallets.get(u); delete w.cr; wallets.put(u, w); } C.delete(id); store.delete('crew/' + id); return true; },
    _C: C,
  };
}
module.exports = { createCrews, MAX, COST };
