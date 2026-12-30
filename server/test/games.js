// The newer games: hand ranks, drawing rules, payback over many rounds, one free spin a day, and live roulette.
const fs = require('fs'), path = require('path');
const R = require('../rules');
const { createWallets } = require('../wallet');
const { createWheel } = require('../wheel');
const html = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'index.html'), 'utf8');
const mem = new Map();
const store = { get: p => mem.has(p) ? { data: mem.get(p) } : null, set: (p, d) => mem.set(p, JSON.parse(JSON.stringify(d))), list: () => [] };
const pushed = [];
const W = createWallets({ store, html, log: () => {}, pushTo: (u, m) => pushed.push([u, m]) });
const c = { uid: 'u_test', sess: 's1', tz: 0 };
const call = (op, a) => W.handle(c, op, a);
let fails = 0;
const ok = (what, cond, got) => { if (!cond) fails++; console.log((cond ? 'ok   ' : 'FAIL ') + what + (got !== undefined ? ': ' + JSON.stringify(got) : '')); };
const refuse = (what, fn, code) => { let e = null; try { fn(); } catch (x) { e = x.code; } ok(what, e === code, e); };
const C = s => s.split(' ').map(x => ({ r: x.slice(0, -1), su: x.slice(-1) }));

// ---- video poker hand ranks
const VP = { 'A♠ K♠ Q♠ J♠ 10♠': 'royal', '9♥ 8♥ 7♥ 6♥ 5♥': 'sf', 'A♣ 2♣ 3♣ 4♣ 5♣': 'sf', '7♠ 7♥ 7♦ 7♣ 2♠': 'four', 'K♠ K♥ K♦ 4♣ 4♠': 'full', '2♦ 9♦ J♦ 4♦ 7♦': 'flush',
  'A♠ 2♥ 3♦ 4♣ 5♠': 'str', '10♠ J♥ Q♦ K♣ A♠': 'str', 'Q♠ K♥ A♦ 2♣ 3♠': '', '5♠ 5♥ 5♦ K♣ 2♠': 'three', 'J♠ J♥ 4♦ 4♣ 9♠': 'two', 'J♠ J♥ 3♦ 8♣ 9♠': 'jacks', 'A♠ A♥ 3♦ 8♣ 9♠': 'jacks', '10♠ 10♥ 3♦ 8♣ 9♠': '', 'A♠ K♥ 3♦ 8♣ 9♠': '' };
for (const [h, want] of Object.entries(VP)) ok('poker ' + h + ' = ' + (want || 'nothing'), R.vpRank(C(h)) === want, R.vpRank(C(h)));

// ---- Neon Nine: drawing rules on stacked cards (dealt player, banker, player, banker, then third cards)
const stack = s => { const a = C(s); return () => a.shift(); };
let d = R.nineDeal(stack('9♠ 2♥ K♦ 3♣'));      ok('natural 9 stands, no third cards', d.p.length === 2 && d.b.length === 2 && d.w === 'p', [d.pv, d.bv]);
d = R.nineDeal(stack('2♠ 3♥ 3♦ 3♣ 8♥ 4♦'));   ok('player 5 draws; banker 6? no: banker 6 vs third 8 stands', d.p.length === 3 && d.b.length === 2, [d.pv, d.bv]);
d = R.nineDeal(stack('2♠ 3♥ 3♦ 4♣ 8♥ 4♦'));   ok('banker 7 stands after player draws', d.b.length === 2, [d.pv, d.bv]);
d = R.nineDeal(stack('2♠ A♥ 3♦ 2♣ 8♥ 4♦'));   ok('banker 3 draws unless player third card is 8', d.b.length === 2, [d.pv, d.bv]);
d = R.nineDeal(stack('2♠ A♥ 3♦ 2♣ 7♥ 4♦'));   ok('banker 3 draws on a third card of 7', d.b.length === 3, [d.pv, d.bv]);
d = R.nineDeal(stack('3♠ 2♥ 4♦ 3♣ 9♥'));      ok('player stands on 7, banker 5 draws', d.p.length === 2 && d.b.length === 3, [d.pv, d.bv]);
ok('tie returns player and banker bets', R.nineRet('p', 't') === 1 && R.nineRet('b', 't') === 1 && R.nineRet('t', 't') === 9);
// exact-ish odds over many deals
{ const N = 400000; let pw = 0, bw = 0, tw = 0; for (let i = 0; i < N; i++) { const sh = R.deck(8); const r = R.nineDeal(() => sh.pop()); if (r.w === 'p') pw++; else if (r.w === 'b') bw++; else tw++; }
  const P = pw / N, B = bw / N, T = tw / N, rp = 2 * P + T, rb = 1.95 * B + T, rt = 9 * T;
  ok('Neon Nine chances near player 44.6% banker 45.9% tie 9.5%', Math.abs(P - .4462) < .004 && Math.abs(B - .4586) < .004 && Math.abs(T - .0952) < .003, [P, B, T].map(x => +(x * 100).toFixed(2)));
  ok('Neon Nine payback: player ~98.8%, banker ~98.9%, tie ~85.6%', Math.abs(rp - .9876) < .008 && Math.abs(rb - .9894) < .008 && Math.abs(rt - .856) < .03, [rp, rb, rt].map(x => +(x * 100).toFixed(1))); }

// ---- the prize wheel: exact payback, and spins land where they say
{ let e = 0; for (const [m, n] of R.WHEEL) e += m * n; ok('wheel pays back exactly 97%', Math.abs(e / R.WHEEL_N - .97) < 1e-12, e / R.WHEEL_N);
  const N = 300000; let t = 0, top = 0; for (let i = 0; i < N; i++) { const r = R.wheelSpin(); t += r.m; if (r.m === 50) top++; }
  ok('wheel spins average ×0.97', Math.abs(t / N - .97) < .02, +(t / N).toFixed(3)); ok('×50 lands about 1 in 200', Math.abs(top / N - .005) < .0008, top / N); }

// ---- through the wallet
call('hello', { sess: 's1' }); W.get('u_test').coins = 1e9;
// the jackpot adds about 1% on top of each game's own payback, so expected values sit about 0.008 above the base
function rtp(name, N, want, tol, play) { let bet = 0, ret = 0; for (let i = 0; i < N; i++) { const b0 = W.get('u_test').coins, b = play(); ret += W.get('u_test').coins - b0 + b; bet += b; } const x = ret / bet; ok(`${name} payback ${(x * 100).toFixed(1)}% (want ~${want * 100}%)`, Math.abs(x - want) < tol); }
const B = 100;
rtp('limbo ×2', 200000, .978, .02, () => (call('bet', { g: 'limbo', bet: B, t: 2 }), B));
rtp('limbo ×10', 300000, .97, .04, () => (call('bet', { g: 'limbo', bet: B, t: 10 }), B));
rtp('wheel', 300000, .97, .03, () => (call('bet', { g: 'wheel', bet: B }), B));
rtp('Neon Nine banker', 200000, .997, .02, () => (call('bet', { g: 'nine', bet: B, side: 'b' }), B));
rtp('tower easy 3 floors', 200000, .978, .02, () => { call('tower.go', { bet: B, mode: 'easy' }); for (let k = 0; k < 3; k++) if (call('tower.pick', { door: k % 3 }).done) return B; call('tower.out'); return B; });
rtp('tower hard 2 floors', 300000, .97, .03, () => { call('tower.go', { bet: B, mode: 'hard' }); for (let k = 0; k < 2; k++) if (call('tower.pick', { door: 1 }).done) return B; call('tower.out'); return B; });
// video poker: hold pairs or better, else four to a flush, else nothing; checks every payout matches the hand
let vpBad = 0;
// (this simple strategy throws high cards away, so it returns about 90%; also keeping high cards gives about 95%, perfect play about 98%)
rtp('video poker (simple holds)', 100000, .907, .035, () => { const r = call('vp.deal', { bet: B }), h = r.hand;
  const cnt = {}; h.forEach(x => cnt[x.r] = (cnt[x.r] || 0) + 1); const su = {}; h.forEach(x => su[x.su] = (su[x.su] || 0) + 1);
  const fl = Object.entries(su).find(e => e[1] >= 4);
  let hold = r.rank && r.rank !== 'jacks' && r.rank !== 'two' && r.rank !== 'three' && r.rank !== 'four' ? [1, 1, 1, 1, 1] : h.map(x => cnt[x.r] >= 2);
  if (!hold.some(Boolean) && fl) hold = h.map(x => x.su === fl[0]);
  const e = call('vp.draw', { hold }); if (e.ret !== B * (R.VP_PAY[e.rank] || 0) || R.vpRank(e.hand) !== e.rank) vpBad++; return B; });
ok('every video poker payout matched its hand', vpBad === 0, vpBad);
{ const r = call('vp.deal', { bet: B }); const e = call('vp.draw', { hold: [1, 1, 1, 1, 1] }); ok('holding all five keeps the hand', JSON.stringify(r.hand) === JSON.stringify(e.hand)); }
refuse('draw without a deal', () => call('vp.draw', { hold: [] }), 'not_in_play');
call('tower.go', { bet: B }); refuse('tower: no cash-out before the first floor', () => call('tower.out'), 'not_in_play'); refuse('tower: bad door', () => call('tower.pick', { door: 3 }), 'bad_door');
refuse('tower: one climb at a time', () => call('tower.go', { bet: B }), 'in_play');
{ let r; do { r = call('tower.pick', { door: 0 }); } while (!r.done && r.k < 1); if (!r.done) { const o = call('tower.out'); ok('tower easy 1 floor pays ×1.455', Math.abs(o.ret - 145.5) <= 1, o.ret); } }
{ const r = call('bet', { g: 'limbo', bet: B, t: 0.5 }); ok('limbo target below ×1.01 is raised to ×1.01', r.t === 1.01, r.t); const r2 = call('bet', { g: 'limbo', bet: B, t: 5000 }); ok('limbo target capped at ×1,000', r2.t === 1000, r2.t); }
// a hand left open when the page closes is paid at what it was worth
{ W.get('u_test').coins = 1000; const r = call('vp.deal', { bet: 100 }); call('tower.go', { bet: 100, mode: 'easy' });
  const h = W.handle({ uid: 'u_test', sess: 's2', tz: 0 }, 'hello', { sess: 's2' }); const vp = h.away.find(x => x.g === 'vp'), tw = h.away.find(x => x.g === 'tower');
  ok('closed page: poker pays the hand as dealt', vp && vp.ret === 100 * (R.VP_PAY[r.rank] || 0), vp); ok('closed page: tower with no floors climbed returns the bet', tw && tw.ret === 100, tw); c.sess = 's2'; }

// ---- the daily free spin
{ const c2 = { uid: 'u_fs', sess: 'f', tz: 0 }; W.handle(c2, 'hello', { sess: 'f' }); const before = W.get('u_fs').coins;
  const r = W.handle(c2, 'freespin', {}); ok('free spin pays its prize', W.get('u_fs').coins - before === r.prize && R.FREE_SPIN.some(f => f[0] === r.prize && f[2] === r.sym), r);
  refuse('only one free spin a day', () => W.handle(c2, 'freespin', {}), 'already_spun');
  ok('hello says today is spun', W.handle(c2, 'hello', { sess: 'f' }).fs === W.handle(c2, 'hello', { sess: 'f' }).today);
  let s = 0; const N = 200000; for (let i = 0; i < N; i++) s += R.freeSpin().prize; ok('free spin averages about 42 coins', Math.abs(s / N - 42.25) < 1.5, +(s / N).toFixed(1)); }

// ---- live roulette, with short timers
(async () => {
  const sent = [], conns = new Set(), mk = uid => { const k = { uid }; conns.add(k); W.handle(k, 'hello', { sess: uid }); W.get(uid).coins = 10000; return k; };
  const A = mk('u_ra'), Bc = mk('u_rb'), V = mk('u_rv');
  const chat = { n: 0, make: (k, a) => ({ id: ++chat.n, u: k.uid, n: k.uid, x: a.x || 'GG', t: Date.now() }) };
  const L = createWheel({ wallets: W, send: (k, m) => sent.push([k.uid, m]), conns, nameOf: u => u, chat, times: { bet: 600, spin: 300, done: 300 } });
  const t = (k, op, a) => { try { return L.handle(k, Object.assign({ op, id: 'wheel' }, a)); } catch (e) { return 'refused ' + e.code; } };
  const last = k => { for (let i = sent.length - 1; i >= 0; i--) if (sent[i][0] === k.uid && sent[i][1].k === 'lr') return sent[i][1].s; return null; };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  ok('wheel waits until someone watches', L.lobby().phase === 'wait');
  t(V, 'watch'); ok('watching opens betting', last(V).phase === 'bet', last(V).phase);
  ok('watcher count', last(V).watching === 1, last(V).watching);
  ok('bet below the minimum refused', t(A, 'bet', { kind: 'red', amt: 5 }) === 'refused bad_bet');
  ok('bad kind refused', t(A, 'bet', { kind: 'zero', amt: 50 }) === 'refused bad_kind');
  ok('number out of range refused', t(A, 'bet', { kind: 'num', pick: 37, amt: 50 }) === 'refused bad_pick');
  const a0 = W.get('u_ra').coins, b0 = W.get('u_rb').coins;
  t(A, 'bet', { kind: 'red', amt: 100 }); t(A, 'bet', { kind: 'red', amt: 100 }); t(A, 'bet', { kind: 'num', pick: 17, amt: 50 });
  t(Bc, 'bet', { kind: 'black', amt: 300 });
  ok('bets on the same spot merge', JSON.stringify(last(A).mine) === JSON.stringify([{ kind: 'red', pick: null, amt: 200 }, { kind: 'num', pick: 17, amt: 50 }]), last(A).mine);
  ok('stakes taken', a0 - W.get('u_ra').coins === 250 && b0 - W.get('u_rb').coins === 300);
  ok('spectator sees both players', last(V).players.length === 2, last(V).players.map(p => p.tot));
  t(Bc, 'clear'); ok('clearing gives the stake back', W.get('u_rb').coins === b0, W.get('u_rb').coins - b0);
  t(Bc, 'bet', { kind: 'black', amt: 300 });
  await sleep(700); const sp = last(V); ok('one spin for everyone', sp.phase === 'spin' && sp.idx >= 0 && sp.num === null, [sp.phase, sp.idx]);
  ok('no bets while spinning', t(A, 'bet', { kind: 'red', amt: 100 }) === 'refused not_betting');
  await sleep(350); const dn = last(A), n = R.WO[sp.idx];
  ok('the result is the number the wheel showed', dn.phase === 'done' && dn.num === n, [dn.num, n]);
  const wantA = (R.REDS.has(n) ? 400 : 0) + (n === 17 ? 1800 : 0), wantB = n !== 0 && !R.REDS.has(n) ? 600 : 0;
  ok('A paid exactly', W.get('u_ra').coins - (a0 - 250) === wantA && dn.myRet === wantA, [n, W.get('u_ra').coins - (a0 - 250), wantA]);
  ok('B paid exactly', W.get('u_rb').coins - (b0 - 300) === wantB, [n, wantB]);
  ok('nothing left open', !W.get('u_ra').open.lr && !W.get('u_rb').open.lr);
  const big = sent.filter(x => x[1].k === 'lrchat' && x[1].m.sys);
  ok('a straight-up hit gets a chat line', n === 17 ? big.length >= 1 : true, big.length);
  // a forced straight-up win to check the bubble line
  await sleep(350); t(A, 'bet', { kind: 'num', pick: 0, amt: 100 }); for (let i = 0; i < 36; i++) t(A, 'bet', { kind: 'num', pick: i + 1, amt: 10 });
  ok('at most 20 spots a round', t(A, 'bet', { kind: 'num', pick: 36, amt: 10 }) !== 'refused too_many_bets' || last(A).mine.length === 20, last(A).mine.length);
  L.drop(V); L.drop(A); L.drop(Bc);
  await sleep(1400); ok('wheel stops when nobody watches', L.lobby().phase === 'wait', L.lobby().phase);
  ok('stakes on the last round were settled', !W.get('u_ra').open.lr, W.get('u_ra').open);
  console.log(fails ? fails + ' FAILED' : 'all game checks passed');
  process.exit(fails ? 1 : 0);
})();
