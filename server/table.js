'use strict';
// Public blackjack tables: a dealer run by the server, five seats, and anyone can watch.
// The server deals every card and settles every bet through the player's wallet; pages only send choices.
const R = require('./rules');

const SEATS = 5;
const INS_MS = 8000, BET_MS = 15000, TURN_MS = 20000, DEAL_MS = 1200, DEALER_MS = 900, DONE_MS = 6000, AWAY_MS = 4000;
const TABLES = [
  { id: 'lounge', name: 'Neon Lounge', min: 10, max: 5000 },
  { id: 'volt', name: 'High Voltage', min: 100, max: 50000 },
  { id: 'midnight', name: 'Midnight', min: 1000, max: 500000 },
];
const cv = c => (c.r === 'A' ? 11 : 'JQK'.includes(c.r) || c.r === '10' ? 10 : +c.r);

function createTables({ wallets, send, conns, nameOf, avOf = () => '', clOf = () => '', log, chat = null }) {
  const tables = new Map(TABLES.map(t => [t.id, { ...t, seats: Array(SEATS).fill(null), phase: 'wait', at: 0, d: [], shoe: null, turn: -1, n: 0, watch: new Set(), msg: '', chat: [] }]));
  // players watching without a seat (each player counts once, however many tabs they have open)
  const watchers = t => { const seated = new Set(t.seats.filter(Boolean).map(s => s.uid)), u = new Set(); for (const c of t.watch) if (c.uid && !seated.has(c.uid)) u.add(c.uid); return u.size; };
  const online = uid => { for (const c of conns) if (c.uid === uid) return true; return false; };
  const seatOf = uid => { for (const t of tables.values()) { const i = t.seats.findIndex(s => s && s.uid === uid); if (i >= 0) return [t, i]; } return [null, -1]; };
  const fail = code => { const e = new Error(code); e.code = code; throw e; };
  const draw = t => { if (!t.shoe || !t.shoe.length) t.shoe = R.bjShoe(); return t.shoe.pop(); };
  const val = R.bjVal, nat = R.bjNat;

  // ---- what each watcher sees: the hole card stays hidden until the dealer plays
  function view(t, c) {
    const hide = t.phase === 'play' || t.phase === 'deal' || t.phase === 'ins';
    const me = t.seats.findIndex(s => s && s.uid === c.uid);
    return {
      id: t.id, name: t.name, min: t.min, max: t.max, phase: t.phase, n: t.n, msg: t.msg,
      left: t.at ? Math.max(0, t.at - Date.now()) : 0, turn: t.turn, me, watching: watchers(t),
      d: hide && t.d.length ? [t.d[0], { r: '?', su: '?' }] : t.d, dv: hide ? null : (t.d.length ? val(t.d) : null),
      seats: t.seats.map(s => s && {
        name: s.name, av: s.av, cl: s.cl || '', lvl: s.lvl, bet: s.bet, away: !online(s.uid), leaving: !!s.leaving, i: s.i,
        ins: s.ins || 0, insAns: !!s.insAns, insRet: s.insRet || 0,
        hands: s.hands.map(h => ({ c: h.c, bet: h.bet, v: val(h.c), res: h.res || '', ret: h.ret || 0, even: !!h.even })),
      }),
    };
  }
  function push(t) { for (const c of t.watch) send(c, { t: 'push', k: 'tbl', s: view(t, c) }); }
  const lobby = () => [...tables.values()].map(t => ({ id: t.id, name: t.name, min: t.min, max: t.max, seated: t.seats.filter(Boolean).length, seats: SEATS, phase: t.phase, watching: watchers(t) }));

  // ---- the round
  function openBetting(t) {
    // seats whose player left, is gone, or sat out three rounds in a row stand up before the next round
    t.seats = t.seats.map(s => (s && (s.leaving || !online(s.uid) || s.out >= 3) ? null : s));
    for (const s of t.seats) if (s) { s.bet = 0; s.hands = []; s.i = 0; s.ins = 0; s.insAns = false; s.insRet = 0; s.av = avOf(s.uid); s.cl = clOf(s.uid); }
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
    // an ace showing: insurance (and even money on a blackjack) is offered before the dealer looks at the hole card
    if (t.d[0].r === 'A') { t.phase = 'ins'; t.at = Date.now() + INS_MS; push(t); return; }
    // a ten showing: the dealer checks for blackjack, and if it's there the round ends at once
    if (nat(t.d)) { t.msg = 'Dealer has blackjack'; return finish(t); }
    t.phase = 'play'; t.turn = -1; nextTurn(t);
  }
  // insurance answered (or the clock ran out): the dealer peeks
  function afterIns(t) {
    if (nat(t.d)) { t.msg = 'Dealer has blackjack'; return finish(t); }
    t.msg = 'No dealer blackjack';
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
    const live = t.seats.some(s => s && s.hands.some(h => val(h.c) <= 21 && !h.even && !(s.hands.length === 1 && nat(h.c))));
    if (live && val(t.d) < 17) { t.d.push(draw(t)); t.at = Date.now() + DEALER_MS; push(t); return; }
    finish(t);
  }
  // same payouts as the single-player table: blackjack 3:2, win 1:1, push returns the bet; insurance pays 2:1;
  // even money pays a blackjack 1:1 whatever the dealer has
  function finish(t) {
    const d = val(t.d), dn = nat(t.d);
    for (const s of t.seats) {
      if (!s || !s.hands.length) continue;
      let bet = 0, ret = 0;
      for (const h of s.hands) {
        const p = val(h.c), pn = s.hands.length === 1 && nat(h.c), b = h.bet;
        let r, x;
        if (h.even) { r = 'even'; x = b * 2; } else if (pn && dn) { r = 'push'; x = b; } else if (pn) { r = 'bj'; x = R.pay(b * 2.5); } else if (dn) { r = 'lose'; x = 0; }
        else if (p > 21) { r = 'bust'; x = 0; } else if (d > 21 || p > d) { r = 'win'; x = b * 2; } else if (p === d) { r = 'push'; x = b; } else { r = 'lose'; x = 0; }
        h.res = r; h.ret = x; bet += b; ret += x;
      }
      if (s.ins) { s.insRet = dn ? s.ins * 3 : 0; bet += s.ins; ret += s.insRet; }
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
        else if (t.phase === 'ins') { t.at = 0; afterIns(t); }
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
        const was = t.watch.has(c);
        for (const o of tables.values()) if (o !== t && o.watch.delete(c)) push(o);
        t.watch.add(c); c.tbl = t.id; if (!was) push(t); return { s: view(t, c), chat: t.chat };
      }
      case 'say': {
        // table chat: anyone at the table, seated or watching. Quick emotes are a fixed list.
        if (!t.watch.has(c)) fail('not_here');
        if (!chat) fail('unknown');
        const m = chat.make(c, a, 'tbl');
        if (i >= 0) m.seat = i;
        t.chat.push(m); if (t.chat.length > 30) t.chat.shift();
        for (const w of t.watch) send(w, { t: 'push', k: 'tchat', id: t.id, m });
        return { m };
      }
      case 'ins': case 'noins': case 'even': {
        if (t.phase !== 'ins' || !s || !s.hands.length) fail('no_insurance');
        if (s.insAns) fail('already_answered');
        const h = s.hands[0], bj = nat(h.c);
        if (op === 'ins') { if (bj) fail('take_even_money'); const cost = Math.floor(s.bet / 2); if (cost < 1) fail('bad_bet'); wallets.tableTake(c.uid, cost, true); s.ins = cost; }
        else if (op === 'even') { if (!bj) fail('no_blackjack'); h.even = true; }
        s.insAns = true;
        // everyone with a hand has answered: the dealer peeks now instead of waiting out the clock
        if (t.seats.every(x => !x || !x.hands.length || x.insAns || !online(x.uid) || x.leaving)) t.at = Date.now() + 400;
        push(t); return {};
      }
      case 'unwatch': t.watch.delete(c); if (c.tbl === t.id) c.tbl = null; return {};
      case 'sit': {
        const k = Math.floor(Number(a.seat));
        if (!(k >= 0 && k < SEATS)) fail('bad_seat');
        if (s) fail('already_seated');
        const [o] = seatOf(c.uid); if (o) fail('seated_elsewhere');
        if (t.seats[k]) fail('seat_taken');
        t.seats[k] = { uid: c.uid, name: nameOf(c.uid) || 'Operator', av: avOf(c.uid), cl: clOf(c.uid), lvl: wallets.levelOf(c.uid), bet: 0, hands: [], i: 0, out: 0 };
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
    }
    for (const t of tables.values()) push(t);
  }
  return { handle, drop, lobby };
}

module.exports = { createTables, TABLES };
