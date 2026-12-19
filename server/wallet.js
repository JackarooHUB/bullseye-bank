'use strict';
// Server-side wallet: each player's coins live here, and every casino result, round payout, reward and
// purchase is decided here. The game only shows what the server sends back.
const R = require('./rules');

const MAX_BET = 1e9;
const RANGE_RATE = 15;   // most coins per second per (2 + "Heavier rounds" level) a range round can pay
const TYPE_RATE = 12;    // same for Type Rush
const MINI_RATE = 5;     // same for the Games tab mini games (the page itself caps them at 4)
const MINE_COUNTS = new Set([1, 3, 5, 10]);

function createWallets({ store, html, log, pushTo }) {
  let T = R.load(html);
  const LVMAX = (() => { const m = /const LVMAX=(\d+)/.exec(html); return m ? +m[1] : 100; })();
  const levelOf = xp => Math.min(LVMAX, 1 + Math.floor((Math.sqrt(10000 + 80 * (Number(xp) || 0)) - 100) / 40));
  const xpFor = L => (L <= 1 ? 0 : ((40 * (L - 1) + 100) ** 2 - 10000) / 80);
  // XP the server allows a player to have earned: what a real round or reward can give, counted as it happens
  const ROUND_XP = 130;  // most XP one 30-second round can give
  const CLAIM_XP = { bonus: 30, ct: 50, dc: 100, duelpay: 60 };
  const DUEL_RATE = 2500; // most duel points a second (the daily challenge caps 30 seconds at 60,000)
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
  function played(w, g, bet) { const c = w.cnt; c.bets++; c.maxBet = Math.max(c.maxBet, bet); if (g) c.g[g] = 1; }
  function won(w, bet, ret) { const c = w.cnt; if (ret > bet) c.wins++; if (ret >= bet * 10) c.big++; }
  const cache = new Map();   // uid -> wallet
  const live = new Map();    // uid -> { crash, mines, bj, hl, shoe }  (hands in play; kept in memory)
  const duels = new Map();   // duel id -> { stakes: {uid: stake}, started: {uid: true}, paid: false, ts }

  const path = uid => 'data/users/' + uid + '/wallet';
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
  const L = uid => { if (!live.has(uid)) live.set(uid, {}); return live.get(uid); };

  function take(w, bet) {
    bet = int(bet);
    if (!(bet >= 1) || bet > MAX_BET) fail('bad_bet');
    if (bet > w.coins) fail('not_enough_coins');
    w.coins -= bet;
    return bet;
  }
  // every real casino bet grows this player's progressive jackpot and has a small chance to win it
  // every bet of BET_MIN+ adds exactly 0.5% of itself to the pot (no rounding up: a 1-coin minimum made tiny bets pay back
  // over 100%), and wins it with odds that grow with the bet; the day's lucky game doubles the odds, as the casino page says
  function jackpot(w, bet, out, gid, tz) {
    if (bet < T.BET_MIN) return;
    w.jp = Math.max(T.JP0, w.jp || 0) + bet * .005;
    const lucky = gid && gid === R.luckyId(T.GAME_IDS, dayFor(tz)) ? 2 : 1;
    if (R.rand() < Math.min(.001, bet / 1e6) * lucky) { const v = Math.floor(w.jp); w.coins += v; out.jpWon = v; w.jp = T.JP0; w.cnt.jp++; }
  }
  const GID = { flip: 'coin-flip', slots: 'slots', plinko: 'plinko', roulette: 'roulette', dice: 'dice', keno: 'keno', scratch: 'scratch' };
  const res = (w, o) => { w.cnt.peak = Math.max(w.cnt.peak, w.coins); return Object.assign(o, { coins: w.coins, jp: Math.floor(w.jp) }); };

  // ---- a hand left unfinished (page closed, new session) is settled at what it was worth
  function settleAbandoned(uid, w, sess) {
    const st = L(uid), away = [];
    for (const g of ['mines', 'bj', 'hl']) {
      const h = st[g];
      if (!h || h.sess === sess) continue;
      const worth = g === 'mines' ? (h.k ? Math.floor(h.bet * R.mMult(h.k, h.m)) : h.bet)
        : g === 'hl' ? (h.n ? Math.floor(h.bet * h.m) : h.bet)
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
        o.res = r; o.ret = r === call ? Math.floor(bet * 1.96) : 0; break;
      }
      case 'slots': { const out = [0, 1, 2].map(() => R.SY[R.rint(6)]); o.out = out; o.ret = Math.floor(bet * R.slotPay(out)); break; }
      case 'plinko': { const path = Array.from({ length: 12 }, () => R.rint(2)); o.path = path; o.ret = Math.floor(bet * R.PM[path.reduce((s, c) => s + c, 0)]); break; }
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
        o.r = r; o.win = win; o.ret = win ? Math.floor(bet * m) : 0; break;
      }
      case 'keno': {
        const p = Array.isArray(a.picks) ? [...new Set(a.picks.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 40))].slice(0, 10) : [];
        if (!p.length) { w.coins += bet; fail('bad_picks'); }
        const d = []; while (d.length < 10) { const x = 1 + R.rint(40); if (!d.includes(x)) d.push(x); }
        const hits = d.filter(x => p.includes(x)).length;
        o.d = d; o.hits = hits; o.ret = Math.floor(bet * ((R.KPAY[p.length] || {})[hits] || 0)); break;
      }
      case 'scratch': { const s = R.scDeal(); o.w = s.w; o.cells = s.cells; o.ret = s.w ? Math.floor(bet * s.m) : 0; break; }
      default: w.coins += bet; fail('unknown_game');
    }
    w.coins += o.ret;
    played(w, GID[a.g], bet); won(w, bet, o.ret);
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
    w.coins += ret; won(w, h.bet, ret); put(uid, w);
    h.push({ t: 'push', k: 'crash', point: h.point, ret, why, m: why === 'auto' ? h.auto : why === 'out' ? h.outM : h.point, coins: w.coins, jp: Math.floor(w.jp) });
  }

  // ---------- blackjack ----------
  // every hand comes from a freshly shuffled shoe, so counting the cards seen in earlier hands tells you nothing
  const bjDraw = st => { if (!st.shoe || !st.shoe.length) st.shoe = R.bjShoe(); return st.shoe.pop(); };
  // A hand holds one or two player hands (a split), each with its own bet. A natural only counts on an unsplit hand.
  const bjCV = c => (c.r === 'A' ? 11 : 'JQK'.includes(c.r) || c.r === '10' ? 10 : +c.r);
  function bjHandRet(h, x) {
    const p = R.bjVal(x.c), d = R.bjVal(h.d), pn = h.hands.length === 1 && R.bjNat(x.c), dn = R.bjNat(h.d), b = x.bet;
    if (pn && dn) return b; if (pn) return Math.floor(b * 2.5); if (dn) return 0;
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
    const s = bjSettle(st, h); w.coins += s.ret; won(w, s.bet, s.ret); delete st.bj; delete w.open.bj;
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
        o = { away, lv: w.lv, ach: Object.keys(w.ach), bonus: w.bonus };
        break;
      }
      case 'bal': o = { lv: w.lv }; break;
      case 'bet': o = single(w, a, c.tz); break;

      case 'crash.go': {
        if (st.crash) fail('in_play');
        const bet = take(w, a.bet), auto = (() => { const v = Math.floor(+a.auto * 100) / 100; return v >= 1.01 ? v : 0; })();
        const h = { bet, auto, point: R.crashPoint(), t0: Date.now(), push: m => pushTo(uid, m) };
        st.crash = h; w.open.crash = { bet };
        // the crash, or the auto cash-out, happens on the server's clock whether or not the page is still open
        h.timer = setTimeout(() => crashEnd(uid, h, 0, 'crash'), Math.min(Math.log(h.point) / .12 * 1000, 120000));
        if (auto && auto < h.point) h.autoT = setTimeout(() => crashEnd(uid, h, Math.floor(bet * auto), 'auto'), Math.log(auto) / .12 * 1000);
        played(w, 'crash', bet); o = { bet }; jackpot(w, bet, o, 'crash', c.tz); break;
      }
      case 'crash.out': {
        const h = st.crash;
        if (!h) fail('not_in_play');
        // you can cash out at any multiplier the round has already reached, as long as it hasn't crashed
        const reached = R.crashAt(Date.now() - h.t0), m = Math.floor(Math.min(+a.m || 1, reached) * 100) / 100;
        if (m >= h.point) fail('crashed');
        h.outM = m; crashEnd(uid, h, Math.floor(h.bet * m), 'out');
        // the round is paid and over, so its crash point can be shown: the page keeps the curve flying up to it
        o = { m, ret: Math.floor(h.bet * m), point: h.point }; break;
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
        if (h.k === 25 - h.m) { const ret = Math.floor(h.bet * R.mMult(h.k, h.m)); w.coins += ret; won(w, h.bet, ret); delete st.mines; delete w.open.mines; o = { mine: false, done: true, ret, mines: [...h.mines], k: h.k }; break; }
        o = { mine: false, k: h.k }; break;
      }
      case 'mines.out': {
        const h = st.mines;
        if (!h || !h.k) fail('not_in_play');
        const ret = Math.floor(h.bet * R.mMult(h.k, h.m)); w.coins += ret; won(w, h.bet, ret); delete st.mines; delete w.open.mines;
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
        const ret = Math.floor(h.bet * h.m); w.coins += ret; won(w, h.bet, ret); delete st.hl; delete w.open.hl;
        o = { done: true, ret, m: h.m, n: h.n }; break;
      }

      // ---------- range and Type Rush rounds: what a round can pay depends on how long it really ran ----------
      case 'run.start': {
        const k = a.k === 'type' ? 'type' : a.k === 'mini' ? 'mini' : 'range', len = Math.max(5, Math.min(120, int(a.len) || 30));
        const now = Date.now();
        for (const [id, r] of Object.entries(w.runs || {})) if (now - r.t0 > 600000) delete w.runs[id];
        if (Object.keys(w.runs).length >= 3) { const old = Object.entries(w.runs).sort((x, y) => x[1].t0 - y[1].t0)[0]; delete w.runs[old[0]]; }
        const tok = 'r' + R.rint(2 ** 40).toString(36);
        w.runs[tok] = { k, len, t0: now };
        o = { tok }; break;
      }
      case 'run.end': {
        const r = w.runs && w.runs[a.tok];
        if (!r) fail('no_round');
        delete w.runs[a.tok];
        // only time no other round has already been paid for counts: running three rounds at once pays like one
        const now = Date.now(), from = Math.max(r.t0, w.rc || 0);
        const secs = Math.max(0, Math.min(now - from, (r.len + 10) * 1000)) / 1000;
        w.rc = now;
        w.xb = (w.xb || 0) + ROUND_XP * Math.min(1, secs / 30);
        if (secs >= r.len * .9) w.cnt.runs++;
        const cap = Math.floor((r.k === 'type' ? TYPE_RATE : r.k === 'mini' ? MINI_RATE : RANGE_RATE) * (2 + w.lv.value) * secs);
        const asked = Math.max(0, int(a.earned) || 0), paid = Math.min(asked, cap);
        if (asked > cap) log('[capped]', uid, r.k, 'asked', asked, 'paid', paid, 'in', secs.toFixed(1), 's');
        w.coins += paid;
        o = { paid, capped: asked > cap }; break;
      }

      // ---------- rewards: each one can only be claimed once, at the amount in the game's own tables ----------
      case 'claim': {
        const k = a.k, day = dayFor(c.tz);
        let pay = 0;
        if (k === 'bonus') {
          const b = w.bonus, y = dayFor(c.tz, 1);
          if (b.last === day || b.last > day) fail('claimed');
          const next = b.last === y ? b.n + 1 : 1;
          pay = T.BON[(next - 1) % 7]; w.bonus = { last: day, n: next };
          o = { bonus: w.bonus };
        } else if (k === 'ct') {
          if (!T.CT[a.id] || !R.dailyIds(T.CT, day).includes(a.id)) fail('not_today');
          if (w.ct.day !== day) w.ct = { day, got: [] };
          if (w.ct.got.includes(a.id)) fail('claimed');
          w.ct.got.push(a.id); pay = T.CT[a.id].rw;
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
          w.dc = day; pay = 150; w.cnt.dc++;
        } else if (k === 'duelpay') {
          const id = String(a.id || '').slice(0, 60), d = duels.get(id);
          if (w.du.day !== day) w.du = { day, paid: 0, ids: [] };
          if (!d || !d.started[uid] || (w.du.ids || []).includes(id)) fail('claimed');
          const r = duelResult(id, uid);
          w.du.ids = (w.du.ids || []).concat(id).slice(-40);
          if (r && w.du.paid < 10) { pay = r === 'w' ? 150 : r === 'd' ? 50 : 25; w.du.paid++; }
          if (r === 'w') w.cnt.dw++;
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
        const price = Math.round(u.base * 2 ** (w.lv[u.k] || 0));
        if (w.coins < price) fail('not_enough_coins');
        w.coins -= price; w.lv[u.k] = (w.lv[u.k] || 0) + 1;
        o = { price, lv: w.lv }; break;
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
        if (!d.started[uid]) { d.started[uid] = Date.now(); w.cnt.du++; }
        o = {}; break;
      }
      case 'esc.report': {
        // each page reports its own final score once; the server compares the two
        const id = String(a.id || ''), d = duels.get(id), sc = int(a.score);
        if (!d || !d.started[uid]) fail('no_duel');
        if (!(sc >= 0 && sc <= 1e7)) fail('bad_score');
        // a score has to fit the time the round really ran: no instant finishes, no impossible totals
        const ran = (Date.now() - (+d.started[uid] || Date.now())) / 1000;
        if (ran < 10) fail('too_soon');
        if (sc > ran * DUEL_RATE) { log('[duel capped]', uid, sc, 'in', ran.toFixed(1), 's'); fail('bad_score'); }
        d.rep = d.rep || {};
        if (d.rep[uid] == null) d.rep[uid] = sc;
        o = {}; break;
      }
      case 'esc.settle': {
        // the server decides: won -> the whole pot, draw / no contest / never started -> your stake back, lost -> nothing
        const id = String(a.id || ''), d = duels.get(id), mine = d && d.stakes[uid];
        if (!mine) fail('no_stake');
        const r = d.started[uid] ? duelResult(id, uid) : null;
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
      s.coins = w.coins; s.lv = Object.assign({}, s.lv || {}, w.lv); s.jp = Math.floor(w.jp);
      return JSON.stringify(s);
    } catch { return json; }
  }

  setInterval(() => { const now = Date.now(); for (const [id, d] of duels) if (now - d.ts > 3 * 3600000) duels.delete(id); }, 600000).unref();

  // ---- admin only (server.js checks the caller): a player's wallet, and coins added or taken by the owner
  const exists = uid => cache.has(uid) || !!store.get(path(uid));
  function adminView(uid) {
    if (!exists(uid)) return null;
    const w = get(uid);
    return { coins: w.coins, lv: w.lv, made: w.made || 0, bonus: w.bonus, gift: w.gift || '', cnt: w.cnt, level: levelOf(w.xb) };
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
  function tableTake(uid, bet) {
    const w = get(uid), st = L(uid), b = take(w, bet);
    played(w, 'blackjack', b);
    st.tbl = (st.tbl || 0) + b; w.open.tbl = { bet: st.tbl };
    put(uid, w); pushTo(uid, { t: 'push', k: 'bal', coins: w.coins });
    return b;
  }
  function tablePay(uid, ret, bet) {
    const w = get(uid), st = L(uid);
    w.coins += Math.max(0, Math.floor(ret)); won(w, bet, ret); delete st.tbl; delete w.open.tbl;
    w.cnt.peak = Math.max(w.cnt.peak, w.coins);
    put(uid, w); pushTo(uid, { t: 'push', k: 'bal', coins: w.coins });
  }
  const levelOfUid = uid => { try { return levelOf(get(uid).xb); } catch { return 1; } };
  return { handle, patchSave, get, reload: h => { T = R.load(h); }, adminView, adminCoins, tableTake, tablePay, levelOf: levelOfUid };
}

module.exports = { createWallets };
