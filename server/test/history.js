'use strict';
// Match history, the "someone is looking" alert and the list of jackpot winners.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
let now = Date.UTC(2027, 0, 5, 12); Date.now = () => now;
const { createWallets } = require('../wallet'), { micro } = require('./play'), R = require('../rules');
const ri = crypto.randomInt; crypto.randomInt = (...a) => (a.length === 1 && a[0] === 12 ? 2 : ri(...a));
const html = fs.readFileSync(path.join(__dirname, '..', '..', 'game', 'index.html'), 'utf8'), mem = new Map();
const store = { get: p => (mem.has(p) ? { data: mem.get(p) } : null), set: (p, d) => mem.set(p, JSON.parse(JSON.stringify(d))), delete: p => mem.delete(p), list: () => [], paths: x => [...mem.keys()].filter(k => k.startsWith(x)) };
const N = { u_a: 'Ann', u_b: 'Ben', u_d: 'Dee', u_old: 'Olga' }; let looks = [], jp = [];
const mk = () => createWallets({ store, html, log: () => {}, pushTo: () => {}, nameOf: u => N[u] || '', banned: u => u === 'u_bad', onLook: f => looks.push(f), onJp: (st, won) => jp.push({ st, won }) });
let W = mk();
const C = n => ({ uid: 'u_' + n, sess: n, tz: 0 }), t = (c, op, a) => { try { return W.handle(c, op, a || {}); } catch (e) { if (!e.code) throw e; return 'refused ' + e.code; } };
let bad = 0; const ok = (n, v, ...r) => { const w = r.length ? r[0] : true, g = JSON.stringify(v) === JSON.stringify(w); if (!g) bad++; console.log(g ? 'ok  ' : 'BAD ', n, g ? '' : JSON.stringify(v) + ' wanted ' + JSON.stringify(w)); };
const A = C('a'), B = C('b'), D = C('d'), X = C('bad'), hist = c => t(c, 'du.hist').list;
const round = (c, id, n, quit) => { t(c, 'esc.start', { id }); const s = t(c, 'run.start', { k: 'range', len: 30, mode: 'micro', kind: 'duel', id }); return () => t(c, 'run.end', quit ? { tok: s.tok, t: 9, quit: 1, log: { s: [] } } : { tok: s.tok, t: 30, log: { s: micro('du-' + id, n) } }); };
const ranked = (a, b, x, y, quit) => { t(a, 'rk.join'); const id = t(b, 'rk.join').m.id; t(a, 'rk.go', { id }); t(b, 'rk.go', { id }); const p = round(a, id, x), q = round(b, id, y, quit); now += 30000; p(); q(); t(a, 'rk.see', { id }); return id; };
const friendly = (id, x, y, st) => { if (st) { t(A, 'esc.take', { id, stake: st }); t(B, 'esc.take', { id, stake: st }); } const p = round(A, id, x), q = round(B, id, y); now += 30000; p(); q(); for (const c of [A, B]) st ? t(c, 'esc.settle', { id }) : t(c, 'claim', { k: 'duelpay', id }); };

// ---- history
ok('nothing yet', hist(A), []);
const id = ranked(A, B, 40, 25); let a = hist(A)[0], b = hist(B)[0];
ok('a ranked match is kept for both', [hist(A).length, hist(B).length, a.r, b.r, a.k, a.m, a.l], [1, 1, 'w', 'l', 1, 'micro', 30]);
ok('with both scores the right way round', [a.s > a.q, a.s === b.q, a.q === b.s], [true, true, true]); ok('and the rating change', [a.by, a.to, b.by, b.to], [24, 1024, -24, 976]);
ok('and who it was against', [a.o, a.n, b.n], ['u_b', 'Ben', 'Ann']);
t(A, 'claim', { k: 'duelpay', id }); t(B, 'claim', { k: 'duelpay', id }); ok('collecting the coins does not add it twice', [hist(A).length, hist(B).length], [1, 1]);
ranked(A, B, 20, 0, true); ok('leaving shows as leaving', [hist(A)[0].x, hist(B)[0].x, hist(B)[0].r], [2, 1, 'l']);
t(A, 'rk.join'); t(B, 'rk.join'); t(B, 'rk.off'); ok('a skipped match is not listed', hist(A).length, 2);
friendly('friend01', 10, 30); ok('a friendly duel is kept, without a rating', [hist(A)[0].r, hist(A)[0].k, hist(A)[0].by, hist(B)[0].r, hist(B)[0].s > hist(B)[0].q], ['l', undefined, undefined, 'w', true].map(x => x === undefined ? null : x));
W.get('u_a').coins = W.get('u_b').coins = 1000; friendly('stake001', 30, 10, 100); ok('a duel for coins keeps the stake', [hist(A)[0].st, hist(A)[0].r, W.get('u_a').coins > 1090], [100, 'w', true]);
N.u_b = 'Benny'; ok('a new name shows on old duels', hist(A)[0].n, 'Benny'); ok('no names are stored', !JSON.stringify(W.get('u_a').dh).includes('Ben'));
for (let i = 0; i < 20; i++) friendly('many' + String(i).padStart(4, '0'), 12, 10); ok('only the last 20 are kept', hist(A).length, 20); ok('newest first', hist(A).every((e, i, l) => !i || l[i - 1].t >= e.t));
ok('a page cannot add one', [typeof t(A, 'du.hist', { list: [{ r: 'w' }] }), hist(A).length], ['object', 20]);
W = mk(); ok('kept through a restart', hist(A).length, 20);

// ---- alert
now += 86400000; looks = []; t(D, 'rk.join'); W.rank.sweep(); ok('not in the first seconds', looks.length, 0);
now += 4000; t(D, 'rk.join'); W.rank.sweep(); ok('then once', looks.length, 1);
const f = looks[0]; ok('the others hear it, not the one looking or a banned player', [f('u_a'), f('u_b'), f('u_d'), f('u_bad')], [true, true, false, false]);
now += 4000; t(D, 'rk.join'); W.rank.sweep(); ok('not again straight away', looks.length, 1); ok('it can be checked', t(A, 'rk.me').q, 1);
W.get('u_a').drp = { day: new Date(now).toISOString().slice(0, 10), o: { u_d: 5 } }; W.get('u_d').drp = { day: W.get('u_a').drp.day, o: { u_a: 5 } }; ok('not for someone who met them 5 times today', [f('u_a'), t(A, 'rk.me').q], [false, 0]); delete W.get('u_a').drp; delete W.get('u_d').drp;
for (let i = 0; i < 40; i++) { now += 8000; t(D, 'rk.join'); W.rank.sweep(); } ok('a long search is told again after 5 minutes', looks.length, 2);
t(D, 'rk.off'); now += 400000; W.rank.sweep(); ok('nobody looking, nobody told', [looks.length, t(A, 'rk.me').q], [2, 0]);
now += 1000; t(X, 'rk.join'); now += 4000; W.rank.sweep(); ok('a banned player never sets it off', looks.length, 2);

// ---- jackpot winners
mem.set('data/users/u_old/wallet', Object.assign(JSON.parse(JSON.stringify(W.get('u_d'))), { bw: [{ g: 'slots', b: 100, r: 7000, t: 5000, jp: 1 }, { g: 'dice', b: 10, r: 900, t: 6000 }] }));
W = mk(); W.jpPast(); let j = t(A, 'jp.list'); ok('wins from before the list are found, other wins are not', j.list, [{ v: 7000, t: 5000, g: 'slots', u: 'u_old', n: 'Olga', av: undefined }].map(({ av, ...x }) => x));
const rr = R.rand, win = c => { R.rand = () => 0; const r = t(c, 'bet', { g: 'flip', bet: 100, side: 'h' }); R.rand = rr; return r.jpWon; };
W.get('u_a').coins = W.get('u_b').coins = 1e5; now += 1000; const v = win(A); j = t(B, 'jp.list'); ok('a new win goes on top', [j.n, j.list[0].n, j.list[0].v === v, j.list[0].g, j.list.length], [1, 'Ann', true, 'coin-flip', 2]);
ok('the winner sees it is theirs', [t(A, 'jp.list').list[0].me, j.list[0].me], [1, undefined].map(x => x === undefined ? null : x));
t(B, 'prefs', { hideFeed: true }); now += 1000; win(B); j = t(A, 'jp.list').list[0]; ok('someone who hides their wins is not named', [j.n, j.u, j.v > 0, jp[jp.length - 1].won.n, W.jpState().last.n], [null, null, true, 'A player', 'A player'].map(x => x));
ok('but sees their own', t(B, 'jp.list').list[0].n, 'Benny');
W = mk(); W.jpPast(); ok('kept through a restart, found once', t(A, 'jp.list').list.length, 3);
for (let i = 0; i < 25; i++) { now += 1000; win(A); } ok('the last 20 winners', t(A, 'jp.list').list.length, 20);
console.log(bad ? bad + ' BAD' : 'history ok'); process.exit(bad ? 1 : 0);
