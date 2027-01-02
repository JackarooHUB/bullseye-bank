'use strict';
// Server-side wallet: each player's coins live here, and every casino result, round payout, reward and
// purchase is decided here. The game only shows what the server sends back.
const crypto = require('node:crypto');
const R = require('./rules');
const RD = require('./rounds');
const { createWeekly } = require('./weekly');
const { createDuelRank } = require('./duelrank');
const { createPath } = require('./path');

const MAX_BET = 1e9;
const RANGE_RATE = 15;   // most coins per second per (2 + "Heavier rounds" level) a range round can pay
const TYPE_RATE = 12;    // same for Type Rush
const BLIND_RATE = 3;   // same for a range round the server couldn't replay (no log, or a log that doesn't add up)
const MINI_RATE = 5;     // same for the Games tab mini games (the page itself caps them at 4)
const MINE_COUNTS = new Set([1, 3, 5, 10]);

const seededStr = RD.seeded;

function createWallets({ store, html, log, pushTo, onFeed = () => {}, onJp = () => {}, nameOf = () => '', onDaily = () => {}, onWeek = () => {}, onRank = () => {}, onLook = () => {}, onPoints = () => {}, onDuel = () => {}, crewOf = () => null, banned }) {
  let T = R.load(html);
  const LVMAX = (() => { const m = /const LVMAX=(\d+)/.exec(html); return m ? +m[1] : 100; })();
  const levelOf = xp => Math.min(LVMAX, 1 + Math.floor((Math.sqrt(10000 + 80 * (Number(xp) || 0)) - 100) / 40));
  const xpFor = L => (L <= 1 ? 0 : ((40 * (L - 1) + 100) ** 2 - 10000) / 80);
  // XP the server allows a player to have earned: what a real round or reward can give, counted as it happens
  const ROUND_XP = 130;  // most XP one 30-second round can give
  const CLAIM_XP = { bonus: 30, ct: 50, dc: 100, duelpay: 60 };
  // what each achievement needs from the server's own counters before it can be paid
  const RANK_RUNS = { rank_silver: 3, rank_gold: 8, rank_plat: 15, rank_dia: 25, rank_master: 40 };
  const GAME_OF = { bj_natural: 'blackjack', bj_streak: 'blackjack', dice_sniper: 'dice', hilo_5: 'hi-lo', hilo_10: 'hi-lo', keno_6: 'keno', scratch_7: 'scratch' };
  const ACH_NEEDS = {
    first_round: c => c.runs >= 1, rounds_25: c => c.runs >= 25, rounds_100: c => c.runs >= 100,
    first_bet: c => c.bets >= 1, wins_25: c => c.wins >= 25, wins_100: c => c.wins >= 100, bets_500: c => c.bets >= 500,
    high_roller: c => c.maxBet >= 1000, big_win: c => c.big >= 1, jackpot: c => c.jp >= 1,
    all_games: c => T.GAME_IDS.every(g => c.g[g]), bank_10k: c => c.peak >= 10000,
    daily_1: c => c.dc >= 1, daily_7: c => c.dc >= 7, bonus_7: (c, w) => w.bonus.n >= 7,
    duel_1: c => c.du >= 1, duel_win: c => c.dw >= 1, duel_10: c => c.dw >= 10, high_stakes: c => c.hs >= 1,
  };
  function achOk(id, w) {
    const c = w.cnt, a = T.ACHM[id];
    if (c.legacy) return true;
    if (ACH_NEEDS[id]) return ACH_NEEDS[id](c, w);
    if (GAME_OF[id]) return !!c.g[GAME_OF[id]];
    if (RANK_RUNS[id]) return c.runs >= RANK_RUNS[id];
    if (a && a.g === 'range') return c.runs >= 1;
    return c.runs + c.bets >= 3;
  }
  const newCnt = () => ({ runs: 0, bets: 0, wins: 0, maxBet: 0, big: 0, jp: 0, peak: 0, dc: 0, du: 0, dw: 0, hs: 0, g: {} });
  // the player whose request is being handled right now (requests run one at a time)
  let CUR = '';
  function played(w, g, bet) { const c = w.cnt; c.bets++; c.maxBet = Math.max(c.maxBet, bet); if (g) { c.g[g] = 1; c.gn = c.gn || {}; c.gn[g] = (c.gn[g] || 0) + 1; } }
  // a big win: at least ×10 and 500 coins of profit, 5,000+ profit, or a jackpot. Kept for the player's profile (last 5),
  // and shown in everyone's activity feed unless the player turned that off.
  const isBig = (bet, ret) => (ret >= bet * 10 && ret - bet >= 500) || ret - bet >= 5000;
  function bigWin(uid, w, g, bet, ret, jp) {
    if (!uid || !g) return;
    const e = { g, b: bet, r: ret, t: Date.now() }; if (jp) e.jp = 1;
    w.bw = [e, ...(Array.isArray(w.bw) ? w.bw : [])].slice(0, 5);
    if (!(w.pf && w.pf.hideFeed)) try { onFeed(uid, e); } catch (err) { log('[feed]', err.message); }
  }
  function won(w, bet, ret, g, uid = CUR) { const c = w.cnt; if (ret > bet) c.wins++; if (ret >= bet * 10) c.big++; if (isBig(bet, ret)) bigWin(uid, w, g, bet, ret); }
  const cache = new Map();   // uid -> wallet
  const live = new Map();    // uid -> { crash, mines, bj, hl, shoe }  (hands in play; kept in memory)
  const duels = new Map();   // duel id -> { stakes: {uid: stake}, started: {uid: true}, paid: false, ts }

  const path = uid => 'data/users/' + uid + '/wallet';
  // gifts: 10 to 1,000 coins each; send up to 1,000 and receive up to 2,000 a day (UTC); level 5 and two days old to send
  const GIFT = { min: 10, max: 1000, sendDay: 1000, recvDay: 2000, lvl: 5, age: 2 * 86400000 };
  const frOf = uid => { try { const sv = store.get('data/users/' + uid + '/save'), fr = sv && JSON.parse(sv.data.json).fr; return Array.isArray(fr) ? fr.map(f => f && f.u).filter(x => typeof x === 'string') : []; } catch { return []; } };
  const friendsBoth = (a, b) => frOf(a).includes(b) && frOf(b).includes(a);
  const fail = code => { const e = new Error(code); e.code = code; throw e; };
  const int = v => (Number.isFinite(+v) ? Math.floor(+v) : NaN);

  function dayFor(tz, back = 0) {
    const off = Math.max(-840, Math.min(840, Number(tz) || 0));
    const d = new Date(Date.now() - off * 60000 - back * 86400000);
    return d.toISOString().slice(0, 10);
  }

  // ---- loading: a new wallet starts from the player's existing save (capped), so nobody loses progress
  function get(uid) {
    let w = cache.get(uid);
    if (w) return w;
    const doc = store.get(path(uid));
    if (doc) w = doc.data;
    else {
      let s = {};
      try { const sv = store.get('data/users/' + uid + '/save'); if (sv) s = JSON.parse(sv.data.json) || {}; } catch { s = {}; }
      const clampLv = (v, max) => Math.max(0, Math.min(max, int(v) || 0));
      const got = s.ach && s.ach.got && typeof s.ach.got === 'object' ? Object.keys(s.ach.got).filter(id => T.ACHM[id]) : [];
      w = {
        v: 1,
        coins: Math.max(0, Math.min(1e6, int(s.coins) >= 0 ? int(s.coins) : 100)),
        lv: { value: clampLv(s.lv && s.lv.value, 10), time: clampLv(s.lv && s.lv.time, 6), combo: clampLv(s.lv && s.lv.combo, 6) },
        jp: Math.max(T.JP0, Math.min(1e6, int(s.jp) || T.JP0)),
        bonus: { last: String(s.bonus && s.bonus.last || '').slice(0, 10), n: Math.max(0, Math.min(1e5, int(s.bonus && s.bonus.n) || 0)) },
        ach: Object.fromEntries(got.map(id => [id, 1])),
        lvl0: levelOf(s.xp && s.xp.t), lvl: {},
        ct: { day: '', got: [] }, dc: '', du: { day: '', paid: 0 },
        open: {}, runs: {}, made: Date.now(),
        cnt: newCnt(),
      };
      w.xb = xpFor(w.lvl0);
      log('[wallet] new', uid, w.coins, 'coins');
    }
    // wallets made before the server kept counters: keep paying what they had, and allow the next level up
    if (!w.cnt) { w.cnt = Object.assign(newCnt(), { legacy: 1 }); }
    if (w.xb == null) { const top = Math.max(w.lvl0 || 1, ...Object.keys(w.lvl || {}).map(Number)); w.xb = xpFor(top + 1); }
    cache.set(uid, w);
    return w;
  }
  const put = (uid, w) => store.set(path(uid), w);

  // ---------- the shop: w.own lists what the player bought here ----------
  const shopItem = (k, id) => { const c = Object.hasOwn(T.COS, k) && T.COS[k]; return c && typeof id === 'string' && Object.hasOwn(c, id) ? c[id] : null; };
  const ownsIt = (w, k, id) => { const it = shopItem(k, id); if (!it) return false; return (!it.p && !it.sp) || !!(w.own && w.own[k + ':' + id]); };
  // what a player shows on the boards: anything they don't have turns into the free one
  const wears = (uid, k, id) => (ownsIt(get(uid), k, id) ? id : Object.keys(T.COS[k] || {})[0] || '');
  // The old locker's items are gone. Once, when this version first starts, everyone gets back what theirs cost,
  // read from the saves as they were at that moment, so nobody can add items to a save afterwards to be paid for them.
  function shopMove() {
    if (store.get('sys/shop-v2')) return;
    const OLD = require('./old-prices.json'); let players = 0, coins = 0;
    for (const p of store.paths('data/users/')) {
      const m = /^data\/users\/([^/]+)\/save$/.exec(p); if (!m) continue;
      let own; try { own = JSON.parse(store.get(p).data.json).cos.own; } catch { continue; }
      if (!own || typeof own !== 'object') continue;
      let back = 0; for (const k of Object.keys(OLD)) if (Object.hasOwn(own, k) && own[k]) back += OLD[k];
      if (!back) continue;
      const w = get(m[1]); w.coins += back; w.back = back; put(m[1], w); players++; coins += back;
    }
    store.set('sys/shop-v2', { at: Date.now(), players, coins });
    log('[shop] refunded', coins, 'coins to', players, 'players for old locker items');
  }

  // ---------- leaderboard numbers: worked out here from replayed rounds, never taken from the page ----------
  // w.rk = rank, w.vb = best checked score per drill (points per 60 seconds), w.tot = running totals.
  // Ranks and totals from before rounds were replayed carry over once; the old drill bests don't (nothing could check them).
  function ranked(uid, w) {
    if (w.rk) return w;
    const lb = store.get('lb/' + uid), d = lb && lb.data || {}, n = (v, max) => Math.max(0, Math.min(max, int(v) || 0));
    const games = n(d.games, 1e5), peak = n(d.peak == null ? d.rr : d.peak, games * 35);
    w.rk = { rr: n(d.rr, peak), peak, games }; w.vb = {};
    w.tot = { rounds: Math.max(n(d.rounds, 1e6), w.cnt.runs), hits: n(d.hits, 1e8), bulls: n(d.bulls, 1e8), earned: n(d.earned, 1e9), dw: Math.max(n(d.dw, 1e6), w.cnt.dw), dl: n(d.dl, 1e6), dcN: Math.max(n(d.dcN, 1e6), w.cnt.dc) };
    return w;
  }
  // a player always holds a few unused seeds, so a round can start without waiting for the server
  function seeds(w) { if (!Array.isArray(w.ns)) w.ns = []; while (w.ns.length < 3) w.ns.push('s' + crypto.randomBytes(9).toString('hex')); return w.ns; }
  const standing = w => ({ rk: w.rk, vb: w.vb, ns: seeds(w) });
  // the server's half of a leaderboard entry
  function lbOf(uid, xp) {
    const w = ranked(uid, get(uid)), o = Object.assign({}, w.rk, w.tot, { xp: Math.min(int(xp) || 0, Math.floor(w.xb * 1.1)), achN: Object.keys(w.ach || {}).length });
    if (w.tro) o.tr = w.tro;
    Object.assign(o, DR.lb(w));
    for (const m of RD.MODES) o[m] = w.vb[m] || 0;
    return o;
  }
  // how a player looks on the tournament board: the name and look the server already checked for the leaderboards
  const cardOf = u => { const lb = store.get('lb/' + u), d = lb && lb.data || {}; return { name: d.name || nameOf(u) || 'Operator', av: d.av, title: d.title, bn: d.bn, rr: d.rr || 0, xp: d.xp || 0 }; };
  const WEEK = createWeekly({ store, get, put, card: cardOf, log, banned, tell: onWeek });
  // a player's last 20 duels, newest first. Only the other player's id is kept (names are looked up when shown)
  const duNote = (w, e) => { w.dh = [Object.assign({ t: Date.now() }, e), ...(Array.isArray(w.dh) ? w.dh : [])].slice(0, 20); };
  const duList = w => (Array.isArray(w.dh) ? w.dh : []).map(e => { const c = cardOf(e.o); return Object.assign({}, e, { n: c.name, av: c.av }); });
  // the season path: points from checked rounds and daily tasks (path.js), which also count for the player's crew
  const PATH = createPath({ log, onPoints: (u, n) => onPoints(u, n) });
  const DR = createDuelRank({ duels, get, put, all: () => (store.paths ? store.paths('lb/').filter(p => { const r = store.get(p); return r && r.data && r.data.drg > 0; }).map(p => p.slice(3)) : []), note: duNote, onLook, card: cardOf, log, banned, post: (u, n) => { const lb = store.get('lb/' + u); if (lb) { store.set('lb/' + u, Object.assign({}, lb.data, n)); onRank(u); } } });
  const dcOf = uid => { const w = get(uid); return w.dcs || null; };
  const dailyOf = day => { const r = seededStr('bb-daily-' + day); return { mode: ['flick', 'grid', 'track'][Math.floor(r() * 3)], seed: 'bb-daily-' + day }; };
  // a finished duel, counted once for each player
  function duelDone(w, d, uid, r) { if (!d || !r || (d.told = d.told || {})[uid]) return; d.told[uid] = 1;
    // ranked matches are added when the server settles them
    const o = Object.keys(d.started).find(u => u !== uid), rep = d.rep || {};
    if (!d.rk && o && d.game) duNote(w, Object.assign({ o, m: d.game.mode, l: d.game.len, s: int(rep[uid]) || 0, q: int(rep[o]) || 0, r }, d.stakes[uid] ? { st: d.stakes[uid] } : {}));
    if (r === 'w') { w.cnt.dw++; w.tot.dw++; } else if (r === 'l') w.tot.dl++; }
  const L = uid => { if (!live.has(uid)) live.set(uid, {}); return live.get(uid); };

  function take(w, bet) {
    bet = int(bet);
    if (!(bet >= 1) || bet > MAX_BET) fail('bad_bet');
    if (bet > w.coins) fail('not_enough_coins');
    w.coins -= bet;
    return bet;
  }
  // ONE progressive jackpot shared by every player. Every bet of BET_MIN+ by anyone, at any casino game or live table,
  // adds exactly 0.5% of itself to the pot (no rounding up: a 1-coin minimum made tiny bets pay back over 100%), and wins
  // the whole pot with odds that grow with the bet; the day's lucky game doubles the odds, as the casino page says.
  // Only the winner's id is kept (names are looked up when shown). Requests run one at a time, so two can't win one pot.
  const JP_PATH = 'data/jackpot';
  const POT = (() => { const d = store.get(JP_PATH), v = d && d.data;
    return v && Number.isFinite(v.v) ? { v: Math.max(T.JP0, Math.min(1e8, v.v)), n: v.n | 0, in: +v.in || 0, last: v.last || null, won: Array.isArray(v.won) ? v.won : null } : { v: T.JP0, n: 0, in: 0, last: null, won: null }; })();
  const potSave = () => store.set(JP_PATH, { v: POT.v, n: POT.n, in: POT.in, last: POT.last, won: POT.won });
  // someone who hides their big wins from the feed isn't named as a jackpot winner either
  const jpName = u => { const w = get(u); return w.pf && w.pf.hideFeed ? '' : nameOf(u); };
  // the last 20 winners. Wins from before this list existed are found once, in the big wins kept on players' profiles
  function jpPast() {
    if (POT.won) return; const L = [];
    for (const p of store.paths('data/users/')) {
      const m = /^data\/users\/([^/]+)\/wallet$/.exec(p); if (!m) continue;
      const d = store.get(p), bw = d && d.data && d.data.bw;
      for (const e of Array.isArray(bw) ? bw : []) if (e && e.jp) L.push({ u: m[1], v: int(e.r) || 0, t: +e.t || 0, g: String(e.g || '') });
    }
    const l = POT.last; if (l && !L.some(x => x.u === l.u && x.v === l.v)) L.push({ u: l.u, v: l.v, t: l.t, g: '' });
    POT.won = L.sort((a, b) => b.t - a.t).slice(0, 20); potSave(); log('[jackpot] past winners found', POT.won.length);
  }
  const jpList = uid => ({ n: POT.n, list: (POT.won || []).map(x => { const n = jpName(x.u), o = { v: x.v, t: x.t, g: x.g }; if (x.u === uid) o.me = 1; if (n || o.me) { o.u = x.u; o.n = n || nameOf(x.u); o.av = cardOf(x.u).av; } return o; }) });
  const jpLast = () => POT.last ? { n: jpName(POT.last.u) || 'A player', v: POT.last.v, t: POT.last.t } : null;
  const jpState = () => ({ v: Math.floor(POT.v), last: jpLast() });
  function jackpot(w, bet, out, gid, tz, uid = CUR) {
    if (!(bet >= T.BET_MIN)) return;
    POT.v = Math.max(T.JP0, POT.v) + bet * .005; POT.in += bet * .005;
    const lucky = gid && gid === R.luckyId(T.GAME_IDS, dayFor(tz)) ? 2 : 1;
    if (R.rand() < Math.min(.001, bet / 1e6) * lucky) {
      const v = Math.floor(POT.v); w.coins += v; out.jpWon = v; w.cnt.jp++;
      POT.v = T.JP0; POT.n++; POT.last = { u: uid, v, t: Date.now() }; POT.won = [{ u: uid, v, t: POT.last.t, g: gid || '' }, ...(POT.won || [])].slice(0, 20);
      log('[jackpot]', uid, 'won', v, 'on', gid);
      bigWin(uid, w, gid, bet, v, true);
      potSave(); try { onJp(jpState(), { u: uid, n: jpName(uid) || 'A player', v }); } catch (err) { log('[jp]', err.message); }
    } else potSave();
  }
  const GID = { flip: 'coin-flip', slots: 'slots', plinko: 'plinko', roulette: 'roulette', dice: 'dice', keno: 'keno', scratch: 'scratch', nine: 'nine', wheel: 'wheel', limbo: 'limbo' };
  const res = (w, o) => { w.cnt.peak = Math.max(w.cnt.peak, w.coins); return Object.assign(o, { coins: w.coins, jp: Math.floor(POT.v) }); };

  // ---- a hand left unfinished (page closed, new session) is settled at what it was worth
  function settleAbandoned(uid, w, sess) {
    const st = L(uid), away = [];
    for (const g of ['mines', 'bj', 'hl', 'vp', 'tower']) {
      const h = st[g];
      if (!h || h.sess === sess) continue;
      const worth = g === 'mines' ? (h.k ? R.pay(h.bet * R.mMult(h.k, h.m)) : h.bet)
        : g === 'hl' ? (h.n ? R.pay(h.bet * h.m) : h.bet)
        : g === 'vp' ? h.bet * (R.VP_PAY[R.vpRank(h.hand)] || 0)
        : g === 'tower' ? (h.k ? R.pay(h.bet * R.towerMult(h.mode, h.k)) : h.bet)
        : bjStandValue(st, h);
      w.coins += worth; away.push({ g, bet: g === 'bj' ? bjRisk(h) : h.bet, ret: worth }); delete st[g]; delete w.open[g];
    }
    // hands the server forgot (it restarted) give the stake back
    for (const g of Object.keys(w.open || {})) if (!st[g]) { const b = int(w.open[g].bet) || 0; w.coins += b; away.push({ g, bet: b, ret: b }); delete w.open[g]; }
    return away;
  }

  // ---------- single-shot games ----------
  function single(w, a, tz) {
    const bet = take(w, a.bet), o = { g: a.g, bet };
    switch (a.g) {
      case 'flip': {
        const call = a.call === 'T' ? 'T' : 'H', r = R.rand() < .5 ? 'H' : 'T';
        o.res = r; o.ret = r === call ? R.pay(bet * 1.96) : 0; break;
      }
      case 'slots': { const out = [0, 1, 2].map(() => R.SY[R.rint(6)]); o.out = out; o.ret = R.pay(bet * R.slotPay(out)); break; }
      case 'plinko': { const path = Array.from({ length: 12 }, () => R.rint(2)); o.path = path; o.ret = R.pay(bet * R.PM[path.reduce((s, c) => s + c, 0)]); break; }
      case 'roulette': {
        const kind = R.R_KINDS.has(a.kind) ? a.kind : 'red';
        let pick = null;
        if (kind === 'num') { pick = int(a.pick); if (!(pick >= 0 && pick <= 36)) { w.coins += bet; fail('bad_pick'); } }
        const idx = R.rint(37), n = R.WO[idx];
        o.idx = idx; o.n = n; o.ret = R.rWins(kind, n, pick) ? bet * (kind === 'num' ? 36 : 2) : 0; break;
      }
      case 'dice': {
        const u = a.m !== 'o', t = Math.min(98, Math.max(2, Math.round(+a.t) || 50)), ch = u ? t : 100 - t, m = Math.floor(9800 / ch) / 100;
        const r = Math.floor(R.rand() * 10000) / 100, win = u ? r < t : r >= t;
        o.r = r; o.win = win; o.ret = win ? R.pay(bet * m) : 0; break;
      }
      case 'keno': {
        const p = Array.isArray(a.picks) ? [...new Set(a.picks.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 40))].slice(0, 10) : [];
        if (!p.length) { w.coins += bet; fail('bad_picks'); }
        const d = []; while (d.length < 10) { const x = 1 + R.rint(40); if (!d.includes(x)) d.push(x); }
        const hits = d.filter(x => p.includes(x)).length;
        o.d = d; o.hits = hits; o.ret = R.pay(bet * ((R.KPAY[p.length] || {})[hits] || 0)); break;
      }
      case 'nine': {
        const side = ['p', 'b', 't'].includes(a.side) ? a.side : 'p', sh = R.deck(8), d = R.nineDeal(() => sh.pop());
        Object.assign(o, { side, p: d.p, b: d.b, pv: d.pv, bv: d.bv, w: d.w }); o.ret = R.pay(bet * R.nineRet(side, d.w)); break;
      }
      case 'wheel': { const r = R.wheelSpin(); o.u = r.u; o.i = r.i; o.m = r.m; o.ret = R.pay(bet * r.m); break; }
      case 'limbo': { const t = R.limboTarget(a.t), r = R.crashPoint(); o.t = t; o.r = r; o.win = r >= t; o.ret = o.win ? R.pay(bet * t) : 0; break; }
      case 'scratch': { const s = R.scDeal(); o.w = s.w; o.cells = s.cells; o.ret = s.w ? R.pay(bet * s.m) : 0; break; }
      default: w.coins += bet; fail('unknown_game');
    }
    w.coins += o.ret;
    played(w, GID[a.g], bet); won(w, bet, o.ret, GID[a.g]);
    jackpot(w, bet, o, GID[a.g], tz);
    return o;
  }

  // ---------- crash: the crash point stays on the server; the round runs on the server's clock ----------
  function crashEnd(uid, h, ret, why) {
    const st = L(uid);
    if (st.crash !== h) return;
    clearTimeout(h.timer); clearTimeout(h.autoT);
    delete st.crash;
    const w = get(uid);
    delete w.open.crash;
    w.coins += ret; won(w, h.bet, ret, 'crash', uid); put(uid, w);
    h.push({ t: 'push', k: 'crash', point: h.point, ret, why, m: why === 'auto' ? h.auto : why === 'out' ? h.outM : h.point, coins: w.coins, jp: Math.floor(POT.v) });
  }

  // ---------- blackjack ----------
  // every hand comes from a freshly shuffled shoe, so counting the cards seen in earlier hands tells you nothing
  const bjDraw = st => { if (!st.shoe || !st.shoe.length) st.shoe = R.bjShoe(); return st.shoe.pop(); };
  // A hand holds one or two player hands (a split), each with its own bet. A natural only counts on an unsplit hand.
  const bjCV = c => (c.r === 'A' ? 11 : 'JQK'.includes(c.r) || c.r === '10' ? 10 : +c.r);
  function bjHandRet(h, x) {
    const p = R.bjVal(x.c), d = R.bjVal(h.d), pn = h.hands.length === 1 && R.bjNat(x.c), dn = R.bjNat(h.d), b = x.bet;
    if (pn && dn) return b; if (pn) return R.pay(b * 2.5); if (dn) return 0;
    if (p > 21) return 0; if (d > 21) return b * 2; if (p > d) return b * 2; if (p === d) return b; return 0;
  }
  // the dealer draws only if a hand is still in it: not after every hand busts, a natural, or the dealer's own blackjack
  function bjDealer(st, h) {
    const nat = h.hands.length === 1 && R.bjNat(h.hands[0].c);
    if (!nat && !R.bjNat(h.d) && h.hands.some(x => R.bjVal(x.c) <= 21)) while (R.bjVal(h.d) < 17) h.d.push(bjDraw(st));
  }
  // insurance pays 2 to 1 (three times its stake back) when the dealer has blackjack
  function bjSettle(st, h) {
    bjDealer(st, h);
    const hands = h.hands.map(x => ({ c: x.c, bet: x.bet, ret: bjHandRet(h, x) }));
    const insRet = h.insBet && R.bjNat(h.d) ? h.insBet * 3 : 0;
    return { hands, insRet, ret: hands.reduce((s, x) => s + x.ret, 0) + insRet, bet: hands.reduce((s, x) => s + x.bet, 0) + (h.insBet || 0) };
  }
  const bjRisk = h => h.hands.reduce((s, x) => s + x.bet, 0) + (h.insBet || 0);
  function bjStandValue(st, h) { return bjSettle(st, h).ret; }
  function bjFinish(uid, w, st, h, o) {
    const s = bjSettle(st, h); w.coins += s.ret; won(w, s.bet, s.ret, 'blackjack', uid); delete st.bj; delete w.open.bj;
    Object.assign(o, { done: true, p: h.hands[0].c, d: h.d, hands: s.hands, ret: s.ret, insRet: s.insRet, bet: s.bet }); return o;
  }
  // on to the next hand that still needs a decision (a 21 plays itself); past the last one, the dealer plays
  function bjNext(uid, w, st, h, o) {
    h.i++;
    while (h.i < h.hands.length && R.bjVal(h.hands[h.i].c) >= 21) h.i++;
    o.i = h.i;
    if (h.i >= h.hands.length) bjFinish(uid, w, st, h, o);
    return o;
  }
  // every action but the insurance answer waits until the insurance question is answered
  function bjCur(st) { const h = st.bj; if (!h) fail('not_in_play'); if (h.ins === 'ask') fail('insurance_first'); return h; }

  // ---------- the request handler ----------
  function handle(c, op, a) {
    const uid = c.uid, w = get(uid), st = L(uid);
    CUR = uid;
    a = a && typeof a === 'object' ? a : {};
    let o;
    switch (op) {
      case 'hello': {
        c.sess = String(a.sess || '').slice(0, 24);
        // the day (bonus, contracts, challenge) follows the player's time zone, which can only change once a week:
        // hopping zones would otherwise let you claim tomorrow's rewards today
        const tz = Math.max(-840, Math.min(840, int(a.tz) || 0));
        if (w.tz == null || (w.tz !== tz && Date.now() - (w.tzAt || 0) > 7 * 86400000)) { w.tz = tz; w.tzAt = Date.now(); }
        c.tz = w.tz;
        const away = settleAbandoned(uid, w, c.sess);
        o = { away, lv: w.lv, ach: Object.keys(w.ach), bonus: w.bonus, fs: w.fs || '', today: dayFor(c.tz), jpLast: jpLast() };
        Object.assign(o, standing(ranked(uid, w)), { dc: w.dcs || null, own: Object.keys(w.own || {}) });
        if (w.back) { o.back = w.back; delete w.back; }
        break;
      }
      case 'bal': o = { lv: w.lv }; break;
      // ranked duels: looking for a match, and how it is going (settling a match saves both players itself)
      case 'du.hist': return res(w, { list: duList(w) });
      case 'jp.list': return res(w, jpList(uid));
      case 'rk.me': return res(w, DR.me(uid));
      case 'rk.join': return res(w, DR.join(uid));
      case 'rk.off': return res(w, DR.off(uid));
      case 'rk.go': return res(w, DR.go(uid, String(a.id || '').slice(0, 60)));
      case 'rk.see': return res(w, DR.see(uid, String(a.id || '').slice(0, 60)));
      case 'week': return res(w, WEEK.view(uid, w, dayFor(c.tz)));   // only a look: nothing to save
      case 'path': o = { p: PATH.view(w) }; break;
      case 'path.claim': o = PATH.claim(w); o.p = PATH.view(w); o.own = Object.keys(w.own || {}); break;
      case 'week.seen': delete w.wkp; o = {}; break;

      // ---------- the daily free spin: one a day (in the player's own day), always a small prize ----------
      case 'freespin': {
        const day = dayFor(c.tz);
        if (w.fs === day) fail('already_spun');
        const f = R.freeSpin(); w.fs = day; w.coins += f.prize; w.cnt.fs = (w.cnt.fs || 0) + 1;
        o = { prize: f.prize, sym: f.sym, day }; break;
      }

      // ---------- video poker: deal five, hold any, draw once ----------
      case 'vp.deal': {
        if (st.vp) fail('in_play');
        const bet = take(w, a.bet), dk = R.deck(1), hand = [dk.pop(), dk.pop(), dk.pop(), dk.pop(), dk.pop()];
        st.vp = { bet, dk, hand, sess: c.sess }; w.open.vp = { bet };
        played(w, 'poker', bet); o = { bet, hand, rank: R.vpRank(hand) }; jackpot(w, bet, o, 'poker', c.tz); break;
      }
      case 'vp.draw': {
        const h = st.vp; if (!h) fail('not_in_play');
        const hold = Array.isArray(a.hold) ? a.hold.slice(0, 5).map(Boolean) : [];
        for (let i = 0; i < 5; i++) if (!hold[i]) h.hand[i] = h.dk.pop();
        const rank = R.vpRank(h.hand), ret = h.bet * (R.VP_PAY[rank] || 0);
        w.coins += ret; won(w, h.bet, ret, 'poker'); delete st.vp; delete w.open.vp;
        o = { done: true, hand: h.hand, rank, ret }; break;
      }

      // ---------- tower climb: one of three doors a floor; cash out any time after the first ----------
      case 'tower.go': {
        if (st.tower) fail('in_play');
        const mode = a.mode === 'hard' ? 'hard' : 'easy', bet = take(w, a.bet);
        st.tower = { bet, mode, k: 0, traps: R.towerTraps(mode), sess: c.sess }; w.open.tower = { bet };
        played(w, 'tower', bet); o = { bet, mode }; jackpot(w, bet, o, 'tower', c.tz); break;
      }
      case 'tower.pick': {
        const h = st.tower, d = int(a.door);
        if (!h) fail('not_in_play');
        if (!(d >= 0 && d <= 2)) fail('bad_door');
        const traps = h.traps[h.k];
        if (traps.includes(d)) { delete st.tower; delete w.open.tower; o = { trap: true, done: true, ret: 0, k: h.k, traps: h.traps }; break; }
        h.k++;
        if (h.k === R.TOWER_FLOORS) { const ret = R.pay(h.bet * R.towerMult(h.mode, h.k)); w.coins += ret; won(w, h.bet, ret, 'tower'); delete st.tower; delete w.open.tower; o = { trap: false, done: true, ret, k: h.k, traps: h.traps }; break; }
        o = { trap: false, k: h.k, safe: d }; break;
      }
      case 'tower.out': {
        const h = st.tower;
        if (!h || !h.k) fail('not_in_play');
        const ret = R.pay(h.bet * R.towerMult(h.mode, h.k)); w.coins += ret; won(w, h.bet, ret, 'tower'); delete st.tower; delete w.open.tower;
        o = { done: true, ret, k: h.k, traps: h.traps }; break;
      }

      // ---------- friends: gifts, the inbox, and whether your big wins show in the activity feed ----------
      case 'prefs': { w.pf = Object.assign({}, w.pf, { hideFeed: !!a.hideFeed }); o = { pf: w.pf }; break; }
      case 'gift': {
        const to = String(a.to || ''), amt = int(a.amt);
        if (!/^u_[0-9a-f]{24}$/.test(to) || to === uid) fail('bad_friend');
        if (!(amt >= GIFT.min && amt <= GIFT.max)) fail('bad_amount');
        // only between two players who have each other on their friends lists (read from both saves)
        if (!friendsBoth(uid, to)) fail('not_friends');
        // a gift needs an account that has really played: level 5 and two days old, so fresh accounts can't feed a main one
        if (levelOf(w.xb) < GIFT.lvl) fail('level_too_low');
        if (w.made && Date.now() - w.made < GIFT.age) fail('account_too_new');
        const day = dayFor(0);
        if (!w.gs || w.gs.day !== day) w.gs = { day, n: 0 };
        if (w.gs.n + amt > GIFT.sendDay) fail('send_limit');
        if (!store.get(path(to)) && !store.get('data/users/' + to + '/save')) fail('bad_friend');
        const rw = get(to);
        if (!rw.gr || rw.gr.day !== day) rw.gr = { day, n: 0 };
        if (rw.gr.n + amt > GIFT.recvDay) fail('their_limit');
        if (amt > w.coins) fail('not_enough_coins');
        w.coins -= amt; w.gs.n += amt;
        rw.coins += amt; rw.gr.n += amt; rw.cnt.peak = Math.max(rw.cnt.peak, rw.coins);
        const e = { k: 'gift', from: uid, n: nameOf(uid) || 'Operator', amt, t: Date.now() };
        rw.inbox = [e, ...(Array.isArray(rw.inbox) ? rw.inbox : [])].slice(0, 30);
        put(to, rw);
        log('[gift]', uid, '->', to, amt);
        pushTo(to, { t: 'push', k: 'gift', e, coins: rw.coins, jp: Math.floor(POT.v) });
        o = { sent: amt, left: GIFT.sendDay - w.gs.n }; break;
      }
      case 'gift.info': { const day = dayFor(0); o = { sent: w.gs && w.gs.day === day ? w.gs.n : 0, max: GIFT.sendDay, min: GIFT.min, each: GIFT.max, lvl: GIFT.lvl, ok: levelOf(w.xb) >= GIFT.lvl && !(w.made && Date.now() - w.made < GIFT.age) }; break; }
      case 'inbox': o = { list: Array.isArray(w.inbox) ? w.inbox : [], seen: w.ibs || 0, pf: w.pf || {} }; break;
      case 'inbox.seen': w.ibs = Date.now(); o = { seen: w.ibs }; break;
      case 'bet': o = single(w, a, c.tz); break;

      case 'crash.go': {
        if (st.crash) fail('in_play');
        const bet = take(w, a.bet), auto = (() => { const v = Math.floor(+a.auto * 100) / 100; return v >= 1.01 ? v : 0; })();
        const h = { bet, auto, point: R.crashPoint(), t0: Date.now(), push: m => pushTo(uid, m) };
        st.crash = h; w.open.crash = { bet };
        // the crash, or the auto cash-out, happens on the server's clock whether or not the page is still open
        h.timer = setTimeout(() => crashEnd(uid, h, 0, 'crash'), Math.min(Math.log(h.point) / .12 * 1000, 120000));
        if (auto && auto < h.point) h.autoT = setTimeout(() => crashEnd(uid, h, R.pay(bet * auto), 'auto'), Math.log(auto) / .12 * 1000);
        played(w, 'crash', bet); o = { bet }; jackpot(w, bet, o, 'crash', c.tz); break;
      }
      case 'crash.out': {
        const h = st.crash;
        if (!h) fail('not_in_play');
        // you can cash out at any multiplier the round has already reached, as long as it hasn't crashed
        const reached = R.crashAt(Date.now() - h.t0), m = Math.floor(Math.min(+a.m || 1, reached) * 100) / 100;
        if (m >= h.point) fail('crashed');
        const ret = R.pay(h.bet * m);
        h.outM = m; crashEnd(uid, h, ret, 'out');
        // the round is paid and over, so its crash point can be shown: the page keeps the curve flying up to it
        o = { m, ret, point: h.point }; break;
      }

      case 'mines.go': {
        if (st.mines) fail('in_play');
        const m = MINE_COUNTS.has(int(a.m)) ? int(a.m) : 3, bet = take(w, a.bet), mines = new Set();
        while (mines.size < m) mines.add(R.rint(25));
        st.mines = { bet, m, mines, k: 0, picked: new Set(), sess: c.sess }; w.open.mines = { bet };
        played(w, 'mines', bet); o = { bet, m }; jackpot(w, bet, o, 'mines', c.tz); break;
      }
      case 'mines.pick': {
        const h = st.mines, i = int(a.i);
        if (!h) fail('not_in_play');
        if (!(i >= 0 && i < 25) || h.picked.has(i)) fail('bad_tile');
        h.picked.add(i);
        if (h.mines.has(i)) { delete st.mines; delete w.open.mines; o = { mine: true, done: true, ret: 0, mines: [...h.mines], k: h.k }; break; }
        h.k++;
        if (h.k === 25 - h.m) { const ret = R.pay(h.bet * R.mMult(h.k, h.m)); w.coins += ret; won(w, h.bet, ret, 'mines'); delete st.mines; delete w.open.mines; o = { mine: false, done: true, ret, mines: [...h.mines], k: h.k }; break; }
        o = { mine: false, k: h.k }; break;
      }
      case 'mines.out': {
        const h = st.mines;
        if (!h || !h.k) fail('not_in_play');
        const ret = R.pay(h.bet * R.mMult(h.k, h.m)); w.coins += ret; won(w, h.bet, ret, 'mines'); delete st.mines; delete w.open.mines;
        o = { done: true, ret, mines: [...h.mines], k: h.k }; break;
      }

      case 'bj.deal': {
        if (st.bj) fail('in_play');
        st.shoe = null;
        const bet = take(w, a.bet), p = [bjDraw(st), bjDraw(st)], d = [bjDraw(st), bjDraw(st)];
        const h = { bet, hands: [{ c: p, bet }], i: 0, d, ins: 0, insBet: 0, sess: c.sess };
        st.bj = h; w.open.bj = { bet };
        played(w, 'blackjack', bet); o = { bet }; jackpot(w, bet, o, 'blackjack', c.tz);
        // the dealer shows an ace: insurance is offered before anyone looks at the hole card
        if (d[0].r === 'A') { h.ins = 'ask'; Object.assign(o, { p, d: [d[0]], ins: Math.floor(bet / 2) }); break; }
        if (R.bjNat(p) || R.bjNat(d)) { bjFinish(uid, w, st, h, o); break; }
        Object.assign(o, { p, d: [d[0]] }); break;
      }
      case 'bj.ins': {
        const h = st.bj; if (!h || h.ins !== 'ask') fail('not_in_play');
        h.ins = 0;
        const cost = Math.floor(h.bet / 2);
        if (a.take && cost >= 1) { take(w, cost); h.insBet = cost; w.open.bj = { bet: bjRisk(h) }; }
        o = { insBet: h.insBet };
        if (R.bjNat(h.d) || R.bjNat(h.hands[0].c)) bjFinish(uid, w, st, h, o);
        break;
      }
      case 'bj.hit': {
        const h = bjCur(st), x = h.hands[h.i];
        x.c.push(bjDraw(st));
        o = { card: x.c[x.c.length - 1], i: h.i };
        if (R.bjVal(x.c) >= 21) bjNext(uid, w, st, h, o);
        break;
      }
      case 'bj.stand': { const h = bjCur(st); o = {}; bjNext(uid, w, st, h, o); break; }
      case 'bj.dbl': {
        const h = bjCur(st), x = h.hands[h.i];
        if (x.c.length !== 2) fail('cant_double');
        take(w, x.bet); x.bet *= 2; w.open.bj = { bet: bjRisk(h) };
        x.c.push(bjDraw(st)); o = { card: x.c[2] }; bjNext(uid, w, st, h, o); break;
      }
      case 'bj.split': {
        // one split, on two cards of the same value; split aces get one card each
        const h = bjCur(st), x = h.hands[0];
        if (h.hands.length !== 1 || x.c.length !== 2 || bjCV(x.c[0]) !== bjCV(x.c[1])) fail('cant_split');
        take(w, x.bet);
        const [c0, c1] = x.c;
        h.hands = [{ c: [c0, bjDraw(st)], bet: x.bet }, { c: [c1, bjDraw(st)], bet: x.bet }];
        w.open.bj = { bet: bjRisk(h) };
        o = { hands: h.hands.map(y => y.c) };
        h.i = c0.r === 'A' ? h.hands.length - 1 : -1;
        bjNext(uid, w, st, h, o); break;
      }

      case 'hl.go': {
        if (st.hl) fail('in_play');
        const bet = take(w, a.bet);
        st.hl = { bet, m: 1, n: 0, cur: R.hlDraw(), sess: c.sess }; w.open.hl = { bet };
        played(w, 'hi-lo', bet); o = { bet, cur: st.hl.cur }; jackpot(w, bet, o, 'hi-lo', c.tz); break;
      }
      case 'hl.guess': {
        const h = st.hl; if (!h) fail('not_in_play');
        const k = a.k === 'lo' ? 'lo' : 'hi', opt = R.hlOpts(h.cur.v)[k], nx = R.hlDraw(), ok = opt.ok(nx.v);
        h.cur = nx;
        if (ok) { h.m *= R.hlStep(opt.p, h.n); h.n++; o = { ok, nx, m: h.m, n: h.n }; }
        else { delete st.hl; delete w.open.hl; o = { ok, nx, done: true, ret: 0, n: h.n }; }
        break;
      }
      case 'hl.skip': { const h = st.hl; if (!h) fail('not_in_play'); h.cur = R.hlDraw(); o = { cur: h.cur }; break; }
      case 'hl.out': {
        const h = st.hl; if (!h || h.n < 1) fail('not_in_play');
        const ret = R.pay(h.bet * h.m); w.coins += ret; won(w, h.bet, ret, 'hi-lo'); delete st.hl; delete w.open.hl;
        o = { done: true, ret, m: h.m, n: h.n }; break;
      }

      // ---------- range and Type Rush rounds: what a round can pay depends on how long it really ran ----------
      case 'run.start': {
        const k = a.k === 'type' ? 'type' : a.k === 'mini' ? 'mini' : 'range', len = Math.max(5, Math.min(150, Number(a.len) || 30));
        const now = Date.now(), run = { k, len, t0: now };
        for (const [id, r] of Object.entries(w.runs || {})) if (now - r.t0 > 1800000) delete w.runs[id];
        if (k === 'range' && RD.MODES.has(a.mode)) {
          run.mode = a.mode;
          if (a.kind === 'daily') {
            const day = dayFor(c.tz), q = dailyOf(day);
            if (!w.dcs || w.dcs.day !== day) w.dcs = { day, n: 0, best: 0 };
            if (w.dcs.n >= 3) fail('no_tries');
            w.dcs.n++; Object.assign(run, { kind: 'daily', day, seed: q.seed, mode: q.mode, len: 30 });
          } else if (a.kind === 'week') {
            const q = WEEK.begin(w, dayFor(c.tz)); if (q.no) fail(q.no);
            Object.assign(run, q);
          } else if (a.kind === 'duel') {
            // both players get the same targets, and each may start a duel's round once
            const id = String(a.id || '').slice(0, 60), d = duels.get(id);
            if (!d || !d.started[uid]) fail('no_duel');
            if (!d.game) d.game = { mode: a.mode, len };
            if (d.game.mode !== a.mode || d.game.len !== len) fail('other_game');
            d.runs = d.runs || {}; if (d.runs[uid]) fail('already_played'); d.runs[uid] = 1; onDuel('begin', id, uid, a.mode, len, !!d.rk);
            Object.assign(run, { kind: 'duel', id, seed: 'du-' + id });
          } else if (a.kind === 'party') Object.assign(run, { kind: 'party', seed: String(a.seed || '').slice(0, 80) });
          else { const i = seeds(w).indexOf(a.seed); if (i >= 0) { run.seed = w.ns[i]; w.ns.splice(i, 1); } }
        }
        if (Object.keys(w.runs).length >= 3) { const old = Object.entries(w.runs).sort((x, y) => x[1].t0 - y[1].t0)[0]; delete w.runs[old[0]]; }
        const tok = 'r' + R.rint(2 ** 40).toString(36);
        w.runs[tok] = run;
        o = { tok, ns: seeds(w) }; break;
      }
      case 'run.end': {
        const r = w.runs && w.runs[a.tok];
        if (!r) fail('no_round');
        delete w.runs[a.tok];
        ranked(uid, w);
        // only time no other round has already been paid for counts: running three rounds at once pays like one
        const now = Date.now(), from = Math.max(r.t0, w.rc || 0), real = Math.max(0, now - from) / 1000;
        const secs = Math.min(real, r.len + 10);
        w.rc = now;
        // the round is replayed from its log; the page's own score is never used
        let q = null, why = '';
        if (r.k === 'range') {
          const t = Number(a.t) || 0;
          if (!r.seed) why = 'no_seed'; else if (!a.log) why = 'no_log'; else if (!(t >= 0 && t <= real + 1.5)) why = 'too_fast';
          else { q = RD.replay({ mode: r.mode, seed: r.seed, dur: r.len, p: r.kind ? { shape: a.p && a.p.shape } : a.p, log: a.log, lv: w.lv }); if (!q.ok) { why = q.why; q = null; } else if (q.end > t + .1) { why = 'bad_time'; q = null; } }
          if (why) log('[round not counted]', uid, r.mode || '?', r.kind || 'solo', why);
        }
        const full = !a.quit && (Number(a.t) || 0) >= r.len - .1;
        w.xb = (w.xb || 0) + ROUND_XP * Math.min(1, secs / 30) * (why || r.k !== 'range' ? .5 : q && !q.hits && q.onT < 1 ? 0 : 1);
        if (secs >= r.len * .9) w.cnt.runs++;
        const cap = Math.floor((r.k === 'type' ? TYPE_RATE : r.k === 'mini' ? MINI_RATE : q ? RANGE_RATE : BLIND_RATE) * (2 + w.lv.value) * secs);
        const asked = Math.max(0, q ? q.earned : int(a.earned) || 0), paid = Math.min(asked, cap);
        if (asked > cap) log('[capped]', uid, r.k, 'asked', asked, 'paid', paid, 'in', secs.toFixed(1), 's');
        w.coins += paid; w.tot.rounds++;
        o = { paid, capped: asked > cap };
        if (q) {
          w.tot.earned += paid; w.tot.hits += q.hits; w.tot.bulls += q.bulls;
          // play no person can manage stays off the boards, and the owner sees it on the player's admin page
          if (q.odd) { w.odd = { n: (w.odd ? w.odd.n : 0) + 1, last: q.odd, mode: r.mode, t: now }; log('[odd round]', uid, r.mode, q.odd, q.pts); }
          o.pts = q.pts;
          if (full && !q.odd) {
            // a minute of training is worth 12 points on the season path
            if (q.hits >= r.len / 6 || q.onT >= r.len / 10) o.sp = PATH.add(uid, w, Math.min(real, r.len) / 5);
            if (r.kind === 'daily') { if (w.dcs && w.dcs.day === r.day && q.pts > w.dcs.best) { w.dcs.best = q.pts; onDaily(uid, w.dcs); } }
            // ranks and boards: solo rounds at the standard length and settings only
            else if (!r.kind && !q.custom && !a.cu && Math.abs(r.len - Math.min(120, 60 + 5 * w.lv.time)) < .01) {
              const g = RD.rankGain(w.rk.rr, r.mode, r.len, q);
              w.rk.rr += g; w.rk.peak = Math.max(w.rk.peak, w.rk.rr); w.rk.games++;
              const per60 = Math.round(q.pts * 60 / r.len);
              if (per60 > (w.vb[r.mode] || 0)) w.vb[r.mode] = per60;
              o.counted = 1;
            }
          }
        }
        if (r.kind === 'daily') { if (w.dcs && w.dcs.day === r.day) { if (full) w.dcs.done = 1; if (!full && (Number(a.t) || 0) < 1) w.dcs.n = Math.max(0, w.dcs.n - 1); o.dc = w.dcs; } }
        // leaving in the first second gives the try back
        if (r.kind === 'week') o.wk = WEEK.end(uid, w, r, full && q && !q.odd ? q.pts : 0, !full && (Number(a.t) || 0) < 1, dayFor(c.tz));
        if (r.kind === 'duel') { const d = duels.get(r.id); if (d) { d.rep = d.rep || {}; if (d.rep[uid] == null) { d.rep[uid] = full && q && !q.odd ? q.pts : d.rk && !full ? -1 : 0; onDuel('end', r.id, uid, d.rep[uid]); } } } // leaving a ranked round is a loss, even against 0
        if (why) o.why = why; else if (q && q.odd) o.why = 'odd';
        Object.assign(o, standing(w)); break;
      }

      // ---------- rewards: each one can only be claimed once, at the amount in the game's own tables ----------
      case 'claim': {
        const k = a.k, day = dayFor(c.tz);
        let pay = 0;
        if (k === 'bonus') {
          const b = w.bonus, y = dayFor(c.tz, 1);
          if (b.last === day || b.last > day) fail('claimed');
          const next = b.last === y ? b.n + 1 : 1;
          pay = T.BON[(next - 1) % 7]; w.bonus = { last: day, n: next }; PATH.add(uid, w, 5);
          o = { bonus: w.bonus };
        } else if (k === 'ct') {
          if (!T.CT[a.id] || !R.dailyIds(T.CT, day).includes(a.id)) fail('not_today');
          if (w.ct.day !== day) w.ct = { day, got: [] };
          if (w.ct.got.includes(a.id)) fail('claimed');
          w.ct.got.push(a.id); pay = T.CT[a.id].rw; if (T.CT[a.id].r) PATH.add(uid, w, 10);   // training contracts only: betting never earns points
        } else if (k === 'ach') {
          const ach = T.ACHM[a.id];
          if (!ach) fail('unknown');
          if (w.ach[a.id]) fail('claimed');
          if (!achOk(a.id, w)) fail('not_yet');
          w.ach[a.id] = 1; pay = ach.r; w.xb += ach.r * .4;
        } else if (k === 'lvl') {
          const from = int(a.from), to = int(a.to);
          if (!(from >= 2 && to >= from && to <= LVMAX)) fail('bad_level');
          // levels are paid only as far as the XP the server has seen earned, and any level held back earlier is paid
          // as soon as the XP catches up
          const top = Math.min(to, levelOf(w.xb * 1.1));
          for (let n = Math.max(2, w.lvl0 + 1); n <= top; n++) if (!w.lvl[n]) { w.lvl[n] = 1; pay += T.lvCoins(n); }
        } else if (k === 'gift') {
          // holiday gift: once a day from 1 to 28 December (the page's own window)
          const md = day.slice(5);
          if (md < '12-01' || md > '12-28') fail('not_today');
          if (w.gift === day) fail('claimed');
          w.gift = day; pay = 250;
        } else if (k === 'dc') {
          if (w.dc === day) fail('claimed');
          if (!w.dcs || w.dcs.day !== day || !w.dcs.done) fail('not_yet');
          w.dc = day; pay = 150; w.cnt.dc++; PATH.add(uid, w, 20);
        } else if (k === 'duelpay') {
          const id = String(a.id || '').slice(0, 60), d = duels.get(id);
          if (w.du.day !== day) w.du = { day, paid: 0, ids: [] };
          if (!d || !d.started[uid] || (w.du.ids || []).includes(id)) fail('claimed');
          const r = duelResult(id, uid);
          w.du.ids = (w.du.ids || []).concat(id).slice(-40);
          if (r && w.du.paid < 10) { pay = r === 'w' ? 150 : r === 'd' ? 50 : 25; w.du.paid++; }
          ranked(uid, w); duelDone(w, d, uid, r);
          o = { res: r || 'nc' };
        } else fail('unknown');
        if (CLAIM_XP[k]) w.xb += CLAIM_XP[k];
        w.coins += pay; o = Object.assign(o || {}, { paid: pay }); break;
      }

      // ---------- shop ----------
      case 'buy.up': {
        const u = T.UP.find(x => x.k === a.k);
        if (!u) fail('unknown');
        if ((w.lv[u.k] || 0) >= u.max) fail('maxed');
        const price = Math.round(u.base * 2.5 ** (w.lv[u.k] || 0));
        if (w.coins < price) fail('not_enough_coins');
        w.coins -= price; w.lv[u.k] = (w.lv[u.k] || 0) + 1;
        o = { price, lv: w.lv }; break;
      }
      case 'shop.buy': {
        const it = shopItem(a.k, a.id); if (!it || !it.p) fail('unknown');
        if (ownsIt(w, a.k, a.id)) fail('owned');
        if (it.p > w.coins) fail('not_enough_coins');
        w.coins -= it.p; w.own = Object.assign({}, w.own, { [a.k + ':' + a.id]: Date.now() });
        o = { spent: it.p, own: Object.keys(w.own) }; break;
      }
      case 'spend': {
        const amt = int(a.amt);
        if (!(amt >= 1) || amt > MAX_BET) fail('bad_amount');
        if (amt > w.coins) fail('not_enough_coins');
        w.coins -= amt; o = { spent: amt }; break;
      }

      // ---------- duel stakes: held by the server, paid to whoever the server saw win ----------
      case 'esc.take': {
        const id = String(a.id || '').slice(0, 60), stake = int(a.stake);
        if (!/^[A-Za-z0-9_-]{4,60}$/.test(id) || !(stake >= 1)) fail('bad_stake');
        if (stake > w.coins) fail('not_enough_coins');
        let d = duels.get(id);
        if (!d) { d = { stakes: {}, started: {}, paid: false, ts: Date.now() }; duels.set(id, d); }
        if (d.rk) fail('ranked');
        if (d.stakes[uid]) fail('already_staked');
        if (Object.keys(d.stakes).length >= 2) fail('duel_full');
        w.coins -= stake; d.stakes[uid] = stake;
        o = {}; break;
      }
      case 'esc.start': {
        const did = String(a.id || '').slice(0, 60);
        if (!/^[A-Za-z0-9_-]{4,60}$/.test(did)) fail('bad_duel');
        let d = duels.get(did);
        if (!d) { d = { stakes: {}, started: {}, paid: false, ts: Date.now() }; duels.set(did, d); }
        if (d.rk) { const no = DR.start(uid, d); if (no) fail(no); }
        if (!d.started[uid]) { d.started[uid] = Date.now(); w.cnt.du++; }
        o = {}; break;
      }
      // a duel score is only ever the one the server worked out when the round ended (run.end)
      case 'esc.report': o = {}; break;
      case 'esc.settle': {
        // the server decides: won -> the whole pot, draw / no contest / never started -> your stake back, lost -> nothing
        const id = String(a.id || ''), d = duels.get(id), mine = d && d.stakes[uid];
        if (!mine) fail('no_stake');
        ranked(uid, w);
        let r = d.started[uid] ? duelResult(id, uid) : null;
        // the other player finished and this one never sent a round: that is a loss, not a refund
        if (r === null && d.started[uid] && d.rep && Object.keys(d.rep).some(u => u !== uid) && d.rep[uid] == null) r = 'l';
        duelDone(w, d, uid, r);
        let pay = 0;
        if (!d.started[uid] || r === 'd' || r === null) pay = mine;
        else if (r === 'w' && !d.paid) { pay = Object.values(d.stakes).reduce((s, v) => s + v, 0); d.paid = true; if (Object.values(d.stakes).every(v => v >= 1000)) w.cnt.hs = 1; }
        delete d.stakes[uid];
        w.coins += pay; o = { paid: pay, res: r || 'nc' }; break;
      }

      default: fail('unknown');
    }
    put(uid, w);
    return res(w, o);
  }

  // who won a duel, from the score each player's page reported for itself (null = not both in yet)
  function duelResult(id, uid) {
    const d = duels.get(id), rep = d && d.rep;
    if (!rep || rep[uid] == null) return null;
    const other = Object.entries(rep).find(([u]) => u !== uid);
    if (!other) return null;
    return rep[uid] > other[1] ? 'w' : rep[uid] === other[1] ? 'd' : 'l';
  }

  // the coins field of a save always shows the wallet, whatever the page sent
  function patchSave(uid, json) {
    try {
      const s = JSON.parse(json), w = get(uid);
      s.coins = w.coins; s.lv = Object.assign({}, s.lv || {}, w.lv); s.jp = Math.floor(POT.v);
      s.rk = Object.assign({}, ranked(uid, w).rk);
      return JSON.stringify(s);
    } catch { return json; }
  }

  setInterval(() => DR.sweep(), 5000).unref();
  setInterval(() => { const now = Date.now(); for (const [id, d] of duels) if (now - d.ts > 3 * 3600000) duels.delete(id); }, 600000).unref();

  // ---- admin only (server.js checks the caller): a player's wallet, and coins added or taken by the owner
  const exists = uid => cache.has(uid) || !!store.get(path(uid));
  function adminView(uid) {
    if (!exists(uid)) return null;
    const w = get(uid);
    return { coins: w.coins, lv: w.lv, made: w.made || 0, bonus: w.bonus, gift: w.gift || '', cnt: w.cnt, level: levelOf(w.xb), odd: w.odd || null };
  }
  function adminCoins(uid, add) {
    if (!exists(uid)) fail('no_player');
    const w = get(uid);
    w.coins = Math.max(0, Math.min(1e7, w.coins + add)); put(uid, w);
    pushTo(uid, { t: 'push', k: 'bal', coins: w.coins });
    return w.coins;
  }
  // ---- public blackjack tables (table.js deals and decides; this only moves coins)
  // a bet on a table is held in w.open.tbl while the round runs, so a server restart mid-round gives it back
  function tableTake(uid, bet, more, k = 'tbl', g = 'blackjack') {
    const w = get(uid), st = L(uid), b = take(w, bet);
    if (!more) played(w, g, b);
    st[k] = (st[k] || 0) + b; w.open[k] = { bet: st[k] };
    put(uid, w); pushTo(uid, { t: 'push', k: 'bal', coins: w.coins });
    return b;
  }
  function tablePay(uid, ret, bet, k = 'tbl', g = 'tables') {
    const w = get(uid), st = L(uid);
    w.coins += Math.max(0, Math.floor(ret)); won(w, bet, ret, g, uid); delete st[k]; delete w.open[k];
    const o = {}; jackpot(w, bet, o, g === 'tables' ? 'blackjack' : g, w.tz, uid);
    w.cnt.peak = Math.max(w.cnt.peak, w.coins);
    put(uid, w); pushTo(uid, { t: 'push', k: 'bal', coins: w.coins, jpWon: o.jpWon || 0 });
  }
  // bets taken back before a shared round starts: the coins return and nothing counts as won or lost
  function tableBack(uid, amt, k) {
    const w = get(uid), st = L(uid);
    w.coins += Math.max(0, Math.floor(amt)); delete st[k]; delete w.open[k];
    put(uid, w); pushTo(uid, { t: 'push', k: 'bal', coins: w.coins });
  }
  const levelOfUid = uid => { try { return levelOf(get(uid).xb); } catch { return 1; } };
  // what anyone may see on a player's profile: level, how long they've played, favourite games, last big wins (never coins)
  function publicOf(uid) {
    if (!cache.has(uid) && !store.get(path(uid))) return null;
    const w = get(uid), gn = (w.cnt && w.cnt.gn) || {};
    return { lvl: levelOf(w.xb), made: w.made || 0, fav: Object.entries(gn).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([g, n]) => ({ g, n })),
      big: Array.isArray(w.bw) ? w.bw : [], bdg: DR.badges(uid), cr: crewOf(uid), tn: w.tnw || 0, bets: w.cnt ? w.cnt.bets : 0, wins: w.cnt ? w.cnt.wins : 0 };
  }
  return { put, push: pushTo, tell: uid => pushTo(uid, { t: 'push', k: 'bal', coins: get(uid).coins }), card: cardOf, wears, shopMove, jpPast, rank: DR, jpState, lbOf, dcOf, handle, patchSave, get, reload: h => { T = R.load(h); }, adminView, adminCoins, tableTake, tablePay, tableBack, levelOf: levelOfUid, publicOf, week: WEEK };
}

module.exports = { createWallets };
