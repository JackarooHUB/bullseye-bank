'use strict';
// Live Crash: one shared rocket. Everyone bets during a 10-second window, then it climbs until it blows up.
// The server picks the crash point before take-off and keeps it secret, runs the clock, and moves the coins.
// Same odds as the solo game: the rocket reaches ×m with a chance of 97% ÷ m.
const R = require('./rules');

const TIMES = { bet: 10000, done: 5000 };
const MIN = 10, MAX = 50000, MAX_X = 1000;   // at ×1,000 everyone still aboard is cashed out
const BIG_NET = 500;

function createRocket({ wallets, send, conns, nameOf, log = () => {}, chat = null, times = TIMES, point = R.crashPoint }) {
  const W = { phase: 'wait', at: 0, n: 0, t0: 0, point: 0, hist: [], bets: new Map(), watch: new Set(), chat: [], timer: null, outs: new Set() };
  const fail = code => { const e = new Error(code); e.code = code; throw e; };
  const watchers = () => { const u = new Set(); for (const c of W.watch) if (c.uid) u.add(c.uid); return u.size; };
  const fmt = n => Math.floor(n).toLocaleString('en-US');
  const msTo = m => Math.log(m) / .12 * 1000;
  const aboard = () => [...W.bets.values()].filter(p => !p.out).length;

  function view(c) {
    const me = W.bets.get(c.uid), players = [...W.bets.entries()].sort((a, b) => b[1].bet - a[1].bet).slice(0, 12)
      .map(([u, p]) => ({ name: p.name, lvl: p.lvl, bet: p.bet, out: p.out || 0, ret: p.ret, me: u === c.uid, k: p.k }));
    return {
      id: 'rocket', min: MIN, max: MAX, phase: W.phase, n: W.n, left: W.phase !== 'fly' && W.at ? Math.max(0, W.at - Date.now()) : 0, span: W.phase === 'bet' ? times.bet : times.done,
      el: W.phase === 'fly' ? Date.now() - W.t0 : 0, point: W.phase === 'done' ? W.point : 0, hist: W.hist, watching: watchers(), players, count: W.bets.size,
      my: me ? { bet: me.bet, auto: me.auto, out: me.out || 0, ret: me.ret } : null,
    };
  }
  const push = () => { for (const c of W.watch) send(c, { t: 'push', k: 'rk1', s: view(c) }); };
  // cash-outs can come in bunches, so the players' list goes out at most ten times a second
  let soon = null; const pushSoon = () => { if (!soon) soon = setTimeout(() => { soon = null; push(); }, 100); };
  const lobby = () => ({ phase: W.phase, players: W.bets.size, watching: watchers(), hist: W.hist.slice(0, 6), left: W.phase === 'bet' && W.at ? Math.max(0, W.at - Date.now()) : 0, min: MIN, max: MAX });
  function arm(ms, fn) { clearTimeout(W.timer); W.at = Date.now() + ms; W.timer = setTimeout(fn, ms); }
  const say = m => { W.chat.push(m); if (W.chat.length > 30) W.chat.shift(); for (const c of W.watch) send(c, { t: 'push', k: 'rk1chat', m }); };

  function openBetting() {
    W.bets = new Map(); W.point = 0;
    if (!watchers()) { W.phase = 'wait'; W.at = 0; clearTimeout(W.timer); return; }
    W.phase = 'bet'; arm(times.bet, launch); push();
  }
  function launch() {
    if (!W.bets.size) { openBetting(); return; }
    W.phase = 'fly'; W.n++; W.point = point(); W.t0 = Date.now();
    const top = Math.min(W.point, MAX_X);
    for (const [uid, p] of W.bets) if (p.auto && p.auto < W.point) { const t = setTimeout(() => cash(uid, p, p.auto), msTo(p.auto)); W.outs.add(t); }
    arm(msTo(top), W.point > MAX_X ? () => { for (const [u, p] of W.bets) if (!p.out) cash(u, p, MAX_X, true); boom(); } : boom);
    push();
  }
  // pays one player; the last one out ends the flight, so nobody waits for a rocket with no one on it
  function cash(uid, p, m, quiet) {
    if (W.phase !== 'fly' || p.out || W.bets.get(uid) !== p) return 0;
    p.out = m; p.ret = R.pay(p.bet * m);
    try { wallets.tablePay(uid, p.ret, p.bet, 'rk1', 'crash'); } catch (e) { log('[rocket pay]', uid, e.message); }
    if (p.ret - p.bet >= BIG_NET && m >= 2) say({ id: 'r' + W.n + '-' + p.k, u: uid, n: p.name, lv: p.lvl, x: `cashed out ${fmt(p.ret)} at ×${m.toFixed(2)}!`, t: Date.now(), sys: 1 });
    if (!aboard() && !quiet) setTimeout(() => { if (W.phase === 'fly' && !aboard()) boom(); }, 600); else pushSoon();
    return p.ret;
  }
  function boom() {
    if (W.phase !== 'fly') return;
    for (const t of W.outs) clearTimeout(t); W.outs.clear();
    W.phase = 'done'; W.hist.unshift(W.point); if (W.hist.length > 14) W.hist.pop();
    for (const [uid, p] of W.bets) if (!p.out) { p.ret = 0; try { wallets.tablePay(uid, 0, p.bet, 'rk1', 'crash'); } catch (e) { log('[rocket pay]', uid, e.message); } }
    arm(times.done, openBetting); push();
  }

  function handle(c, a) {
    switch (String(a.op || '')) {
      case 'watch': {
        const was = W.watch.has(c); W.watch.add(c);
        if (W.phase === 'wait') openBetting(); else if (!was) pushSoon();
        return { s: view(c), chat: W.chat };
      }
      case 'unwatch': if (W.watch.delete(c) && W.phase !== 'wait') pushSoon(); return {};
      case 'say': {
        if (!W.watch.has(c)) fail('not_here');
        if (!chat) fail('unknown');
        const m = chat.make(c, a, 'tbl'), p = W.bets.get(c.uid); if (p) m.k = p.k;
        say(m); return { m };
      }
      case 'bet': {
        if (W.phase !== 'bet') fail('not_betting');
        if (W.bets.has(c.uid)) fail('already_in');
        const amt = Math.floor(Number(a.amt)); if (!(amt >= MIN && amt <= MAX)) fail('bad_bet');
        let auto = Math.floor(Number(a.auto || 0) * 100 + 1e-6) / 100; if (!(auto >= 1.01)) auto = 0; auto = Math.min(auto, MAX_X);
        wallets.tableTake(c.uid, amt, false, 'rk1', 'crash');
        W.bets.set(c.uid, { name: nameOf(c.uid) || 'Operator', lvl: wallets.levelOf(c.uid), bet: amt, auto, out: 0, ret: null, k: W.bets.size + '-' + W.n });
        // the first bet starts the real countdown, so others get a moment to join in
        if (W.bets.size === 1 && W.at - Date.now() < times.bet * .6) arm(times.bet * .6, launch);
        W.watch.add(c); push(); return { bet: amt, auto };
      }
      case 'clear': {
        if (W.phase !== 'bet') fail('not_betting');
        const p = W.bets.get(c.uid); if (!p) return {};
        W.bets.delete(c.uid); wallets.tableBack(c.uid, p.bet, 'rk1'); push(); return {};
      }
      case 'out': {
        // any multiplier the rocket has already reached, as long as it hasn't blown up
        const p = W.bets.get(c.uid); if (W.phase !== 'fly' || !p) fail('not_flying');
        if (p.out) fail('already_out');
        const m = Math.floor(Math.min(Number(a.m) >= 1 ? Number(a.m) : Infinity, R.crashAt(Date.now() - W.t0), MAX_X) * 100 + 1e-9) / 100;
        if (m >= W.point) fail('crashed');
        // a lower number than the rocket is at only ever costs the player, and stays close to what their screen showed
        return { m, ret: cash(c.uid, p, m) };
      }
      default: fail('unknown');
    }
  }
  function drop(c) { if (W.watch.delete(c) && W.phase !== 'wait') pushSoon(); }
  return { handle, drop, lobby, _w: W };
}

module.exports = { createRocket, TIMES, MAX_X };
