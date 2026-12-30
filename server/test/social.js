// gifts between friends, their limits, the inbox, big wins for profiles and the activity feed
const fs = require('fs'), path = require('path');
let now = Date.now(); Date.now = () => now;
const { createWallets } = require('../wallet');
const html = fs.readFileSync(path.join(__dirname, '..', '..', 'game', 'index.html'), 'utf8');
const mem = new Map(), pushes = [], feed = [];
const store = { get: p => mem.has(p) ? { data: mem.get(p) } : null, set: (p, d) => mem.set(p, JSON.parse(JSON.stringify(d))), list: () => [] };
const W = createWallets({ store, html, log: () => {}, pushTo: (u, m) => pushes.push([u, m]), onFeed: (u, e) => feed.push([u, e]), nameOf: u => 'N' + u.slice(-2) });
const id = c => 'u_' + c.repeat(24);
const A = { uid: id('a') }, B = { uid: id('b') }, C = { uid: id('c') }, D = { uid: id('d') };
const save = (c, fr, xp) => mem.set('data/users/' + c.uid + '/save', { json: JSON.stringify({ coins: 5000, fr: fr.map(u => ({ u, n: 'x' })), xp: { t: xp || 0 } }) });
let fails = 0;
const t = (c, op, a) => { try { return W.handle(c, op, a); } catch (e) { return 'refused ' + e.code; } };
const expect = (what, got, want) => { const ok = typeof want === 'function' ? want(got) : got === want; if (!ok) fails++; console.log((ok ? 'ok   ' : 'FAIL ') + what + ': ' + JSON.stringify(got)); };
save(A, [B.uid, C.uid]); save(B, [A.uid]); save(C, []); save(D, [A.uid]);
for (const P of [A, B, C, D]) t(P, 'hello', { tz: 0, sess: 's' });
// a new account can't send: level and age
expect('new account sends', t(A, 'gift', { to: B.uid, amt: 100 }), 'refused level_too_low');
const wa = W.get(A.uid); wa.xb = 1e6; expect('young account sends', t(A, 'gift', { to: B.uid, amt: 100 }), 'refused account_too_new');
now += 3 * 86400000;
expect('one-way friend (C did not add A)', t(A, 'gift', { to: C.uid, amt: 100 }), 'refused not_friends');
expect('to self', t(A, 'gift', { to: A.uid, amt: 100 }), 'refused bad_friend');
expect('bad id', t(A, 'gift', { to: 'u_zz', amt: 100 }), 'refused bad_friend');
expect('below minimum', t(A, 'gift', { to: B.uid, amt: 5 }), 'refused bad_amount');
expect('above each-gift max', t(A, 'gift', { to: B.uid, amt: 1001 }), 'refused bad_amount');
expect('fraction', t(A, 'gift', { to: B.uid, amt: 'abc' }), 'refused bad_amount');
const a0 = W.get(A.uid).coins, b0 = W.get(B.uid).coins;
expect('gift 600', t(A, 'gift', { to: B.uid, amt: 600 }), r => r.sent === 600 && r.left === 400);
expect('coins moved', [a0 - W.get(A.uid).coins, W.get(B.uid).coins - b0], r => r[0] === 600 && r[1] === 600);
expect('B was pushed', pushes.filter(p => p[0] === B.uid && p[1].k === 'gift').length, 1);
expect('B inbox', t(B, 'inbox').list[0], g => g.k === 'gift' && g.from === A.uid && g.amt === 600 && g.n === 'Naa');
expect('over the daily send cap', t(A, 'gift', { to: B.uid, amt: 500 }), 'refused send_limit');
expect('gift.info', t(A, 'gift.info'), r => r.sent === 600 && r.ok === true);
// the receive cap: D (an old, levelled account) and A both feed B
W.get(D.uid).xb = 1e6; save(D, [A.uid, B.uid]); save(B, [A.uid, D.uid]);
expect('D gives 1000', t(D, 'gift', { to: B.uid, amt: 1000 }), r => r.sent === 1000);
W.get(C.uid).xb = 1e6; save(C, [B.uid]); save(B, [A.uid, D.uid, C.uid]);
expect('C over B receive cap (1600+500)', t(C, 'gift', { to: B.uid, amt: 500 }), 'refused their_limit');
expect('C exactly to the cap (400)', t(C, 'gift', { to: B.uid, amt: 400 }), r => r.sent === 400);
now += 86400000;
expect('next day sends again', t(A, 'gift', { to: B.uid, amt: 1000 }), r => r.sent === 1000);
now += 86400000; W.get(A.uid).coins = 50;
save(A, [B.uid, D.uid]); save(D, [A.uid]);
expect('not enough coins', t(A, 'gift', { to: D.uid, amt: 100 }), 'refused not_enough_coins');
// big wins: recorded and fed unless hidden
W.get(A.uid).coins = 1e8;
let tries = 0; while (!feed.length && tries++ < 40000) t(A, 'bet', { g: 'plinko', bet: 500, risk: 'high' });
expect('a big plinko win reached the feed', feed.length > 0 && feed[0][0] === A.uid && feed[0][1].r >= 5000 || feed[0] && feed[0][1].r >= feed[0][1].b * 10, true);
expect('profile shows it', W.publicOf(A.uid), p => p.big.length > 0 && p.fav[0].g === 'plinko' && p.lvl > 1 && p.coins === undefined);
t(A, 'prefs', { hideFeed: true }); const n = feed.length, big0 = W.get(A.uid).bw.length;
tries = 0; while (W.get(A.uid).bw[0].t === now && tries < 1) { tries++; }
now += 1000; tries = 0; const before = W.get(A.uid).bw[0].t;
while (W.get(A.uid).bw[0].t === before && tries++ < 40000) t(A, 'bet', { g: 'plinko', bet: 500, risk: 'high' });
expect('hidden: profile still records', W.get(A.uid).bw[0].t !== before, true);
expect('hidden: feed did not get it', feed.length, n);
expect('inbox shows prefs', t(A, 'inbox').pf.hideFeed, true);
expect('unknown player profile', W.publicOf(id('e')), null);
console.log(fails ? fails + ' FAILED' : 'all social checks passed', '| big wins seen', big0);
process.exit(fails ? 1 : 0);
