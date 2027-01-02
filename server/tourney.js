'use strict';
// The daily casino tournament: everyone gets the same 1,000 tournament chips and 30 bets, and the highest total when the
// day ends (UTC) wins. The chips are separate from coins, entry is free, and every result uses the normal casino rules.
const R = require('./rules');
const DAY = 86400000, CHIPS = 1000, BETS = 30, MIN = 10, PRIZES = [3000, 2000, 1000], TOP10 = 500, JOIN = 100;
const prizeOf = p => PRIZES[p - 1] || (p <= 10 ? TOP10 : JOIN), dayOf = t => new Date(t).toISOString().slice(0, 10);

function createTourney({ store, wallets, banned = () => false, card = () => ({}), log = () => {}, now = () => Date.now() }) {
  const fail = code => { const e = new Error(code); e.code = code; throw e; };
  let T = null, rows = null, sorted = null;
  function load() { if (rows) return; const d = store.get('sys/tour'); T = d ? d.data : null; rows = new Map(); for (const x of store.list('tn')) if (T && x.data.d === T.id) rows.set(x.id, x.data); }
  const over = r => r.left <= 0 || r.c < MIN;
  // only finished runs have a place; on a tie, whoever finished first
  const ranking = () => sorted || (sorted = [...rows].filter(([u, r]) => over(r) && !banned(u)).map(([u, r]) => ({ u, c: r.c, at: r.at })).sort((a, b) => b.c - a.c || a.at - b.at));
  function cur() {
    load(); const id = dayOf(now()); if (T && T.id >= id) return T;
    if (T) {
      const L = ranking();
      L.forEach((r, i) => { const w = wallets.get(r.u); if (w.tnd === T.id) return; const prize = prizeOf(i + 1); w.tnd = T.id; w.coins += prize; w.tnl = { id: T.id, place: i + 1, of: L.length, c: r.c, prize, tell: 1 }; if (i === 0) w.tnw = (w.tnw || 0) + 1; wallets.put(r.u, w); wallets.tell(r.u); });
      store.set('sys/tour-last', { id: T.id, of: L.length, top: L.slice(0, 3).map(({ u, c }) => ({ u, c })) }); log('[tour] over', T.id, L.length, 'players');
      for (const x of store.list('tn')) store.delete('tn/' + x.id);
    }
    T = { id }; rows = new Map(); sorted = null; store.set('sys/tour', T); return T;
  }
  function view(u) {
    const t = cur(), L = ranking(), r = rows.get(u), i = L.findIndex(x => x.u === u), w = wallets.get(u), last = store.get('sys/tour-last');
    const o = { id: t.id, ends: Date.parse(t.id + 'T00:00:00Z') + DAY, now: now(), chips: CHIPS, bets: BETS, min: MIN, pz: { top: PRIZES, ten: TOP10, join: JOIN }, of: L.length, on: [...rows.values()].filter(x => !over(x)).length,
      top: L.slice(0, 20).map(x => Object.assign({}, card(x.u), { u: x.u, c: x.c, me: x.u === u ? 1 : 0 })), me: r ? { c: r.c, left: r.left, hi: r.hi, over: over(r) ? 1 : 0, place: i + 1, h: r.h } : null, won: w.tnw || 0,
      last: last ? { of: last.data.of, top: last.data.top.map(x => Object.assign({}, card(x.u), { c: x.c })) } : null };
    if (w.tnl && w.tnl.tell) { o.got = Object.assign({}, w.tnl); delete w.tnl.tell; wallets.put(u, w); }
    return o;
  }
  function spin(a, amt) {
    switch (a.g) {
      case 'flip': { const side = a.side === 't' ? 't' : 'h', r = R.rint(2) ? 't' : 'h'; return { r, side, x: r === side ? 1.96 : 0 }; }
      case 'roul': { const kind = String(a.kind || ''), pick = Math.floor(Number(a.pick)); if (!R.R_KINDS.has(kind) || (kind === 'num' && !(pick >= 0 && pick <= 36))) fail('bad_kind'); const n = R.WO[R.rint(37)]; return { r: n, kind, pick: kind === 'num' ? pick : undefined, x: R.rWins(kind, n, pick) ? (kind === 'num' ? 36 : 2) : 0 }; }
      case 'limbo': { const t = R.limboTarget(a.t), r = R.crashPoint(); return { r, t, x: r >= t ? t : 0 }; }
      case 'wheel': { const s = R.wheelSpin(); return { r: s.i, m: s.m, x: s.m }; }
      default: return fail('bad_game');
    }
  }
  function handle(c, a) {
    const u = c.uid, t = cur();
    switch (String(a.op || '')) {
      case 'see': return view(u);
      case 'enter': if (!rows.has(u)) { const r = { d: t.id, c: CHIPS, left: BETS, hi: CHIPS, h: [], at: now() }; rows.set(u, r); store.set('tn/' + u, r); } return view(u);
      case 'bet': {
        const r = rows.get(u); if (!r) fail('not_entered'); if (over(r)) fail('tour_done');
        const amt = Math.floor(Number(a.amt)); if (!(amt >= MIN)) fail('bad_bet'); if (amt > r.c) fail('not_enough_chips');
        const s = spin(a, amt), ret = s.x ? R.pay(amt * s.x) : 0;
        r.c += ret - amt; r.left--; r.hi = Math.max(r.hi, r.c); r.at = now(); r.h = [[a.g, amt, ret], ...r.h].slice(0, BETS); store.set('tn/' + u, r); if (over(r)) sorted = null;
        return Object.assign({ g: a.g, amt, ret }, s, { v: view(u) });
      }
      default: fail('unknown');
    }
  }
  return { handle, cur, resort: () => { sorted = null; }, lobby: () => { cur(); return { of: rows.size, best: ranking()[0] ? ranking()[0].c : 0 }; } };
}
module.exports = { createTourney, CHIPS, BETS, prizeOf };
