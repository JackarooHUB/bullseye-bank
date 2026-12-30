// live tables with a stacked shoe: insurance, even money, the dealer peek, watcher counts and table chat
const R = require('../rules');
const { createTables } = require('../table');
const coins = {}, sent = [], looks = { u_a: 'fox' }, wins = { u_a: 'flush' };
const wallets = {
  tableTake(uid, b) { if (coins[uid] < b) { const e = new Error('not_enough_coins'); e.code = 'not_enough_coins'; throw e; } coins[uid] -= b; return b; },
  tablePay(uid, ret) { coins[uid] += ret; },
  levelOf: () => 3,
};
const conns = new Set();
const mk = uid => { const c = { uid }; conns.add(c); coins[uid] = 10000; return c; };
const A = mk('u_a'), B = mk('u_b'), W = mk('u_w');
const chat = { n: 0, make: (c, a) => ({ id: ++chat.n, u: c.uid, n: c.uid, x: a.x || 'GG', t: Date.now() }) };
const T = createTables({ wallets, send: (c, m) => sent.push([c.uid, m]), conns, nameOf: u => u, avOf: u => looks[u] || 'cadet', clOf: u => wins[u] || 'classic', log: () => {}, chat });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const C = (r, su = '♠') => ({ r, su });
let fails = 0;
const expect = (what, got, want) => { const ok = typeof want === 'function' ? want(got) : got === want; if (!ok) fails++; console.log((ok ? 'ok   ' : 'FAIL ') + what + ': ' + JSON.stringify(got)); };
const t = (c, op, a) => { try { return T.handle(c, Object.assign({ op, id: 'lounge' }, a)); } catch (e) { return 'refused ' + e.code; } };
const state = c => { for (let i = sent.length - 1; i >= 0; i--) if (sent[i][0] === c.uid && sent[i][1].k === 'tbl') return sent[i][1].s; return null; };
const waitPhase = async (c, ph, ms = 4000) => { for (let k = 0; k < ms / 50; k++) { const s = state(c); if (s && s.phase === ph) return s; await sleep(50); } return state(c); };
// deal order: A card 1, B card 1, dealer up, A card 2, B card 2, dealer hole (the shoe is popped from its end)
const stack = order => { const real = R.bjShoe; R.bjShoe = () => { R.bjShoe = real; return [...order].reverse(); }; };

(async () => {
  expect('watch with chat', t(W, 'watch'), r => r.s && Array.isArray(r.chat));
  t(A, 'sit', { seat: 0 }); t(B, 'sit', { seat: 2 });
  expect('watching count (W only)', state(W).watching, 1);
  expect('seats carry each avatar', state(W).seats.map(x => x && x.av), r => r[0] === 'fox' && r[2] === 'cadet');
  expect('seats carry each win celebration', state(W).seats.map(x => x && x.cl), r => r[0] === 'flush' && r[2] === 'classic');
  wins.u_a = 'nova'; looks.u_a = 'owl'; // changed in the shop: shows from the next round
  expect('chat from a watcher', t(W, 'say', { x: 'hello' }), r => r.m && r.m.x === 'hello' && r.m.seat === undefined);
  expect('chat from a seat carries the seat', t(A, 'say', { x: 'hi' }).m.seat, 0);
  expect('someone not at the table cannot chat', t(mk('u_x'), 'say', { x: 'x' }), 'refused not_here');

  // round 1: dealer A + K. A (10+6) takes insurance, B (A+K) takes even money
  stack([C('10'), C('A', '♥'), C('A'), C('6'), C('K', '♥'), C('K')]);
  const a0 = coins.u_a, b0 = coins.u_b;
  t(A, 'bet', { bet: 100 }); t(B, 'bet', { bet: 100 });
  let s = await waitPhase(W, 'ins');
  expect('insurance phase on an ace', s.phase, 'ins');
  expect('hole card hidden', s.d[1].r, '?');
  expect('no actions yet', t(A, 'hit'), 'refused not_your_turn');
  expect('blackjack must take even money, not insurance', t(B, 'ins'), 'refused take_even_money');
  expect('no blackjack, no even money', t(A, 'even'), 'refused no_blackjack');
  expect('A insures', t(A, 'ins'), r => typeof r === 'object');
  expect('A cannot answer twice', t(A, 'noins'), 'refused already_answered');
  expect('insurance cost taken', a0 - coins.u_a, 150);
  t(B, 'even');
  s = await waitPhase(W, 'done');
  expect('dealer blackjack ends the round', s.msg, 'Dealer has blackjack');
  expect('A net 0 (hand lost, insurance paid 2:1)', coins.u_a - a0, 0);
  expect('B net +100 (even money)', coins.u_b - b0, 100);
  expect('B hand shows EVEN', s.seats[2].hands[0].res, 'even');
  expect('A insurance shown', [s.seats[0].ins, s.seats[0].insRet], r => r[0] === 50 && r[1] === 150);

  // round 2: dealer A + 6 (no blackjack). A insures again and loses it; B declines and gets 3:2
  s = await waitPhase(W, 'bet', 9000);
  expect('a new avatar shows next round', s.seats[0].av, 'owl');
  expect('...and so does a new celebration', s.seats[0].cl, 'nova');
  stack([C('10'), C('A', '♥'), C('A'), C('6'), C('K', '♥'), C('6', '♦')]);
  const a1 = coins.u_a, b1 = coins.u_b;
  t(A, 'bet', { bet: 100 }); t(B, 'bet', { bet: 100 });
  await waitPhase(W, 'ins');
  t(A, 'ins'); t(B, 'noins');
  s = await waitPhase(W, 'play');
  expect('no dealer blackjack: play on', [s.phase, s.msg, s.turn], r => r[0] === 'play' && r[1] === 'No dealer blackjack' && r[2] === 0);
  t(A, 'stand');
  s = await waitPhase(W, 'done', 6000);
  expect('dealer stands on soft 17', s.dv, 17);
  expect('A net -150 (16 loses, insurance lost)', coins.u_a - a1, -150);
  expect('B net +150 (blackjack 3:2)', coins.u_b - b1, 150);

  // round 3: dealer 10 + A: no insurance offered, round ends at once
  s = await waitPhase(W, 'bet', 9000);
  stack([C('9'), C('8'), C('K'), C('9', '♥'), C('8', '♥'), C('A')]);
  t(A, 'bet', { bet: 100 }); t(B, 'bet', { bet: 100 });
  s = await waitPhase(W, 'done');
  expect('ten up with blackjack: straight to done', [s.phase, s.msg], r => r[0] === 'done' && r[1] === 'Dealer has blackjack');
  expect('insurance asked after the round', t(A, 'ins'), 'refused no_insurance');

  // watcher count drops when the watcher leaves
  T.drop(W); expect('watching after drop', state(A).watching, 0);
  console.log(fails ? fails + ' FAILED' : 'all table checks passed');
  process.exit(fails ? 1 : 0);
})();
