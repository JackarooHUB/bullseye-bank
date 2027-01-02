'use strict';
// Live Neon Nine: one shared table. Everyone backs Player, Banker or a tie during a 15-second window, then one deal settles
// every bet. Same cards, rules and payouts as the solo game, dealt by the server from a fresh eight-pack shoe each round.
const R = require('./rules');
const TIMES = { bet: 15000, deal: 7000, done: 6000 }, MIN = 10, MAX = 50000, SIDES = ['p', 'b', 't'], BIG_NET = 500, NAME = { p: 'Player', b: 'Banker', t: 'a tie' };

function createNine({ wallets, send, nameOf, log = () => {}, chat = null, times = TIMES, deal = () => { const s = R.deck(8); return R.nineDeal(() => s.pop()); } }) {
  const W = { phase: 'wait', at: 0, n: 0, d: null, hist: [], bets: new Map(), watch: new Set(), chat: [], timer: null };
  const fail = code => { const e = new Error(code); e.code = code; throw e; };
  const watchers = () => { const u = new Set(); for (const c of W.watch) if (c.uid) u.add(c.uid); return u.size; };
  const tot = p => p.b.p + p.b.b + p.b.t, fmt = n => Math.floor(n).toLocaleString('en-US');
  function view(c) {
    const me = W.bets.get(c.uid), all = { p: 0, b: 0, t: 0 }; for (const x of W.bets.values()) for (const s of SIDES) all[s] += x.b[s];
    return { id: 'nine', min: MIN, max: MAX, phase: W.phase, n: W.n, left: W.at ? Math.max(0, W.at - Date.now()) : 0, span: times[W.phase] || times.bet, d: W.phase === 'deal' || W.phase === 'done' ? W.d : null, hist: W.hist, watching: watchers(), all, count: W.bets.size,
      players: [...W.bets.entries()].sort((a, b) => tot(b[1]) - tot(a[1])).slice(0, 12).map(([u, p]) => ({ name: p.name, lvl: p.lvl, b: p.b, tot: tot(p), ret: W.phase === 'done' ? p.ret : null, me: u === c.uid, k: p.k })), my: me ? { b: me.b, tot: tot(me), ret: W.phase === 'done' ? me.ret : null } : null };
  }
  const push = () => { for (const c of W.watch) send(c, { t: 'push', k: 'n9', s: view(c) }); };
  const arm = (ms, fn) => { clearTimeout(W.timer); W.at = Date.now() + ms; W.timer = setTimeout(fn, ms); };
  const say = m => { W.chat.push(m); if (W.chat.length > 30) W.chat.shift(); for (const c of W.watch) send(c, { t: 'push', k: 'n9chat', m }); };
  function openBetting() {
    W.bets = new Map(); W.d = null;
    if (!watchers()) { W.phase = 'wait'; W.at = 0; clearTimeout(W.timer); return; }
    W.phase = 'bet'; arm(times.bet, closeBetting); push();
  }
  // nobody bet: keep the window open for whoever is watching
  function closeBetting() { if (!W.bets.size) return openBetting(); W.phase = 'deal'; W.n++; W.d = deal(); arm(times.deal, settle); push(); }
  function settle() {
    W.phase = 'done'; W.hist.unshift(W.d.w); if (W.hist.length > 24) W.hist.pop();
    for (const [u, p] of W.bets) {
      p.ret = SIDES.reduce((s, k) => s + (p.b[k] ? R.pay(p.b[k] * R.nineRet(k, W.d.w)) : 0), 0);
      try { wallets.tablePay(u, p.ret, tot(p), 'n9', 'nine'); } catch (e) { log('[nine pay]', u, e.message); }
      if (p.ret - tot(p) >= BIG_NET) say({ id: 'n' + W.n + '-' + p.k, u, n: p.name, lv: p.lvl, x: `won ${fmt(p.ret)} on ${NAME[W.d.w]}!`, t: Date.now(), sys: 1 });
    }
    arm(times.done, openBetting); push();
  }
  function handle(c, a) {
    switch (String(a.op || '')) {
      case 'watch': { const was = W.watch.has(c); W.watch.add(c); if (W.phase === 'wait') openBetting(); else if (!was) push(); return { s: view(c), chat: W.chat }; }
      case 'unwatch': if (W.watch.delete(c) && W.phase !== 'wait') push(); return {};
      case 'say': { if (!W.watch.has(c)) fail('not_here'); if (!chat) fail('unknown'); const m = chat.make(c, a, 'tbl'), p = W.bets.get(c.uid); if (p) m.k = p.k; say(m); return { m }; }
      case 'bet': {
        if (W.phase !== 'bet') fail('not_betting'); if (!SIDES.includes(a.side)) fail('bad_side');
        const amt = Math.floor(Number(a.amt)); if (!(amt >= MIN && amt <= MAX)) fail('bad_bet');
        let p = W.bets.get(c.uid); if (p && p.b[a.side] + amt > MAX) fail('bad_bet');
        wallets.tableTake(c.uid, amt, !!p, 'n9', 'nine');
        if (!p) W.bets.set(c.uid, p = { name: nameOf(c.uid) || 'Operator', lvl: wallets.levelOf(c.uid), b: { p: 0, b: 0, t: 0 }, ret: null, k: W.bets.size + '-' + W.n });
        // the first bet leaves others at least 9 seconds to join in
        if (W.bets.size === 1 && !tot(p) && W.at - Date.now() < times.bet * .6) arm(times.bet * .6, closeBetting);
        p.b[a.side] += amt; W.watch.add(c); push(); return { tot: tot(p) };
      }
      case 'clear': { if (W.phase !== 'bet') fail('not_betting'); const p = W.bets.get(c.uid); if (!p) return {}; W.bets.delete(c.uid); wallets.tableBack(c.uid, tot(p), 'n9'); push(); return {}; }
      default: fail('unknown');
    }
  }
  return { handle, drop: c => { if (W.watch.delete(c) && W.phase !== 'wait') push(); }, lobby: () => ({ phase: W.phase, players: W.bets.size, watching: watchers(), hist: W.hist.slice(0, 10), left: W.phase === 'bet' && W.at ? Math.max(0, W.at - Date.now()) : 0, min: MIN, max: MAX }), _w: W };
}
module.exports = { createNine, TIMES };
