'use strict';
// Live Crash: phases, money, cash-outs on the server's clock, secrecy of the crash point, and the average payback.
const { createRocket } = require('../rocket'), R = require('../rules');
let bad = 0; const ok = (n, v, w = true) => { const g = JSON.stringify(v) === JSON.stringify(w); if (!g) bad++; console.log(g ? 'ok  ' : 'BAD ', n, g ? '' : JSON.stringify(v) + ' wanted ' + JSON.stringify(w)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
function money() { const c = {}, held = {}; return { c, held, levelOf: () => 3, tableTake(u, b) { if (b > c[u]) { const e = new Error('x'); e.code = 'not_enough_coins'; throw e; } c[u] -= b; held[u] = (held[u] || 0) + b; }, tablePay(u, r, b) { if (held[u] !== b) throw new Error('held ' + held[u] + ' paid ' + b); c[u] += r; delete held[u]; }, tableBack(u, a) { c[u] += a; delete held[u]; } }; }
(async () => {
  let pt = 3; const M = money(), sent = [], A = { uid: 'a' }, B = { uid: 'b' }, D = { uid: 'd' }; M.c.a = M.c.b = 1000; M.c.d = 5;
  const L = createRocket({ wallets: M, send: (c, m) => sent.push([c.uid, JSON.parse(JSON.stringify(m))]), conns: new Set(), nameOf: u => u.toUpperCase(), times: { bet: 300, done: 500 }, point: () => pt });
  const t = (c, op, a) => { try { return L.handle(c, Object.assign({ op }, a)); } catch (e) { if (!e.code) throw e; return 'refused ' + e.code; } };
  ok('waits until someone watches', L.lobby().phase, 'wait'); ok('no bets before that', t(A, 'bet', { amt: 50 }), 'refused not_betting');
  ok('opens for a watcher', t(A, 'watch').s.phase, 'bet'); t(B, 'watch'); t(D, 'watch');
  ok('bad amounts', [t(A, 'bet', { amt: 9 }), t(A, 'bet', { amt: 50001 }), t(A, 'bet', { amt: 'x' }), t(A, 'bet', { amt: -50 }), t(D, 'bet', { amt: 50 })], ['refused bad_bet', 'refused bad_bet', 'refused bad_bet', 'refused bad_bet', 'refused not_enough_coins']);
  t(A, 'bet', { amt: 100 }); ok('taken at once', M.c.a, 900); ok('one bet a flight', t(A, 'bet', { amt: 100 }), 'refused already_in'); t(A, 'clear'); ok('taken back in full', M.c.a, 1000);
  t(A, 'bet', { amt: 100 }); t(B, 'bet', { amt: 200, auto: 1.2 }); ok('can\'t cash out on the ground', t(A, 'out'), 'refused not_flying'); await sleep(340);
  let v = t(A, 'watch').s; ok('flying', [v.phase, v.count, v.point], ['fly', 2, 0]); ok('the crash point is never sent early', !JSON.stringify(sent).includes('"point":3'));
  ok('no late bets or refunds', [t(D, 'bet', { amt: 10 }), t(A, 'clear')], ['refused not_betting', 'refused not_betting']); ok('a watcher can\'t cash out', t(D, 'out'), 'refused not_flying');
  await sleep(1700); v = t(B, 'watch').s; ok('auto cash-out pays exactly its number', [v.my.out, v.my.ret, M.c.b], [1.2, 240, 1040]);
  const o = t(A, 'out', { m: 50 }); ok('asking for more than it reached gives what it reached', o.m > 1.2 && o.m < 1.45, true); ok('paid', Math.abs(M.c.a - 900 - o.ret), 0); ok('only once', t(A, 'out'), 'refused already_out');
  await sleep(700); v = t(A, 'watch').s; ok('everyone is out: it ends and shows the point', [v.phase, v.point, v.hist], ['done', 3, [3]]); await sleep(530);
  // one that crashes
  pt = 1.1; const was = M.c.a; t(A, 'bet', { amt: 100, auto: 1.1 }); t(B, 'bet', { amt: 50, auto: 1.09 }); const wb = M.c.b; await sleep(340); await sleep(900); v = t(A, 'watch').s;
  ok('reaching the crash point itself is a loss', [v.phase, v.my.out, v.my.ret, M.c.a], ['done', 0, 0, was - 100]); ok('just under it pays', M.c.b - wb, v.players.find(p => p.name === 'B').ret); ok('nothing left held', M.held, {});
  await sleep(540); pt = 1; t(A, 'bet', { amt: 10 }); await sleep(330); ok('an instant crash', t(A, 'watch').s.phase, 'done'); await sleep(530);
  pt = 5; t(A, 'bet', { amt: 10 }); await sleep(320); await sleep(300); ok('a page can ask for a lower number it has passed', t(A, 'out', { m: 1.01 }).m, 1.01); await sleep(1150);
  // leaving while flying: the bet still plays out
  pt = 1.3; const w3 = M.c.b; t(B, 'bet', { amt: 100, auto: 1.1 }); await sleep(200); L.drop(B); await sleep(1000); ok('leaving doesn\'t stop an auto cash-out', M.c.b, w3 - 100 + 110); await sleep(1500);
  for (const c of [A, B, D]) L.drop(c); await sleep(600); ok('stops when nobody watches', L.lobby().phase, 'wait');
  // the payback of any plan is 97%
  for (const x of [1.2, 2, 10]) { let s = 0; const N = 400000; for (let i = 0; i < N; i++) if (x < R.crashPoint()) s += R.pay(10 * x); ok('average payback at ×' + x + ': ' + (s / N / 10).toFixed(3), Math.abs(s / N / 10 - .97) < (x > 5 ? .03 : .012)); }
  console.log(bad ? bad + ' FAILED' : 'all live Crash checks passed'); process.exit(bad ? 1 : 0);
})();
