'use strict';
// Watching duels. Both players get the same targets, so nobody may see further into a round than the slower player has
// already played: pictures are held back until both players have passed that moment. Players can't watch their own duel.
const crypto = require('node:crypto');
const MODES = require('./rounds').MODES;

function createWatch({ send, card = () => ({}), log = () => {}, now = () => Date.now() }) {
  const D = new Map(), fail = code => { const e = new Error(code); e.code = code; throw e; };   // duel id -> what is being played
  const key = new Map();   // public key -> duel id: the real id never leaves the server
  const both = d => d.p.length === 2, off = d => d.p.some(x => x.off), over = d => both(d) && d.p.every(x => x.end != null);
  const seen = d => new Set([...d.w].map(c => c.uid)).size;
  const who = p => { const c = card(p.u) || {}; return { n: c.name || 'Operator', av: c.av, bn: c.bn, s: p.end != null ? p.end : p.s, done: p.end != null ? 1 : 0 }; };
  const info = d => ({ k: d.k, mode: d.mode, len: d.len, rk: d.rk ? 1 : 0, p: d.p.map(who), w: seen(d), t: Math.max(0, upTo(d)) });
  // how far the slower player has got (a player who has finished holds nobody back)
  const upTo = d => (both(d) ? Math.min(...d.p.map(x => (x.end != null ? 1e9 : x.t))) : -1);
  function flush(d) {
    if (!both(d) || off(d)) return; const t = upTo(d);
    d.p.forEach((x, i) => { let n = x.sent; while (n < x.f.length && x.f[n].t <= t) n++; if (n > x.sent) { const L = x.f.slice(x.sent, n); x.sent = n; x.s = L[L.length - 1].s; for (const c of d.w) send(c, { t: 'push', k: 'dw', d: d.k, i, f: L }); } });
  }
  const tell = (d, m) => { for (const c of d.w) send(c, Object.assign({ t: 'push', k: 'dw', d: d.k }, m)); };
  function gone(id) { const d = D.get(id); if (!d) return; D.delete(id); key.delete(d.k); tell(d, { bye: 1 }); d.w.clear(); }
  return {
    begin(id, u, mode, len, rk) {
      let d = D.get(id); if (!d) { d = { id, k: crypto.randomBytes(9).toString('hex'), mode, len, rk, at: now(), p: [], w: new Set() }; D.set(id, d); key.set(d.k, id); }
      if (d.p.length < 2 && !d.p.some(x => x.u === u)) d.p.push({ u, t: 0, s: 0, f: [], sent: 0, end: null, off: 0, at: now() });
    },
    end(id, u, pts) { const d = D.get(id), x = d && d.p.find(q => q.u === u); if (!x || x.end != null) return; x.end = Math.max(0, pts | 0); flush(d); if (both(d)) tell(d, { i: d.p.indexOf(x), end: x.end }); if (over(d)) { tell(d, { over: d.p.map(q => q.end) }); setTimeout(() => gone(id), 15000).unref(); } },
    handle(c, a) {
      switch (String(a.op || '')) {
        case 'list': return { list: [...D.values()].filter(d => both(d) && !off(d) && !over(d)).slice(0, 20).map(d => Object.assign(info(d), d.p.some(x => x.u === c.uid) ? { mine: 1 } : {})) };
        case 'see': { const d = D.get(key.get(String(a.k || ''))); if (!d || !both(d) || off(d)) fail('no_duel'); if (d.p.some(x => x.u === c.uid)) fail('your_duel'); if (!d.w.has(c) && d.w.size >= 200) fail('full');
          for (const x of D.values()) if (x !== d) x.w.delete(c); d.w.add(c); return Object.assign(info(d), { f: d.p.map(x => x.f.slice(Math.max(0, x.sent - 6), x.sent)) }); }
        case 'bye': for (const d of D.values()) d.w.delete(c); return {};
        // a player's page: where they aimed, the targets and their shots, twice a second. Only whole numbers in range pass
        case 'f': {
          const d = [...D.values()].find(q => q.p.some(x => x.u === c.uid && x.end == null)), x = d && d.p.find(q => q.u === c.uid); if (!x) return {};
          if (a.off) { x.off = 1; x.f = []; for (const w of d.w) send(w, { t: 'push', k: 'dw', d: d.k, bye: 1 }); d.w.clear(); return {}; }
          const t = a.t, s = a.s, ok = (L, n, m) => Array.isArray(L) && L.length <= n && L.every(v => Number.isInteger(v) && Math.abs(v) <= m);
          if (!Number.isInteger(t) || t <= x.t || t > (d.len + 2) * 1000 || t > now() - x.at + 3000 || !Number.isInteger(s) || s < 0 || s > 1e6) fail('bad_frame');
          if (!Array.isArray(a.a) || a.a.length > 24 || !a.a.every(q => ok(q, 40, 400000)) || !ok(a.h, 60, 200000)) fail('bad_frame');
          x.t = t; if (x.f.length < 400) x.f.push({ t, s, a: a.a, h: a.h }); flush(d); return { w: seen(d) };
        }
        default: fail('unknown');
      }
    },
    drop(c) { for (const d of D.values()) d.w.delete(c); },
    sweep() { for (const [id, d] of D) if (now() - d.at > (d.len + 120) * 1000) gone(id); },
    count: () => [...D.values()].filter(d => both(d) && !off(d) && !over(d)).length, _D: D, MODES, log,
  };
}
module.exports = { createWatch };
