'use strict';
// Live roulette: one shared wheel. Everyone bets during a 20-second window, then one spin settles every bet.
// The server picks the number and moves the coins; pages only send bets. It runs while anyone is watching.
const R = require('./rules');

const TIMES = { bet: 20000, spin: 7000, done: 6000 };
const MIN = 10, MAX = 50000, MAX_ROUND = 250000, MAX_SPOTS = 20;
const BIG_NET = 500; // a win this big (or any straight-up number) gets a speech bubble and a line in the chat

function createWheel({ wallets, send, conns, nameOf, log = () => {}, chat = null, times = TIMES }) {
  const BET_MS = times.bet, SPIN_MS = times.spin, DONE_MS = times.done;
  const W = { id: 'wheel', name: 'Live roulette', phase: 'wait', at: 0, n: 0, idx: -1, num: null, hist: [], bets: new Map(), watch: new Set(), chat: [], wins: [], timer: null };
  const fail = code => { const e = new Error(code); e.code = code; throw e; };
  const watchers = () => { const u = new Set(); for (const c of W.watch) if (c.uid) u.add(c.uid); return u.size; };
  const fmt = n => Math.floor(n).toLocaleString('en-US');
  const KEY = (kind, pick) => kind + (kind === 'num' ? ':' + pick : '');

  function view(c) {
    const me = W.bets.get(c.uid), players = [...W.bets.entries()].sort((a, b) => b[1].tot - a[1].tot).slice(0, 12)
      .map(([u, p]) => ({ name: p.name, lvl: p.lvl, tot: p.tot, ret: W.phase === 'done' ? p.ret : null, me: u === c.uid, k: p.k }));
    const shown = W.phase === 'spin' || W.phase === 'done';
    return {
      id: W.id, name: W.name, min: MIN, max: MAX, maxRound: MAX_ROUND, phase: W.phase, n: W.n,
      left: W.at ? Math.max(0, W.at - Date.now()) : 0, span: W.phase === 'bet' ? BET_MS : W.phase === 'spin' ? SPIN_MS : DONE_MS,
      idx: shown ? W.idx : -1, num: W.phase === 'done' ? W.num : null, hist: W.hist, watching: watchers(), players, wins: W.phase === 'done' ? W.wins : [],
      mine: me ? me.list : [], myTot: me ? me.tot : 0, myRet: me && W.phase === 'done' ? me.ret : null,
    };
  }
  function push() { for (const c of W.watch) send(c, { t: 'push', k: 'lr', s: view(c) }); }
  const lobby = () => ({ id: W.id, name: W.name, phase: W.phase, players: W.bets.size, watching: watchers(), hist: W.hist.slice(0, 7), left: W.phase === 'bet' && W.at ? Math.max(0, W.at - Date.now()) : 0, min: MIN, max: MAX });
  function arm(ms, fn) { clearTimeout(W.timer); W.at = Date.now() + ms; W.timer = setTimeout(fn, ms); }

  function openBetting() {
    W.bets = new Map(); W.idx = -1; W.num = null; W.wins = [];
    if (!watchers()) { W.phase = 'wait'; W.at = 0; clearTimeout(W.timer); return; }
    W.phase = 'bet'; arm(BET_MS, closeBetting); push();
  }
  function closeBetting() {
    // nobody bet: keep the window open for whoever is watching
    if (!W.bets.size) { openBetting(); return; }
    W.phase = 'spin'; W.n++; W.idx = R.rint(37); W.num = R.WO[W.idx];
    arm(SPIN_MS, settle); push();
  }
  function settle() {
    const n = W.num;
    W.phase = 'done'; W.hist.unshift(n); if (W.hist.length > 14) W.hist.pop();
    for (const [uid, p] of W.bets) {
      let ret = 0, straight = false;
      for (const b of p.list) if (R.rWins(b.kind, n, b.pick)) { ret += b.amt * (b.kind === 'num' ? 36 : 2); if (b.kind === 'num') straight = true; }
      p.ret = ret;
      try { wallets.tablePay(uid, ret, p.tot, 'lr', 'roulette'); } catch (e) { log('[wheel pay]', uid, e.message); }
      if (ret - p.tot >= BIG_NET || (straight && ret > p.tot)) {
        const m = { id: 'w' + W.n + '-' + p.k, u: uid, n: p.name, lv: p.lvl, x: `won ${fmt(ret)} on ${n}!`, t: Date.now(), sys: 1 };
        W.wins.push({ k: p.k, ret, net: ret - p.tot });
        W.chat.push(m); if (W.chat.length > 30) W.chat.shift();
        for (const c of W.watch) send(c, { t: 'push', k: 'lrchat', m });
      }
    }
    arm(DONE_MS, openBetting); push();
  }

  function handle(c, a) {
    const op = String(a.op || '');
    switch (op) {
      case 'watch': {
        const was = W.watch.has(c);
        W.watch.add(c);
        if (W.phase === 'wait') openBetting(); else if (!was) push();
        return { s: view(c), chat: W.chat };
      }
      case 'unwatch': W.watch.delete(c); if (W.phase !== 'wait') push(); return {};
      case 'say': {
        if (!W.watch.has(c)) fail('not_here');
        if (!chat) fail('unknown');
        const m = chat.make(c, a, 'tbl');
        const p = W.bets.get(c.uid); if (p) m.k = p.k;
        W.chat.push(m); if (W.chat.length > 30) W.chat.shift();
        for (const w of W.watch) send(w, { t: 'push', k: 'lrchat', m });
        return { m };
      }
      case 'bet': {
        if (W.phase !== 'bet') fail('not_betting');
        const kind = String(a.kind || '');
        if (!R.R_KINDS.has(kind)) fail('bad_kind');
        let pick = null;
        if (kind === 'num') { pick = Math.floor(Number(a.pick)); if (!(pick >= 0 && pick <= 36)) fail('bad_pick'); }
        const amt = Math.floor(Number(a.amt));
        if (!(amt >= MIN && amt <= MAX)) fail('bad_bet');
        let p = W.bets.get(c.uid);
        if (p && p.tot + amt > MAX_ROUND) fail('round_limit');
        const key = KEY(kind, pick), spot = p && p.list.find(b => KEY(b.kind, b.pick) === key);
        if (p && !spot && p.list.length >= MAX_SPOTS) fail('too_many_bets');
        if (spot && spot.amt + amt > MAX) fail('bad_bet');
        wallets.tableTake(c.uid, amt, !!p, 'lr', 'roulette');
        if (!p) { p = { name: nameOf(c.uid) || 'Operator', lvl: wallets.levelOf(c.uid), list: [], tot: 0, ret: 0, k: W.bets.size + '-' + W.n }; W.bets.set(c.uid, p); }
        if (spot) spot.amt += amt; else p.list.push({ kind, pick, amt });
        p.tot += amt;
        W.watch.add(c);
        push(); return { tot: p.tot };
      }
      case 'clear': {
        // take your bets back before the window closes
        if (W.phase !== 'bet') fail('not_betting');
        const p = W.bets.get(c.uid); if (!p) return {};
        W.bets.delete(c.uid);
        wallets.tableBack(c.uid, p.tot, 'lr');
        push(); return {};
      }
      default: fail('unknown');
    }
  }
  function drop(c) { if (W.watch.delete(c) && W.phase !== 'wait') push(); }
  return { handle, drop, lobby, _w: W };
}

module.exports = { createWheel, TIMES };
