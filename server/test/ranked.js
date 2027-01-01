'use strict';
// Ranked duels: matching, accepting, results, forfeits and the things a cheating page might try.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
let now = Date.UTC(2027, 0, 5, 12); Date.now = () => now;
const { createWallets } = require('../wallet'), { change } = require('../duelrank'), { micro } = require('./play');
// every match here is a Precision round, because that is the drill the test knows how to play
const ri = crypto.randomInt; crypto.randomInt = (...a) => (a.length === 1 && a[0] === 12 ? 2 : ri(...a));
const html = fs.readFileSync(path.join(__dirname, '..', '..', 'game', 'index.html'), 'utf8'), mem = new Map();
const store = { get: p => (mem.has(p) ? { data: mem.get(p) } : null), set: (p, d) => mem.set(p, JSON.parse(JSON.stringify(d))), delete: p => mem.delete(p), list: () => [] };
let told = 0; const W = createWallets({ store, html, log: () => {}, pushTo: () => {}, banned: u => u === 'u_bad', onRank: () => told++ });
const C = n => ({ uid: 'u_' + n, sess: n, tz: 0 }), t = (c, op, a) => { try { return W.handle(c, op, a); } catch (e) { if (!e.code) throw e; return 'refused ' + e.code; } };
let bad = 0; const ok = (n, v, ...r) => { const w = r.length ? r[0] : true; const g = JSON.stringify(v) === JSON.stringify(w); if (!g) bad++; console.log(g ? 'ok  ' : 'BAD ', n, g ? '' : JSON.stringify(v) + ' wanted ' + JSON.stringify(w)); };
const dr = c => W.get(c.uid).dr || { r: 1000, g: 0 };
// looks for a match, accepts on both sides and gives back its id
const meet = (a, b) => { t(a, 'rk.join'); const m = t(b, 'rk.join').m; if (!m) return null; t(a, 'rk.go', { id: m.id }); t(b, 'rk.go', { id: m.id }); return m.id; };
const start = (c, id, g) => { const e = t(c, 'esc.start', { id }); return typeof e === 'string' ? e : t(c, 'run.start', Object.assign({ k: 'range', len: 30, mode: 'micro', kind: 'duel', id }, g)); };
const end = (c, id, s, n, x) => t(c, 'run.end', Object.assign({ tok: s.tok, t: 30, log: { s: micro('du-' + id, n) } }, x));
const play = (a, b, x, y) => { const id = meet(a, b), p = start(a, id), q = start(b, id); now += 30000; end(a, id, p, x); end(b, id, q, y); return id; };
const see = (c, id) => t(c, 'rk.see', { id }).m;

const A = C('a'), B = C('b'), D = C('d'), E = C('e'), X = C('bad');
mem.set('lb/u_a', { name: 'Ann', rr: 0 });
ok('alone: keeps waiting', t(A, 'rk.join').q, 0);
ok('the same player twice is not a match', t(A, 'rk.join').m === undefined);
t(X, 'rk.join'); ok('a banned player is never picked', t(A, 'rk.join').m === undefined); t(X, 'rk.off');
const m = t(B, 'rk.join').m; ok('two players are matched', [m.opp.u, m.opp.n, m.len, m.mode], ['u_a', 'Ann', 30, 'micro']);
ok('the other side gets the same match', t(A, 'rk.join').m.id, m.id);
ok('no start before both accept', t(A, 'esc.start', { id: m.id }), 'refused not_ready');
t(A, 'rk.go', { id: m.id }); ok('waiting for the other player', see(A, m.id).ready, false);
ok('still no start', t(A, 'esc.start', { id: m.id }), 'refused not_ready');
t(B, 'rk.go', { id: m.id }); ok('both in', see(A, m.id).ready, true);
ok('a stranger cannot join in', [t(D, 'esc.start', { id: m.id }), t(D, 'rk.see', { id: m.id }).gone], ['refused not_yours', 1]);
ok('no stake on a ranked match', t(A, 'esc.take', { id: m.id, stake: 50 }), 'refused ranked');
ok('only the drill that was drawn', typeof start(A, m.id, { mode: 'grid' }), 'string');
const pa = t(A, 'run.start', { k: 'range', len: 30, mode: 'micro', kind: 'duel', id: m.id }), pb = start(B, m.id); now += 30000;
end(A, m.id, pa, 40, { pts: 999999, earned: 999999 }); ok('no result with one score in', see(A, m.id).end, undefined); end(B, m.id, pb, 25);
const ra = see(A, m.id).end, rb = see(B, m.id).end;
ok('the higher score wins', [ra.r, rb.r, ra.me > ra.op], ['w', 'l', true]); ok('first match moves 24', [ra.by, ra.to, rb.by, rb.to], [24, 1024, -24, 976]);
see(A, m.id); see(A, m.id); ok('asking again changes nothing', [dr(A).r, dr(A).g, dr(B).g], [1024, 1, 1]);
ok('the board has the new rating', [mem.get('lb/u_a').dr, mem.get('lb/u_a').drg, told > 0], [1024, 1, true]);
ok('the usual duel coins', [t(A, 'claim', { k: 'duelpay', id: m.id }).paid, t(B, 'claim', { k: 'duelpay', id: m.id }).paid, t(A, 'claim', { k: 'duelpay', id: m.id })], [150, 25, 'refused claimed']);
// turning one down, and not answering
t(A, 'rk.join'); let n = t(B, 'rk.join').m.id; t(B, 'rk.off'); ok('skipped: nobody loses', [see(A, n).end.void, see(A, n).end.by, dr(A).g], ['skip', 'them', 1]);
ok('and the other can look again', t(A, 'rk.join').q, 0); n = t(B, 'rk.join').m.id; t(A, 'rk.go', { id: n }); now += 31000; ok('no answer: called off', see(A, n).end.void, 'skip');
// leaving
n = meet(A, B); t(A, 'rk.off'); ok('no way out once both are in', see(A, n).end, undefined);
let p = start(A, n), q = start(B, n); now += 10000; t(B, 'run.end', { tok: q.tok, t: 10, quit: 1, log: { s: [] } }); now += 20000; end(A, n, p, 20); ok('quitting a round is a loss', [see(A, n).end.r, see(B, n).end.r], ['w', 'l']);
n = meet(A, B); p = start(A, n); now += 30000; end(A, n, p, 5); ok('watching a score without starting: not over yet', see(B, n).end, undefined); now += 31000;
ok('then it is a loss', [see(A, n).end.r, see(B, n).end.out], ['w', 'me']); ok('too late to start', start(B, n), 'refused not_ready');
n = meet(A, B); p = start(A, n); start(B, n); now += 30000; end(A, n, p, 5); now += 26000; ok('closing the game is a loss', see(A, n).end.r, 'w');
n = meet(A, D); p = start(A, n); q = start(D, n); now += 5000; t(D, 'run.end', { tok: q.tok, t: 5, quit: 1, log: { s: [] } }); now += 25000; t(A, 'run.end', { tok: p.tok, t: 30, log: { s: [] } }); ok('quitting loses even against 0', [see(A, n).end.r, see(D, n).end.r], ['w', 'l']); delete W.get('u_d').dr;
// five a day against the same player
play(A, B, 12, 10);
n = meet(A, B); ok('a sixth match the same day is not offered', n, null); ok('and says why', t(A, 'rk.join').met, true);
delete W.get('u_a').dr; delete W.get('u_b').dr; now += 86400000; ok('fine again tomorrow', !!meet(A, B)); now += 200000; W.handle(A, 'rk.me');
// neither plays
n = meet(D, E); now += 61000; ok('neither starts: no result', [see(D, n).end.void, dr(D).g], ['none', 0]);
n = play(D, E, 15, 15); ok('a draw between equals', [see(D, n).end.r, see(D, n).end.by], ['d', 0]);
// far apart waits first
W.get('u_d').dr = { r: 1500, g: 30, w: 20, l: 10, d: 0, hi: 1500 }; t(D, 'rk.join'); ok('far apart: waits', t(E, 'rk.join').m === undefined);
for (let i = 0; i < 2; i++) { now += 8000; t(D, 'rk.join'); t(E, 'rk.join'); } ok('then plays anyone', !!see(D, (t(D, 'rk.join').m || {}).id));
ok('a favourite gains little, an upset a lot', [change(1500, 1000, 1, 30), change(1000, 1500, 1, 30), change(1500, 1000, 0, 30)], [1, 23, -23]);
t(C('f'), 'rk.join'); now += 13000; ok('someone who left stops being picked', t(C('g'), 'rk.join').m === undefined);
console.log(bad ? bad + ' BAD' : 'ranked ok'); process.exit(bad ? 1 : 0);
