'use strict';
// Public blackjack tables: a dealer run by the server, five seats, and anyone can watch.
// The server deals every card and settles every bet through the player's wallet; pages only send choices.
const R = require('./rules');

const SEATS = 5;
const BET_MS = 15000, TURN_MS = 20000, DEAL_MS = 1200, DEALER_MS = 900, DONE_MS = 6000, AWAY_MS = 4000;
const TABLES = [
  { id: 'lounge', name: 'Neon Lounge', min: 10, max: 5000 },
  { id: 'volt', name: 'High Voltage', min: 100, max: 50000 },
  { id: 'midnight', name: 'Midnight', min: 1000, max: 500000 },
];
const cv = c => (c.r === 'A' ? 11 : 'JQK'.includes(c.r) || c.r === '10' ? 10 : +c.r);

function createTables({ wallets, send, conns, nameOf, log }) {
  const tables = new Map(TABLES.map(t => [t.id, { ...t, seats: Array(SEATS).fill(null), phase: 'wait', at: 0, d: [], shoe: null, turn: -1, n: 0, watch: new Set(), msg: '' }]));
  const online = uid => { for (const c of conns) if (c.uid === uid) return true; return false; };
  const seatOf = uid => { for (const t of tables.values()) { const i = t.seats.findIndex(s => s && s.uid === uid); if (i >= 0) return [t, i]; } return [null, -1]; };
  const fail = code => { const e = new Error(code); e.code = code; throw e; };
  const draw = t => { if (!t.shoe || !t.shoe.length) t.shoe = R.bjShoe(); return t.shoe.pop(); };
  const val = R.bjVal, nat = R.bjNat;

  // ---- what each watcher sees: the hole card stays hidden until the dealer plays
  function view(t, c) {
    const hide = t.phase === 'play' || t.phase === 'deal';
    const me = t.seats.findIndex(s => s && s.uid === c.uid);
    return {
      id: t.id, name: t.name, min: t.min, max: t.max, phase: t.phase, n: t.n, msg: t.msg,
      left: t.at ? Math.max(0, t.at - Date.now()) : 0, turn: t.turn, me,
      d: hide && t.d.length ? [t.d[0], { r: '?', su: '?' }] : t.d, dv: hide ? null : (t.d.length ? val(t.d) : null),
      seats: t.seats.map(s => s && {
        name: s.name, lvl: s.lvl, bet: s.bet, away: !online(s.uid), leaving: !!s.leaving, i: s.i,
        hands: s.hands.map(h => ({ c: h.c, bet: h.bet, v: val(h.c), res: h.res || '', ret: h.ret || 0 })),
      }),
    };
  }
  function push(t) { for (const c of t.watch) send(c, { t: 'push', k: 'tbl', s: view(t, c) }); }
  const lobby = () => [...tables.values()].map(t => ({ id: t.id, name: t.name, min: t.min, max: t.max, seated: t.seats.filter(Boolean).length, seats: SEATS, phase: t.phase, watching: t.watch.size }));

  // ---- the round
  function openBetting(t) {
    // seats whose player left, is gone, or sat out three rounds in a row stand up before the next round
    t.seats = t.seats.map(s => (s && (s.leaving || !online(s.uid) || s.out >= 3) ? null : s));
    for (const s of t.seats) if (s) { s.bet = 0; s.hands = []; s.i = 0; }
    t.d = []; t.turn = -1; t.msg = '';
    if (!t.seats.some(Boolean)) { t.phase = 'wait'; t.at = 0; push(t); return; }
    t.phase = 'bet'; t.at = Date.now() + BET_MS; push(t);
  }
  function deal(t) {
    const playing = t.seats.filter(s => s && s.bet > 0);
    for (const s of t.seats) if (s && !s.bet) s.out = (s.out || 0) + 1;
    if (!playing.length) { openBetting(t); return; }
    for (const s of playing) s.out = 0;
    t.n++; t.shoe = R.bjShoe(); t.d = [];
    for (const s of playing) s.hands = [{ c: [draw(t)], bet: s.bet }];
    t.d.push(draw(t));
    for (const s of playing) s.hands[0].c.push(draw(t));
    t.d.push(draw(t));
    // the dealer checks for blackjack under an ace or a ten: if it's there, the round ends at once
    if (nat(t.d)) { t.msg = 'Dealer has blackjack'; return finish(t); }
    t.phase = 'play'; t.turn = -1; nextTurn(t);
  }
  // the next seat (and hand) that still has a decision to make; a 21 or a natural plays itself
  function nextTurn(t) {
    let i = t.turn;
    const s0 = t.seats[i];
    if (s0) { s0.i++; while (s0.i < s0.hands.length && val(s0.hands[s0.i].c) >= 21) s0.i++; if (s0.i < s0.hands.length) return armTurn(t); }
    for (i = i + 1; i < SEATS; i++) {
      const s = t.seats[i];
      if (!s || !s.hands.length) continue;
      s.i = 0;
      if (s.hands.length === 1 && nat(s.hands[0].c)) continue;
      while (s.i < s.hands.length && val(s.hands[s.i].c) >= 21) s.i++;
      if (s.i < s.hands.length) { t.turn = i; return armTurn(t); }
    }
    t.turn = -1; dealerPlay(t);
  }
  function armTurn(t) { const s = t.seats[t.turn]; t.at = Date.now() + (online(s.uid) && !s.leaving ? TURN_MS : AWAY_MS); push(t); }
  function dealerPlay(t) {
    t.phase = 'dealer'; t.at = Date.now() + DEALER_MS; push(t);
  }
  // one dealer card per tick, so everyone watches them land
  function dealerStep(t) {
    const live = t.seats.some(s => s && s.hands.some(h => val(h.c) <= 21 && !(s.hands.length === 1 && nat(h.c))));
    if (live && val(t.d) < 17) { t.d.push(draw(t)); t.at = Date.now() + DEALER_MS; push(t); return; }
    finish(t);
  }
  // same payouts as the single-player table: blackjack 3:2, win 1:1, push returns the bet
  function finish(t) {
    const d = val(t.d), dn = nat(t.d);
    for (const s of t.seats) {
      if (!s || !s.hands.length) continue;
      let bet = 0, ret = 0;
      for (const h of s.hands) {
        const p = val(h.c), pn = s.hands.length === 1 && nat(h.c), b = h.bet;
        let r, x;
        if (pn && dn) { r = 'push'; x = b; } else if (pn) { r = 'bj'; x = R.pay(b * 2.5); } else if (dn) { r = 'lose'; x = 0; }
        else if (p > 21) { r = 'bust'; x = 0; } else if (d > 21 || p > d) { r = 'win'; x = b * 2; } else if (p === d) { r = 'push'; x = b; } else { r = 'lose'; x = 0; }
        h.res = r; h.ret = x; bet += b; ret += x;
      }
      try { wallets.tablePay(s.uid, ret, bet); } catch (e) { log('[table pay]', s.uid, e.message); }
    }
    t.phase = 'done'; t.turn = -1; t.at = Date.now() + DONE_MS; push(t);
  }

  // ---- the clock: every table moves on when its timer runs out
  setInterval(() => {
    const now = Date.now();
    for (const t of tables.values()) {
      if (!t.at || now < t.at) continue;
      try {
        if (t.phase === 'bet') { t.phase = 'deal'; t.at = 0; deal(t); }
        else if (t.phase === 'play') nextTurn(t);
        else if (t.phase === 'dealer') dealerStep(t);
        else if (t.phase === 'done') openBetting(t);
      } catch (e) { log('[table error]', t.id, e.stack || e.message); }
    }
  }, 200).unref();

  // ---- player requests
  function handle(c, a) {
    const op = String(a.op || '');
    if (op === 'list') return { tables: lobby() };
    const t = tables.get(String(a.id || ''));
    if (!t) fail('no_table');
    const i = t.seats.findIndex(s => s && s.uid === c.uid), s = t.seats[i];
    switch (op) {
      case 'watch': {
        for (const o of tables.values()) if (o !== t) o.watch.delete(c);
        t.watch.add(c); c.tbl = t.id; return { s: view(t, c) };
      }
      case 'unwatch': t.watch.delete(c); if (c.tbl === t.id) c.tbl = null; return {};
      case 'sit': {
        const k = Math.floor(Number(a.seat));
        if (!(k >= 0 && k < SEATS)) fail('bad_seat');
        if (s) fail('already_seated');
        const [o] = seatOf(c.uid); if (o) fail('seated_elsewhere');
        if (t.seats[k]) fail('seat_taken');
        t.seats[k] = { uid: c.uid, name: nameOf(c.uid) || 'Operator', lvl: wallets.levelOf(c.uid), bet: 0, hands: [], i: 0, out: 0 };
        t.watch.add(c); c.tbl = t.id;
        if (t.phase === 'wait') openBetting(t); else push(t);
        return { seat: k };
      }
      case 'leave': {
        if (!s) return {};
        // a bet on the table stays in play: the hand stands when its turn comes, and is paid at the end of the round
        if (s.hands.length || (t.phase === 'bet' && s.bet)) { s.leaving = true; if (t.turn === i) t.at = Date.now() + 300; }
        else t.seats[i] = null;
        if (!t.seats.some(x => x && !x.leaving) && t.phase === 'bet' && !t.seats.some(x => x && x.bet)) { t.seats = t.seats.map(() => null); t.phase = 'wait'; t.at = 0; }
        push(t); return {};
      }
      case 'bet': {
        if (!s) fail('not_seated');
        if (t.phase !== 'bet') fail('not_betting');
        if (s.bet) fail('already_bet');
        const b = Math.floor(Number(a.bet));
        if (!(b >= t.min && b <= t.max)) fail('bad_bet');
        wallets.tableTake(c.uid, b);
        s.bet = b; s.out = 0;
        // everyone here has bet: deal now instead of waiting out the clock
        if (t.seats.every(x => !x || x.bet || x.leaving || !online(x.uid))) t.at = Date.now() + DEAL_MS;
        push(t); return { bet: b };
      }
      case 'hit': case 'stand': case 'dbl': case 'split': {
        if (t.phase !== 'play' || t.turn !== i || !s) fail('not_your_turn');
        const h = s.hands[s.i];
        if (op === 'hit') { h.c.push(draw(t)); if (val(h.c) >= 21) nextTurn(t); else armTurn(t); }
        else if (op === 'stand') nextTurn(t);
        else if (op === 'dbl') {
          if (h.c.length !== 2) fail('cant_double');
          wallets.tableTake(c.uid, h.bet, true); h.bet *= 2; h.c.push(draw(t)); nextTurn(t);
        } else {
          // one split, on two cards of the same value; split aces get one card each
          if (s.hands.length !== 1 || h.c.length !== 2 || cv(h.c[0]) !== cv(h.c[1])) fail('cant_split');
          wallets.tableTake(c.uid, h.bet, true);
          const [c0, c1] = h.c;
          s.hands = [{ c: [c0, draw(t)], bet: h.bet }, { c: [c1, draw(t)], bet: h.bet }];
          if (c0.r === 'A') { s.i = s.hands.length; nextTurn(t); }
          else { s.i = -1; nextTurn(t); }
        }
        return {};
      }
      default: fail('unknown');
    }
  }
  // a player who drops off mid-turn gets a short clock, so the table does not wait out the full turn for them
  function drop(c) {
    for (const t of tables.values()) if (t.watch.delete(c)) {
      const i = t.seats.findIndex(x => x && x.uid === c.uid);
      if (i < 0) continue;
      if (t.phase === 'play' && t.turn === i && !online(c.uid)) t.at = Math.min(t.at, Date.now() + AWAY_MS);
      push(t);
    }
  }
  return { handle, drop, lobby };
}

module.exports = { createTables, TABLES };
