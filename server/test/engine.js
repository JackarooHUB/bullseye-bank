// Plays every casino game many times through the server wallet and prints how much each pays back.
const fs = require('fs'), path = require('path');
const { createWallets } = require('../wallet');
const html = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'index.html'), 'utf8');
const mem = new Map();
const store = { get: p => mem.has(p) ? { data: mem.get(p) } : null, set: (p, d) => mem.set(p, JSON.parse(JSON.stringify(d))), list: () => [] };
const W = createWallets({ store, html, log: () => {}, pushTo: () => {} });
const c = { uid: 'u_test', sess: 's1', tz: 0 };
const call = (op, a) => W.handle(c, op, a);
let N = +process.argv[2] || 20000;
call('hello', { sess: 's1' });
W.get('u_test').coins = 1e9;
/* prints the payback and its 95% margin: games with rare big wins need many rounds before the number means anything */
function rtp(name, play) {
  let bet = 0, ret = 0, sq = 0;
  for (let i = 0; i < N; i++) { const before = W.get('u_test').coins, b = play(), r = W.get('u_test').coins - before + b; bet += b; ret += r; sq += (r / b) ** 2; }
  const mean = ret / bet, sd = Math.sqrt(Math.max(0, sq / N - mean ** 2)), moe = 1.96 * sd / Math.sqrt(N);
  console.log(name.padEnd(10), (mean * 100).toFixed(1).padStart(6) + '%', ' ±' + (moe * 100).toFixed(1));
}
const B = 100;
rtp('flip', () => (call('bet', { g: 'flip', bet: B, call: 'H' }), B));
/* the smallest jackpot-eligible bet, many times: the pot must not pay small bets back more than they put in */
{ const n0 = N; N = Math.max(N, 1e6); rtp('flip x10', () => (call('bet', { g: 'flip', bet: 10, call: 'H' }), 10)); N = n0; }
rtp('slots', () => (call('bet', { g: 'slots', bet: B }), B));
rtp('plinko', () => (call('bet', { g: 'plinko', bet: B }), B));
rtp('roulette', () => (call('bet', { g: 'roulette', bet: B, kind: 'red' }), B));
rtp('rou num', () => (call('bet', { g: 'roulette', bet: B, kind: 'num', pick: 7 }), B));
rtp('dice', () => (call('bet', { g: 'dice', bet: B, m: 'u', t: 30 }), B));
rtp('keno', () => (call('bet', { g: 'keno', bet: B, picks: [1, 2, 3, 4, 5] }), B));
rtp('scratch', () => (call('bet', { g: 'scratch', bet: B }), B));
rtp('mines', () => { call('mines.go', { bet: B, m: 3 }); for (let k = 0; k < 3; k++) { const r = call('mines.pick', { i: k }); if (r.done) return B; } call('mines.out'); return B; });
/* Hi-Lo: always takes the likelier side, three guesses, then cashes out */
const R = require('../rules');
rtp('hilo', () => { let cur = call('hl.go', { bet: B }).cur; for (let k = 0; k < 3; k++) { const o = R.hlOpts(cur.v), r = call('hl.guess', { k: o.hi.p >= o.lo.p ? 'hi' : 'lo' }); if (r.done) return B; cur = r.nx; } call('hl.out'); return B; });
/* blackjack: a simple sensible strategy (split aces and eights, double 10-11 against a weak dealer, hit to 17 against
   7 or higher, else stand on 12+). Every hand ends in a settled answer, which says how much was staked in all. */
function bjPlay(takeIns) {
  let r = call('bj.deal', { bet: B }); if (r.done) return r.bet;
  const up = R.bjVal([r.d[0]]), cv = c => R.bjVal([c]);
  let hands = [r.p.slice()], i = 0;
  if (r.ins != null) { r = call('bj.ins', { take: takeIns }); if (r.done) return r.bet; }
  const p = hands[0];
  if (cv(p[0]) === cv(p[1]) && (p[0].r === 'A' || cv(p[0]) === 8)) { r = call('bj.split'); if (r.done) return r.bet; hands = r.hands.map(h => h.slice()); i = r.i; }
  for (;;) {
    const h = hands[i], v = R.bjVal(h);
    const op = h.length === 2 && (v === 10 || v === 11) && up < 10 ? 'bj.dbl' : v < 12 || (v < 17 && (up >= 7 || up === 11)) ? 'bj.hit' : 'bj.stand';
    r = call(op);
    if (r.done) return r.bet;
    if (r.card) h.push(r.card);
    if (r.i != null) i = r.i;
  }
}
rtp('blackjack', () => bjPlay(false));
rtp('bj + ins', () => bjPlay(true));
// rules that must refuse
const refuse = (what, f) => { try { f(); console.log('NOT REFUSED:', what); } catch (e) { console.log('refused', what.padEnd(28), e.code); } };
const w = W.get('u_test'); w.coins = 50;
refuse('bet more than you have', () => call('bet', { g: 'flip', bet: 51 }));
refuse('negative bet', () => call('bet', { g: 'flip', bet: -5 }));
refuse('cash out mines unstarted', () => call('mines.out'));
refuse('claim achievement not earned', () => call('claim', { k: 'ach', id: 'first_round' }));
refuse('daily bonus twice', () => { call('claim', { k: 'bonus' }); call('claim', { k: 'bonus' }); });
{ const md = new Date().toISOString().slice(5, 10), inSeason = md >= '12-01' && md <= '12-28'; if (inSeason) { console.log('holiday gift pays', call('claim', { k: 'gift' }).paid); refuse('holiday gift twice', () => call('claim', { k: 'gift' })); } else refuse('holiday gift out of season', () => call('claim', { k: 'gift' })); }
refuse('made-up contract', () => call('claim', { k: 'ct', id: 'nope' }));
refuse('round without start', () => call('run.end', { tok: 'zz', earned: 1e6 }));
const t = call('run.start', { k: 'range', len: 30 }).tok, r = call('run.end', { tok: t, earned: 1e6 });
console.log('instant 1,000,000-coin round paid', r.paid, 'capped', r.capped);
console.log('BON', JSON.stringify(require('../rules').load(html).BON), 'CT keys', Object.keys(require('../rules').load(html).CT).length, 'ACH', require('../rules').load(html).ACH.length);
