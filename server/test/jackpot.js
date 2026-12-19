// The shared progressive jackpot: every player and every game feeds one pot, a win pays all of it to one player,
// everyone hears about it, it survives a restart, and over a long run it pays out what was put in.
const fs = require('fs'), path = require('path');
const R = require('../rules');
const { createWallets } = require('../wallet');
const { createWheel } = require('../wheel');
const html = fs.readFileSync(path.join(__dirname, '..', '..', 'game', 'index.html'), 'utf8');
const mem = new Map();
const store = { get: p => mem.has(p) ? { data: mem.get(p) } : null, set: (p, d) => mem.set(p, JSON.parse(JSON.stringify(d))), list: () => [] };
const pushed = [], jpEvents = [];
const NAMES = { u_ann: 'Ann', u_bob: 'Bob', u_cat: 'Cat' };
const mk = () => createWallets({ store, html, log: () => {}, nameOf: u => NAMES[u] || '', onJp: (st, won) => jpEvents.push({ st, won }), pushTo: (u, m) => pushed.push([u, m]) });
let W = mk();
const T = R.load(html);
const P = { ann: { uid: 'u_ann', sess: 'a', tz: 0 }, bob: { uid: 'u_bob', sess: 'b', tz: 0 }, cat: { uid: 'u_cat', sess: 'c', tz: 0 } };
let fails = 0;
const ok = (what, cond, got) => { if (!cond) fails++; console.log((cond ? 'ok   ' : 'FAIL ') + what + (got !== undefined ? ': ' + JSON.stringify(got) : '')); };
const near = (a, b, e = 1e-6) => Math.abs(a - b) < e;
const pot = () => W.jpState().v;
const raw = () => mem.get('data/jackpot') ? mem.get('data/jackpot').v : T.JP0;
for (const p of Object.values(P)) { W.handle(p, 'hello', { sess: p.sess }); W.get(p.uid).coins = 1e9; }
const realRand = R.rand;
const noWin = () => { R.rand = () => .999999; };   // keeps the pot from paying out during the contribution checks
noWin();

ok('the pot starts at the seed', pot() === T.JP0, pot());

// ---- every player feeds the same pot
{ const a = raw(); W.handle(P.ann, 'bet', { g: 'flip', bet: 1000, side: 'h' }); W.handle(P.bob, 'bet', { g: 'dice', bet: 2000, ch: 50, hi: 1 }); W.handle(P.cat, 'bet', { g: 'slots', bet: 400 });
  ok('three players, one pot: grows by 0.5% of all their bets', near(raw() - a, (1000 + 2000 + 400) * .005), raw() - a);
  const r = W.handle(P.cat, 'bal', {}); ok('every player sees the same pot', r.jp === pot() && W.handle(P.ann, 'bal', {}).jp === pot(), [r.jp, pot()]); }
{ const a = raw(); W.handle(P.ann, 'bet', { g: 'flip', bet: 9, side: 'h' }); ok('a bet under ' + T.BET_MIN + ' adds nothing', raw() === a); }

// ---- every way to bet feeds it
const each = [
  ['coin flip', p => W.handle(p, 'bet', { g: 'flip', bet: 100, side: 't' })],
  ['slots', p => W.handle(p, 'bet', { g: 'slots', bet: 100 })],
  ['dice', p => W.handle(p, 'bet', { g: 'dice', bet: 100, ch: 50, hi: 0 })],
  ['plinko', p => W.handle(p, 'bet', { g: 'plinko', bet: 100, risk: 'low' })],
  ['roulette', p => W.handle(p, 'bet', { g: 'roulette', bet: 100, kind: 'red', pick: 0 })],
  ['keno', p => W.handle(p, 'bet', { g: 'keno', bet: 100, picks: [1, 2, 3, 4, 5] })],
  ['scratch', p => W.handle(p, 'bet', { g: 'scratch', bet: 100 })],
  ['Neon Nine', p => W.handle(p, 'bet', { g: 'nine', bet: 100, side: 'b' })],
  ['Neon Wheel', p => W.handle(p, 'bet', { g: 'wheel', bet: 100 })],
  ['limbo', p => W.handle(p, 'bet', { g: 'limbo', bet: 100, t: 2 })],
  ['crash', p => W.handle(p, 'crash.go', { bet: 100 })],
  ['mines', p => W.handle(p, 'mines.go', { bet: 100, m: 3 })],
  ['blackjack', p => W.handle(p, 'bj.deal', { bet: 100 })],
  ['hi-lo', p => W.handle(p, 'hl.go', { bet: 100 })],
  ['video poker', p => W.handle(p, 'vp.deal', { bet: 100 })],
  ['tower', p => W.handle(p, 'tower.go', { bet: 100, mode: 'easy' })],
];
for (const [name, fn] of each) {
  const p = P.bob; W.handle(p, 'hello', { sess: 'b' + name });   // a fresh session settles anything left open
  const a = raw(); let err = null; try { fn(p); } catch (e) { err = e.code || e.message; }
  ok(name + ' adds 0.5% of the bet', !err && near(raw() - a, .5), err || +(raw() - a).toFixed(3));
}
// live tables: paid into the pot once the round settles, and a bet taken back before the spin adds nothing
{ const a = raw(); W.tableTake('u_ann', 500); W.tablePay('u_ann', 0, 500);
  ok('live blackjack table adds 0.5% when the round settles', near(raw() - a, 2.5), raw() - a);
  const b = raw(); W.tableTake('u_cat', 300, false, 'lr', 'roulette'); W.tableBack('u_cat', 300, 'lr');
  ok('a live roulette bet taken back adds nothing', raw() === b);
  W.tableTake('u_cat', 300, false, 'lr', 'roulette'); W.tablePay('u_cat', 600, 300, 'lr', 'roulette');
  ok('live roulette adds 0.5% when the spin settles', near(raw() - b, 1.5), raw() - b); }
// through the real live roulette room
{ const conns = new Set(), sent = []; const cn = { uid: 'u_bob', name: 'Bob' }; conns.add(cn);
  const room = createWheel({ wallets: W, send: (c, m) => sent.push(m), conns, nameOf: u => NAMES[u], log: () => {}, chat: { make: () => ({}) }, times: { bet: 30, spin: 10, done: 10 } });
  room.handle(cn, { op: 'watch', id: 'wheel' }); const a = raw(); room.handle(cn, { op: 'bet', id: 'wheel', kind: 'num', pick: 7, amt: 1000 });
  ok('live roulette room: nothing added while bets are open', raw() === a);
  await_(() => raw() > a, 2000).then(() => { ok('live roulette room: 0.5% added after the spin', near(raw() - a, 5), raw() - a); room.drop(cn); rest(); }); }

function await_(cond, ms) { const t0 = Date.now(); return new Promise(res => { const iv = setInterval(() => { if (cond() || Date.now() - t0 > ms) { clearInterval(iv); res(); } }, 5); }); }

function rest() {
  // ---- a win pays the whole shared pot to that one player, and everyone hears
  W.handle(P.ann, 'hello', { sess: 'a2' }); W.handle(P.bob, 'hello', { sess: 'b2' }); W.handle(P.cat, 'hello', { sess: 'c2' });
  for (let i = 0; i < 200; i++) W.handle([P.ann, P.bob, P.cat][i % 3], 'bet', { g: 'flip', bet: 1000, side: 'h' });
  const before = raw(), bobCoins = W.get('u_bob').coins, annCoins = W.get('u_ann').coins;
  ok('the pot has grown from everyone\'s bets', before > T.JP0 + 900, before);
  R.rand = () => 0;   // the next roll wins
  const r = W.handle(P.bob, 'bet', { g: 'flip', bet: 1000, side: 'h' });
  noWin();
  const flip = r.ret || 0, potWas = before + 5;   // this bet adds its own 5 coins first
  ok('the winner gets the whole pot', r.jpWon === Math.floor(potWas), [r.jpWon, potWas]);
  ok("the winner's coins go up by bet result + pot", W.get('u_bob').coins === bobCoins - 1000 + flip + r.jpWon, W.get('u_bob').coins - bobCoins);
  ok('nobody else is paid', W.get('u_ann').coins === annCoins);
  ok('the pot goes back to the seed', pot() === T.JP0 && r.jp === T.JP0, [pot(), r.jp]);
  ok('everyone is told at once, with the winner', jpEvents.length === 1 && jpEvents[0].won.u === 'u_bob' && jpEvents[0].won.v === r.jpWon && jpEvents[0].st.v === T.JP0, jpEvents[0] && jpEvents[0].won);
  ok('the last winner shows by name', W.jpState().last.n === 'Bob' && W.jpState().last.v === r.jpWon, W.jpState().last);
  ok('only the winner\'s id is stored, not a name', mem.get('data/jackpot').last.u === 'u_bob' && !('n' in mem.get('data/jackpot').last), mem.get('data/jackpot').last);
  ok('it counts as a jackpot and a big win for the winner', W.get('u_bob').cnt.jp === 1 && W.get('u_bob').bw[0].jp === 1);
  ok("hello gives the last winner to everyone", W.handle(P.cat, 'hello', { sess: 'c3' }).jpLast.n === 'Bob');

  // a table round that hits tells the winner's page
  pushed.length = 0; R.rand = () => 0; W.tableTake('u_cat', 1000); W.tablePay('u_cat', 0, 1000); noWin();
  const bal = pushed.filter(([u, m]) => u === 'u_cat' && m.k === 'bal').pop();
  ok('a live-table jackpot reaches the winner\'s page', bal && bal[1].jpWon === T.JP0 + 5, bal && bal[1].jpWon);

  // ---- odds: chance = bet / 1,000,000, capped at 1 in 1,000, doubled on the lucky game
  { const lucky = R.luckyId(T.GAME_IDS, new Date().toISOString().slice(0, 10)), notLucky = ['coin-flip', 'slots', 'dice'].find(g => g !== lucky);
    const G = { 'coin-flip': { g: 'flip', side: 'h' }, slots: { g: 'slots' }, dice: { g: 'dice', ch: 50, hi: 1 } }[notLucky];
    const tryAt = (x, bet) => { R.rand = () => x; const r = W.handle(P.ann, 'bet', Object.assign({ bet }, G)); noWin(); return !!r.jpWon; };
    ok('1,000-coin bet: wins under 1 in 1,000', tryAt(.00099, 1000) && !tryAt(.00101, 1000));
    ok('100-coin bet: wins under 1 in 10,000', tryAt(.000099, 100) && !tryAt(.000101, 100));
    ok('50,000-coin bet: capped at 1 in 1,000', !tryAt(.00101, 50000)); }

  // ---- the pot survives a restart
  W.handle(P.ann, 'bet', { g: 'flip', bet: 5000, side: 'h' }); const keep = raw(), lastName = W.jpState().last.n;
  W = mk(); ok('after a restart the pot is where it was', near(raw(), keep) && W.jpState().v === Math.floor(keep), [W.jpState().v, keep]);
  ok('after a restart the last winner is still known', W.jpState().last && W.jpState().last.n === lastName, [W.jpState().last.n, lastName]);
  for (const p of Object.values(P)) { W.handle(p, 'hello', { sess: p.sess + 'r' }); W.get(p.uid).coins = 1e12; }

  // ---- over a long run, with the real random numbers, the pot pays out what was put in (plus the seeds)
  R.rand = realRand; jpEvents.length = 0;
  { const before = mem.get('data/jackpot'), in0 = before.in, n0 = before.n; let bets = 0, paid = 0; const sizes = [10, 50, 100, 500, 1000, 5000];
    const coins0 = Object.values(P).map(p => W.get(p.uid).coins);
    for (let i = 0; i < 1200000; i++) { const p = [P.ann, P.bob, P.cat][i % 3], b = sizes[i % 6]; bets += b; const r = W.handle(p, 'bet', { g: 'limbo', bet: b, t: 1.01 }); if (r.jpWon) paid += r.jpWon; }
    const st = mem.get('data/jackpot'), wins = st.n - n0, added = st.in - in0;
    const expWins = Array.from({ length: 6 }, (_, k) => 200000 * Math.min(.001, sizes[k] / 1e6)).reduce((a, b) => a + b, 0);
    ok('jackpot wins happen about as often as the odds say', Math.abs(wins - expWins) < 4 * Math.sqrt(expWins) + 2, [wins, +expWins.toFixed(1)]);
    const startPot = before.v, endPot = st.v, balance = startPot + added + wins * T.JP0 - paid - endPot;
    // what's left over can only be the fractions of a coin rounded down on each win
    ok('every coin added is either paid out or still in the pot', balance > -1e-6 && balance < wins + 1e-6, +balance.toFixed(3));
    ok('wins were spread across players', new Set(jpEvents.map(e => e.won.u)).size >= Math.min(3, wins) - (wins < 6 ? 1 : 0), [...new Set(jpEvents.map(e => e.won.u))]);
    ok('pot added = 0.5% of every bet', near(added, bets * .005, 1e-3), [+added.toFixed(2), bets * .005]); }

  console.log(fails ? fails + ' FAILED' : 'all jackpot checks passed');
  process.exit(fails ? 1 : 0);
}
