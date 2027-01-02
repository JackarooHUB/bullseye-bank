'use strict';
// Ranked duels. The server picks the two players and the drill, and decides the result from the rounds it replayed itself
// (rounds.js), so a page can't report a score, choose an opponent or dodge a loss.
const crypto = require('node:crypto');

const DAY = 86400000, LEN = 30, START = 1000, FLOOR = 100;
const WAIT = 12000;         // a player who hasn't asked again for this long has stopped looking
const ACCEPT = 30000;       // time to press Play once a match is found
const BEGIN = 60000;        // time to start the round once both have accepted
const SPARE = 25000;        // a started round has this long on top of its length to come in
const SAME = 5;             // rated matches a day against the same player
const TELL = 300000;        // other players hear that someone is looking at most once in this long, per player looking
const MODES = ['grid', 'flick', 'micro', 'multi', 'track', 'drift', 'orbit', 'reflex', 'sides', 'dart', 'fade', 'sweep', 'split', 'turn'];
// A season is a calendar month (UTC). When a new one starts, every rating moves halfway back to 1,000 and the count starts
// again. Players who finished at least ${MIN} matches get coins for the league they ended in (the page shows the same leagues).
const MIN = 5, PRIZE = [[1550, 10000], [1375, 6000], [1200, 3500], [1050, 2000], [900, 1000], [0, 500]];
const seasonOf = t => new Date(t).toISOString().slice(0, 7);
const prizeOf = (r, g) => (g >= MIN ? PRIZE.find(p => r >= p[0])[1] : 0);
const pullBack = r => Math.max(FLOOR, Math.round(START + (r - START) / 2));
// seasons finished before badges existed: the last one is still on record
const badges = w => (Array.isArray(w.bdg) ? w.bdg : w.drs && w.drs.g >= MIN ? [{ s: w.drs.s, r: w.drs.r }] : []);
const expect = (a, b) => 1 / (1 + 10 ** ((b - a) / 400));
// new players move faster, so they reach their level in about ten matches
const change = (a, b, s, games) => { const d = Math.round((games < 10 ? 48 : 24) * (s - expect(a, b))); return s === 1 ? Math.max(1, d) : s === 0 ? Math.min(-1, d) : d; };

// note: adds a finished match to a player's history; onLook: someone is looking (with a test for who could play them)
// get/put: a player's wallet; card: a player's name and look; post: new numbers for a player's leaderboard row
function createDuelRank({ duels, get, put, card, post = () => {}, note = () => {}, onLook = () => {}, log = () => {}, banned = () => false, all = () => [] }) {
  let seen = '';         // the season every ranked player has been brought up to
  const Q = new Map();   // uid -> { at, seen }: players looking for a match
  const M = new Map();   // uid -> duel id: the match each player was last given
  const T = new Map();   // uid -> when the others were last told this player is looking
  const day = () => new Date(Date.now()).toISOString().slice(0, 10);
  // a player's wallet, with the season brought up to date first. Ratings from before seasons existed count for the current one
  function cur(u) {
    const w = get(u), d = w.dr, now = seasonOf(Date.now()); if (!d || d.s === now) return w;
    if (d.s && d.g) {
      const n = prizeOf(d.r, d.g); w.coins += n;
      // a badge for the league the season ended in, kept for the profile (the newest 24)
      if (d.g >= MIN) w.bdg = [{ s: d.s, r: d.r }, ...badges(w)].slice(0, 24);
      w.drs = { s: d.s, r: d.r, g: d.g, w: d.w, l: d.l, d: d.d, n, tell: 1 };
      w.dr = { r: pullBack(d.r), g: 0, w: 0, l: 0, d: 0, hi: pullBack(d.r), s: now };
      log('[ranked] season', d.s, 'over for', u, d.r, 'paid', n);
      put(u, w); post(u, { dr: 0, drg: 0, drw: 0, drl: 0 });
    } else { d.s = now; put(u, w); }
    return w;
  }
  const rating = u => { const d = cur(u).dr; return d ? d.r : START; };
  const met = (u, o) => { const p = get(u).drp; return p && p.day === day() && p.o[o] || 0; };
  const of = u => { const id = M.get(u), d = id && duels.get(id); return d && d.rk && d.rk.p.includes(u) ? d : null; };
  const mine = u => { const d = cur(u).dr; return d ? { r: d.r, g: d.g, w: d.w, l: d.l, d: d.d, hi: d.hi } : { r: START, g: 0, w: 0, l: 0, d: 0, hi: START }; };
  const looking = () => { const t = Date.now(); for (const [u, q] of Q) if (t - q.seen > WAIT) Q.delete(u); return Q; };

  function pair(u) {
    const me = looking().get(u), t = Date.now(), r = rating(u); let best = null, gap = 0;
    for (const [o, q] of Q) {
      if (o === u || banned(o) || met(u, o) >= SAME) continue;
      const g = Math.abs(rating(o) - r), s = Math.max(t - me.at, t - q.at) / 1000;
      // close ratings first; after 15 seconds anyone will do
      if (g > 200 && s < 15) continue;
      if (!best || g < gap) { best = o; gap = g; }
    }
    if (!best) return null;
    const id = 'rk' + crypto.randomBytes(10).toString('hex'), mode = MODES[crypto.randomInt(MODES.length)];
    const d = { stakes: {}, started: {}, paid: false, ts: t, game: { mode, len: LEN }, rk: { p: [u, best], at: t, go: {}, ready: 0, end: null } };
    duels.set(id, d); d.id = id; Q.delete(u); Q.delete(best); M.set(u, id); M.set(best, id);
    log('[ranked] match', id, mode, u, best);
    return d;
  }

  // closes a match once its result can't change any more
  function settle(d) {
    const k = d.rk, t = Date.now(); if (k.end) return k.end;
    if (!k.ready) { if (t - k.at > ACCEPT) k.end = { void: 'skip' }; return k.end; }
    const rep = d.rep = d.rep || {}, s = k.p.map(u => {
      if (rep[u] != null) return rep[u];
      // never started, or started and never finished
      const late = d.started[u] ? t > d.started[u] + LEN * 1000 + SPARE : t > k.ready + BEGIN;
      return late ? -1 : null;
    });
    if (s[0] === null || s[1] === null) return null;
    if (s[0] < 0 && s[1] < 0) return k.end = { void: 'none' };
    const [a, b] = k.p, W = [cur(a), cur(b)], R = [rating(a), rating(b)], end = { res: {}, by: {}, to: {}, s: {} };
    k.p.forEach((u, i) => {
      const w = W[i], o = k.p[1 - i], v = s[i] === s[1 - i] ? .5 : s[i] > s[1 - i] ? 1 : 0;
      const x = w.dr || (w.dr = { r: START, g: 0, w: 0, l: 0, d: 0, hi: START, s: seasonOf(t) });
      const was = x.r; x.r = Math.max(FLOOR, x.r + change(R[i], R[1 - i], v, x.g)); x.g++; x[v === 1 ? 'w' : v ? 'd' : 'l']++; x.hi = Math.max(x.hi, x.r);
      if (!w.drp || w.drp.day !== day()) w.drp = { day: day(), o: {} };
      w.drp.o[o] = (w.drp.o[o] || 0) + 1;
      rep[u] = s[i]; end.res[u] = v === 1 ? 'w' : v ? 'd' : 'l'; end.by[u] = x.r - was; end.to[u] = x.r; end.s[u] = Math.max(0, s[i]);
      if (s[i] < 0) end.out = u;
    });
    k.end = end;
    k.p.forEach((u, i) => {
      const o = k.p[1 - i], e = { o, m: d.game.mode, l: LEN, s: end.s[u], q: end.s[o], r: end.res[u], k: 1, by: end.by[u], to: end.to[u] };
      if (end.out) e.x = end.out === u ? 1 : 2;   // who left: 1 = this player, 2 = the other one
      note(W[i], e); put(u, W[i]); post(u, lb(W[i]));
    });
    log('[ranked] over', d.id, a, s[0], b, s[1]);
    return end;
  }
  // a player's leaderboard numbers
  const lb = w => w.dr && w.dr.g && (!w.dr.s || w.dr.s === seasonOf(Date.now())) ? { dr: w.dr.r, drg: w.dr.g, drw: w.dr.w, drl: w.dr.l } : {};

  function view(u, d) {
    const k = d.rk, o = k.p.find(x => x !== u), c = card(o) || {}, t = Date.now(), e = settle(d);
    const v = { id: d.id, mode: d.game.mode, len: LEN, opp: { u: o, n: c.name || 'Operator', av: c.av, bn: c.bn, r: rating(o) }, go: !!k.go[u], ready: !!k.ready };
    v.left = Math.max(0, Math.round(((k.ready ? k.ready + BEGIN : k.at + ACCEPT) - t) / 1000));
    v.op = !!(d.started[o]); v.in = !!(d.rep && d.rep[o] != null);
    if (e) v.end = e.void ? { void: e.void, by: k.off === u ? 'me' : 'them' } : { r: e.res[u], by: e.by[u], to: e.to[u], me: e.s[u], op: e.s[o], out: e.out ? (e.out === u ? 'me' : 'them') : '' };
    return v;
  }

  // could this player be matched with the one who is looking?
  const could = (u, o) => o !== u && !Q.has(o) && !banned(o) && met(u, o) < SAME && !(of(o) && !of(o).rk.end);
  function tell() {
    const t = Date.now(); for (const [u, at] of T) if (t - at > TELL) T.delete(u);
    // the first seconds are left alone: most searches that can be matched at once already have been
    for (const [u, q] of looking()) if (t - q.at >= 3000 && !T.has(u) && !banned(u)) { T.set(u, t); onLook(o => could(u, o)); }
  }

  // when the season ends, how the last one went, and (once) what it paid
  function seasonInfo(u) {
    const w = get(u), t = new Date(Date.now()), L = w.drs, o = { ends: Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 1), min: MIN };
    if (L) { o.last = { s: L.s, r: L.r, g: L.g, w: L.w, l: L.l, n: L.n }; if (L.tell) { o.new = 1; delete L.tell; put(u, w); } }
    return o;
  }

  return {
    lb, settle, badges: u => badges(cur(u)),
    // the numbers on the Duels page
    me: u => Object.assign(mine(u), seasonInfo(u), { q: banned(u) ? 0 : [...looking().keys()].filter(x => x !== u && !banned(x) && met(u, x) < SAME).length }),
    // asked every few seconds while looking
    join(u) {
      if (banned(u)) return { q: 0 };
      const d = of(u);
      if (d && !settle(d)) return { m: view(u, d) };
      const q = looking().get(u), t = Date.now(); if (q) q.seen = t; else Q.set(u, { at: t, seen: t });
      const n = pair(u);
      if (n) return { m: view(u, n) };
      // why nobody was picked, when the only ones looking are players you've already met enough today
      const o = [...Q.keys()].filter(x => x !== u);
      return { q: o.length, met: o.length > 0 && o.every(x => met(u, x) >= SAME) };
    },
    // stop looking, or turn a match down before both have accepted
    off(u) { Q.delete(u); const d = of(u); if (d && !d.rk.end && !d.rk.ready) { d.rk.end = { void: 'skip' }; d.rk.off = u; } return {}; },
    go(u, id) {
      const d = of(u); if (!d || d.id !== id) return { gone: 1 };
      if (!settle(d) && !d.rk.ready) { d.rk.go[u] = 1; if (d.rk.p.every(x => d.rk.go[x])) d.rk.ready = Date.now(); }
      return { m: view(u, d) };
    },
    see(u, id) { const d = duels.get(id); return d && d.rk && d.rk.p.includes(u) ? { m: view(u, d) } : { gone: 1 }; },
    // may this player start the round? ('' = yes)
    start(u, d) { const k = d.rk; return !k.p.includes(u) ? 'not_yours' : k.end || !k.ready ? 'not_ready' : !d.started[u] && Date.now() > k.ready + BEGIN ? 'too_late' : ''; },
    sweep() {
      const s = seasonOf(Date.now()); if (seen !== s) { seen = s; for (const u of all()) try { cur(u); } catch (e) { log('[ranked] season', u, e.message); } }
      tell(); 
      for (const d of duels.values()) if (d.rk && !d.rk.end) settle(d);
    },
  };
}
module.exports = { createDuelRank, change, prizeOf, pullBack, START, LEN };
