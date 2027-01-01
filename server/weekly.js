'use strict';
// The weekly tournament: one drill, the same targets for everyone from Monday to Monday (UTC), scored only from rounds
// the server replayed (rounds.js). When the week is over the prizes and trophies are handed out once, here.
const crypto = require('node:crypto');

const DAY = 86400000, WEEK = 7 * DAY, MON = Date.UTC(2024, 0, 1); // a Monday
const ORDER = ['grid', 'flick', 'track', 'multi', 'micro', 'drift', 'reflex', 'orbit'];
const LEN = 60, TRIES = 3, LAST_START = (LEN + 15) * 1000; // no new rounds so late that they couldn't finish
const startOf = t => MON + Math.floor((t - MON) / WEEK) * WEEK;
const idOf = s => new Date(s).toISOString().slice(0, 10);
const modeOf = s => ORDER[((Math.floor((s - MON) / WEEK) % ORDER.length) + ORDER.length) % ORDER.length];
const PRIZES = [5000, 3000, 2000], TOP10 = 1000, JOIN = 300;
const prizeOf = place => PRIZES[place - 1] || (place <= 10 ? TOP10 : JOIN);

// get/put: a player's wallet; card: how a player looks on a board; tell: the week changed (ids of the players who placed)
function createWeekly({ store, get, put, card, log, banned = () => false, tell = () => {} }) {
  let W = null, rows = null, sorted = null;
  const read = k => { const d = store.get(k); return d ? d.data : null; };
  function load() {
    if (W) return;
    W = read('sys/week'); rows = new Map();
    for (const x of store.list('wk')) if (W && x.data.wk === W.id && x.data.s > 0) rows.set(x.id, { s: x.data.s, at: x.data.at });
  }
  // best score first; on a tie, whoever got there first
  function ranking() {
    if (!sorted) sorted = [...rows].filter(([u]) => !banned(u)).map(([u, r]) => ({ u, s: r.s, at: r.at })).sort((a, b) => b.s - a.s || a.at - b.at);
    return sorted;
  }
  function finish(w) {
    const L = ranking(), of = L.length;
    L.forEach((r, i) => {
      const p = get(r.u), place = i + 1;
      if (p.wkd === w.id) return;   // already paid: the server stopped halfway through the last time
      const prize = prizeOf(place);
      p.wkd = w.id; p.coins += prize; if (p.cnt) p.cnt.peak = Math.max(p.cnt.peak, p.coins);
      p.wkl = { id: w.id, mode: w.mode, place, of, s: r.s, prize }; p.wkp = 1;
      if (place <= 3) { p.tro = Array.isArray(p.tro) ? p.tro : [0, 0, 0]; p.tro[i]++; const lb = store.get('lb/' + r.u); if (lb) store.set('lb/' + r.u, Object.assign({}, lb.data, { tr: p.tro })); }
      put(r.u, p);
    });
    if (of) store.set('sys/week-last', { id: w.id, mode: w.mode, of, top: L.slice(0, 10).map(({ u, s }) => ({ u, s })) });
    log('[week] over', w.id, w.mode, of, 'players', of ? 'best ' + L[0].s : '');
    for (const x of store.list('wk')) store.delete('wk/' + x.id);
    return L.map(r => r.u);
  }
  // this week, after closing the last one if it is over
  function cur() {
    load();
    const s = startOf(Date.now());
    if (W && W.start >= s) return W;
    const who = W ? finish(W) : [];
    W = { start: s, id: idOf(s), mode: modeOf(s), seed: 'wk-' + crypto.randomBytes(9).toString('hex') };
    rows = new Map(); sorted = null; store.set('sys/week', W);
    log('[week] new', W.id, W.mode);
    tell(who);
    return W;
  }
  function mine(w, day) {
    const k = cur();
    if (!w.wk || w.wk.id !== k.id) w.wk = { id: k.id, best: 0, day: '', n: 0 };
    if (day && day > w.wk.day) { w.wk.day = day; w.wk.n = 0; }
    return w.wk;
  }
  // uses up a try; returns what the round is played with, or why it can't start
  function begin(w, day) {
    const k = cur(), m = mine(w, day);
    if (k.start + WEEK - Date.now() < LAST_START) return { no: 'week_ending' };
    if (m.n >= TRIES) return { no: 'no_tries' };
    m.n++; return { kind: 'week', wk: k.id, mode: k.mode, seed: k.seed, len: LEN };
  }
  // a finished round: pts is the server's own score, or 0 when it can't count
  function end(uid, w, run, pts, back, day) {
    const k = cur(), m = mine(w, day);
    if (run.wk !== k.id) return { late: 1 };
    if (back) m.n = Math.max(0, m.n - 1);
    const pb = pts > m.best;
    if (pb) { m.best = pts; const r = { s: pts, at: Date.now() }; rows.set(uid, r); sorted = null; store.set('wk/' + uid, { wk: k.id, s: r.s, at: r.at }); }
    return Object.assign(me(uid, w, day), { pts, pb: pb ? 1 : 0 });
  }
  function me(uid, w, day) {
    const m = mine(w, day), L = ranking(), i = L.findIndex(r => r.u === uid);
    return { best: m.best, place: i + 1, of: L.length, left: TRIES - m.n, prize: i < 0 ? 0 : prizeOf(i + 1), up: i > 0 ? L[i - 1].s : 0 };
  }
  function view(uid, w, day) {
    const k = cur(), last = read('sys/week-last'), L = ranking();
    return {
      id: k.id, mode: k.mode, seed: k.seed, len: LEN, tries: TRIES, next: modeOf(k.start + WEEK), ends: k.start + WEEK, now: Date.now(), late: LAST_START,
      of: L.length, top: L.slice(0, 50).map(r => Object.assign(card(r.u), { u: r.u, s: r.s })), me: me(uid, w, day), tr: w.tro || null,
      last: last && { mode: last.mode, of: last.of, top: last.top.slice(0, 3).map(r => Object.assign(card(r.u), { u: r.u, s: r.s })) },
      was: w.wkl || null, got: w.wkp ? 1 : 0, pz: { top: PRIZES, ten: TOP10, join: JOIN },
    };
  }
  function drop(uid) { const w = get(uid); cur(); rows.delete(uid); sorted = null; if (store.get('wk/' + uid)) store.delete('wk/' + uid); if (w.wk) { w.wk.best = 0; put(uid, w); } }
  return { cur, begin, end, view, drop, resort: () => { sorted = null; } };
}

module.exports = { createWeekly, startOf, idOf, modeOf, prizeOf, WEEK, TRIES };
